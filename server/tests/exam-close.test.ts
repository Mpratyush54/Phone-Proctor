import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";

type Staff = { id: string; raw: string; csrf: string };

function addStaff(store: Store, orgId: string, name: string, roles: Role[]): Staff {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, raw: session.raw, csrf: session.csrf };
}

function fixture(candidates = 2) {
  const store = new Store("close-pepper");
  const { orgId, userId } = store.seedDev();
  const session = store.createStaffSession(orgId, userId);
  const admin: Staff = { id: userId, raw: session.raw, csrf: session.csrf };
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "CLOSE-1", "Closing exam", { camera: true });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: "s" + i, display_name: "Candidate " + i })));
  const enrollments = [...store.enrollments.values()].filter((e) => e.examId === exam.id);
  const sessions = enrollments.map((e, i) => store.redeemEnrollment(store.issueToken(ctx, e.id).token, "fp" + i).session_id);
  const lead = addStaff(store, orgId, "lead", ["lead_invigilator"]);
  store.staffAssignments.push({ examId: exam.id, userId: lead.id, role: "lead_invigilator" });
  return { store, orgId, admin, ctx, exam, enrollments, sessions, lead };
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (staff: Staff, path: string, init: RequestInit = {}) => {
    const response = await fetch(base + path, { ...init, headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf,
      "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const post = (body: unknown = {}) => ({ method: "POST", body: JSON.stringify(body) });

test("closing an exam needs exam.end and recent identity verification", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    const lead = await running.call(f.lead, `/api/v1/exams/${f.exam.id}/close`, post());
    assert.equal(lead.status, 403, "lead invigilators cannot close exams");
    assert.equal(lead.json.code, "TENANT_DENIED");
    const stale = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post());
    assert.equal(stale.status, 403);
    assert.equal(stale.json.code, "STEP_UP_REQUIRED");
    assert.equal(f.store.exams.get(f.exam.id)!.status, "OPEN");
    f.store.markStepUp(f.admin.raw);
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post({ force: "yes" }))).status, 400);
    const closed = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post());
    assert.equal(closed.status, 200);
    assert.equal(closed.json.status, "CLOSED");
    assert.equal(closed.json.ended_sessions, 0);
    assert.ok(f.store.audit.some((row) => row.action === "exam.close"));
  } finally { await running.close(); }
});

test("only an open exam can be closed", async () => {
  const f = fixture(0);
  const running = await serve(f.store);
  try {
    f.store.markStepUp(f.admin.raw);
    const draft = f.store.createExam(f.ctx, "DRAFT-1", "Draft", { camera: true });
    const refused = await running.call(f.admin, `/api/v1/exams/${draft.id}/close`, post());
    assert.equal(refused.status, 409);
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post())).status, 200);
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post())).status, 409, "closing twice is refused");
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}/open`, post())).status, 409, "a closed exam cannot reopen");
  } finally { await running.close(); }
});

test("candidates still taking the exam block closing unless forced, which ends them through EXAM_END", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    f.store.markStepUp(f.admin.raw);
    const active = f.store.sessions.get(f.sessions[0])!;
    active.desired = "IN_EXAM"; active.observed = "IN_EXAM";
    const paused = f.store.sessions.get(f.sessions[1])!;
    paused.desired = "PAUSED"; paused.observed = "PAUSED";
    const refused = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post());
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /2 candidates are still taking this exam/);
    assert.equal(f.store.exams.get(f.exam.id)!.status, "OPEN");
    const forced = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post({ force: true }));
    assert.equal(forced.status, 200);
    assert.equal(forced.json.ended_sessions, 2);
    assert.equal(active.desired, "ENDED");
    assert.equal(paused.desired, "ENDED");
    const ends = [...f.store.commands.values()].filter((c) => c.type === "EXAM_END");
    assert.equal(ends.length, 2);
    assert.equal(f.store.audit.filter((row) => row.action === "command:EXAM_END" && row.actorId === f.admin.id).length, 2);
    assert.deepEqual(f.store.audit.find((row) => row.action === "exam.close")!.payload, { examId: f.exam.id, force: true, ended_sessions: 2 });
  } finally { await running.close(); }
});

test("a closed exam takes no new enrollments, laptop tokens, pairing or starts; results stay readable", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    f.store.markStepUp(f.admin.raw);
    // A token issued before closing is revoked by the close.
    const spare = f.store.importRoster(f.ctx, f.exam.id, [{ student_external_id: "late", display_name: "Late" }])[0];
    const early = f.store.issueToken(f.ctx, spare.id!).token;
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}/close`, post())).status, 200);
    assert.throws(() => f.store.redeemEnrollment(early, "fp-late"), /invalid or expired/);
    const roster = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/roster`, post({ rows: [{ student_external_id: "x", display_name: "X" }] }));
    assert.equal(roster.status, 409);
    const token = await running.call(f.admin, `/api/v1/enrollments/${f.enrollments[0].id}/token`, post());
    assert.equal(token.status, 409);
    assert.equal(token.json.error, "This exam is closed.");
    const pairing = await running.call(f.admin, `/api/v1/sessions/${f.sessions[0]}/pairing-token`, post());
    assert.equal(pairing.status, 409);
    assert.throws(() => f.store.issuePairingToken(f.ctx, f.sessions[0]), /closed/);
    const start = await running.call(f.admin, `/api/v1/sessions/${f.sessions[0]}/commands`, post({ type: "EXAM_START", idempotency_key: "start-after-close" }));
    assert.equal(start.status, 409);
    for (const path of [`/api/v1/exams/${f.exam.id}`, `/api/v1/exams/${f.exam.id}/enrollments`, `/api/v1/exams/${f.exam.id}/sessions`,
      `/api/v1/sessions/${f.sessions[0]}`, `/api/v1/exams/${f.exam.id}/submissions`]) {
      assert.equal((await running.call(f.admin, path)).status, 200, path);
    }
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}`)).json.status, "CLOSED");
  } finally { await running.close(); }
});

test("findings list filters by exam and status and pages 50 at a time", async () => {
  const f = fixture(1);
  const other = f.store.createExam(f.ctx, "OTHER", "Other exam", { camera: true });
  f.store.openExam(f.ctx, other.id);
  f.store.importRoster(f.ctx, other.id, [{ student_external_id: "o1", display_name: "Other candidate" }]);
  const otherEnrollment = [...f.store.enrollments.values()].find((e) => e.examId === other.id)!;
  const otherSession = f.store.redeemEnrollment(f.store.issueToken(f.ctx, otherEnrollment.id).token, "fp-o").session_id;
  const ids: string[] = [];
  for (let i = 0; i < 120; i++) ids.push(f.store.addFinding(f.ctx, f.sessions[0], "Finding " + i).id);
  for (let i = 0; i < 3; i++) f.store.addFinding(f.ctx, otherSession, "Other " + i);
  f.store.findings.get(ids[0])!.status = "confirmed";
  f.store.findings.get(ids[1])!.status = "cleared";
  f.store.findings.get(ids[2])!.status = "cleared";
  f.store.appeals.set("appeal-1", { id: "appeal-1", findingId: ids[2], original: f.admin.id });
  f.store.findings.get(ids[3])!.status = "upheld";
  const reviewer = addStaff(f.store, f.orgId, "rev", ["reviewer"]);
  const running = await serve(f.store);
  try {
    const first = await running.call(f.admin, `/api/v1/findings?exam_id=${f.exam.id}`);
    assert.equal(first.status, 200);
    assert.equal(first.json.items.length, 50);
    assert.equal(first.json.total, 120);
    assert.equal(typeof first.json.next_cursor, "string", "opaque keyset cursor");
    assert.equal(first.json.offset, 0);
    const second = await running.call(f.admin, `/api/v1/findings?exam_id=${f.exam.id}&cursor=${first.json.next_cursor}`);
    assert.equal(second.json.items.length, 50);
    assert.equal(second.json.offset, 50);
    const third = await running.call(f.admin, `/api/v1/findings?exam_id=${f.exam.id}&cursor=${second.json.next_cursor}`);
    assert.equal(third.json.items.length, 20);
    assert.equal(third.json.next_cursor, null);
    const seen = [...first.json.items, ...second.json.items, ...third.json.items].map((row: { id: string }) => row.id);
    const ordered = [...ids].sort((a, b) => (f.store.findings.get(a)!.createdAt! - f.store.findings.get(b)!.createdAt!) || (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(seen, ordered, "pages are stable and complete, ordered by (created_at, id)");

    assert.equal((await running.call(f.admin, "/api/v1/findings")).json.total, 123, "no filter: every exam");
    assert.equal((await running.call(f.admin, `/api/v1/findings?exam_id=${other.id}`)).json.total, 3);
    const confirmed = await running.call(f.admin, `/api/v1/findings?exam_id=${f.exam.id}&status=confirmed`);
    assert.deepEqual(confirmed.json.items.map((row: { id: string }) => row.id), [ids[0]]);
    assert.equal((await running.call(f.admin, `/api/v1/findings?status=cleared`)).json.total, 2);
    const appealed = await running.call(f.admin, `/api/v1/findings?status=appealed`);
    assert.deepEqual(appealed.json.items.map((row: { id: string }) => row.id), ordered.filter((id) => id === ids[2] || id === ids[3]));
    assert.equal(appealed.json.items.find((row: { id: string }) => row.id === ids[2]).appealed, true);
    assert.equal((await running.call(f.admin, `/api/v1/findings?status=confirmed,cleared`)).json.total, 3);
    assert.equal((await running.call(f.admin, `/api/v1/findings?status=provisional&exam_id=${f.exam.id}`)).json.total, 116);

    assert.equal((await running.call(f.admin, `/api/v1/findings?status=deleted`)).status, 400);
    for (const bad of ["-1", "50", "not-a-cursor", Buffer.from(JSON.stringify(["x", 1])).toString("base64url"), Buffer.from("[1]").toString("base64url")]) {
      assert.equal((await running.call(f.admin, `/api/v1/findings?cursor=${encodeURIComponent(bad)}`)).status, 400, `cursor ${bad}`);
    }
    assert.equal((await running.call(f.admin, `/api/v1/findings?exam_id=missing`)).status, 404);
    // Reviewers only page through exams they are assigned to.
    assert.equal((await running.call(reviewer, `/api/v1/findings?exam_id=${f.exam.id}`)).status, 404);
    assert.equal((await running.call(reviewer, `/api/v1/findings`)).json.total, 0);
    f.store.staffAssignments.push({ examId: other.id, userId: reviewer.id, role: "reviewer" });
    assert.equal((await running.call(reviewer, `/api/v1/findings`)).json.total, 3);
  } finally { await running.close(); }
});

test("findings keyset paging does not skip rows when the filtered set changes between pages (#111)", async () => {
  const f = fixture(1);
  const ids: string[] = [];
  for (let i = 0; i < 120; i++) ids.push(f.store.addFinding(f.ctx, f.sessions[0], "Finding " + i).id);
  const running = await serve(f.store);
  try {
    const path = `/api/v1/findings?exam_id=${f.exam.id}&status=provisional`;
    const first = await running.call(f.admin, path);
    assert.equal(first.json.items.length, 50);
    // A reviewer decides every finding on the first page: they leave the provisional filter.
    for (const row of first.json.items as { id: string }[]) f.store.findings.get(row.id)!.status = "confirmed";
    const seen = new Set<string>((first.json.items as { id: string }[]).map((row) => row.id));
    let cursor: string | null = first.json.next_cursor;
    while (cursor) {
      const page = await running.call(f.admin, `${path}&cursor=${cursor}`);
      assert.equal(page.status, 200);
      for (const row of page.json.items as { id: string }[]) seen.add(row.id);
      cursor = page.json.next_cursor;
    }
    assert.equal(seen.size, 120, "an offset cursor would have skipped 50 provisional findings");
    assert.equal((await running.call(f.admin, `${path}&limit=10`)).json.items.length, 10);
    assert.equal((await running.call(f.admin, `${path}&limit=0`)).status, 400);
    assert.equal((await running.call(f.admin, `${path}&limit=51`)).status, 400);
  } finally { await running.close(); }
});

test("auth config names the identity provider origin so the console can validate logout_url", async () => {
  const store = new Store("idp-pepper");
  const cfg = loadConfig({ NODE_ENV: "test", OIDC_ISSUER: "https://idp.example.edu/realms/exams", OIDC_CLIENT_ID: "console",
    OIDC_CLIENT_SECRET: "secret", OIDC_REDIRECT_URL: "http://127.0.0.1/api/v1/auth/callback" });
  const server = http.createServer(createApp(cfg, store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const body = await (await fetch(`http://127.0.0.1:${port}/api/v1/auth/config`)).json();
    assert.equal(body.oidcEnabled, true);
    assert.equal(body.idpOrigin, "https://idp.example.edu");
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
