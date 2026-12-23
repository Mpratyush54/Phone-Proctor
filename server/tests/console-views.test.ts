import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import type { TriageItem } from "../src/triage.js";

type Staff = { id: string; raw: string; csrf: string };

function addStaff(store: Store, orgId: string, name: string, roles: Role[]): Staff {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, raw: session.raw, csrf: session.csrf };
}

function fixture(candidates = 4) {
  const store = new Store("console-views-pepper");
  const { orgId, userId } = store.seedDev();
  const session = store.createStaffSession(orgId, userId);
  const admin: Staff = { id: userId, raw: session.raw, csrf: session.csrf };
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "VIEW-1", "Workspace exam", { camera: true, screen: true, network_lock_required: true });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: "S" + i, display_name: "Candidate " + i })));
  const enrollments = [...store.enrollments.values()].filter((e) => e.examId === exam.id).sort((a, b) => a.displayName.localeCompare(b.displayName));
  // The first two join; the second one's exam ends.
  const sessions = enrollments.slice(0, 2).map((e, i) => store.redeemEnrollment(store.issueToken(ctx, e.id).token, "fp" + i).session_id);
  store.sessions.get(sessions[1])!.desired = "ENDED";
  store.sessions.get(sessions[1])!.observed = "ENDED";
  return { store, orgId, admin, ctx, exam, enrollments, sessions };
}

function openItem(store: Store, examId: string, sessionId: string, over: Partial<TriageItem> = {}) {
  const id = "item-" + store.triageItems.size;
  const ex = store.exams.get(examId)!;
  store.triageItems.set(id, { id, orgId: ex.orgId, examId, sessionId, kind: "alert", severity: "high", reason: "test", types: [], episodeIds: [], evidence: [],
    riskAtCreation: 0, status: "open", createdAt: 1, updatedAt: 1, ...over } as TriageItem);
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (staff: Staff | null, path: string) => {
    const response = await fetch(base + path, { headers: staff ? { cookie: `pp_session=${staff.raw}` } : {} });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("console exams list: counts, flags waiting for every exam in scope, and nothing outside it", async () => {
  const f = fixture();
  // Twelve open exams with an open flag each: every one is counted, not the first ten (#145's intent).
  const more = Array.from({ length: 12 }, (_, i) => {
    const exam = f.store.createExam(f.ctx, "MORE-" + i, "More " + i, { camera: true });
    f.store.openExam(f.ctx, exam.id);
    openItem(f.store, exam.id, "");
    return exam;
  });
  openItem(f.store, f.exam.id, f.sessions[0]);
  openItem(f.store, f.exam.id, f.sessions[0], { status: "resolved" });
  openItem(f.store, f.exam.id, "", { kind: "system", alarm: { kind: "media_outage", since: 1 } } as Partial<TriageItem>);
  const draft = f.store.createExam(f.ctx, "DRAFT-1", "Draft", { camera: true });
  const reviewer = addStaff(f.store, f.orgId, "rev", ["reviewer"]);
  f.store.staffAssignments.push({ examId: f.exam.id, userId: reviewer.id, role: "reviewer" });
  const running = await serve(f.store);
  try {
    assert.equal((await running.call(null, "/api/v1/console/exams")).status, 401);
    const list = await running.call(f.admin, "/api/v1/console/exams");
    assert.equal(list.status, 200);
    assert.equal(list.json.items.length, 14);
    const row = list.json.items.find((e: { id: string }) => e.id === f.exam.id);
    assert.deepEqual(row.candidates, { total: 4, joined: 2, in_exam: 0, finished: 1 });
    assert.equal(row.flags_waiting, 2, "open items only, the exam-wide one included");
    assert.deepEqual(row.alarms, ["media"]);
    for (const exam of more) assert.equal(list.json.items.find((e: { id: string }) => e.id === exam.id).flags_waiting, 1);
    assert.equal(list.json.items.find((e: { id: string }) => e.id === draft.id).flags_waiting, 0);
    // A reviewer sees only the exam they are assigned to, and no queue counts (no session.live_view).
    const scoped = await running.call(reviewer, "/api/v1/console/exams");
    assert.deepEqual(scoped.json.items.map((e: { id: string }) => e.id), [f.exam.id]);
    assert.equal(scoped.json.items[0].flags_waiting, null);
    assert.deepEqual(scoped.json.items[0].alarms, []);
  } finally { await running.close(); }
});

test("exam workspace: header, counts per status, permissions on the exam and setup progress", async () => {
  const f = fixture();
  openItem(f.store, f.exam.id, f.sessions[0]);
  const invigilator = addStaff(f.store, f.orgId, "inv", ["invigilator"]);
  const outsider = addStaff(f.store, f.orgId, "out", ["invigilator"]);
  f.store.staffAssignments.push({ examId: f.exam.id, userId: invigilator.id, role: "invigilator" });
  const running = await serve(f.store);
  try {
    const ws = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/workspace`);
    assert.equal(ws.status, 200);
    assert.equal(ws.json.exam.status, "OPEN");
    assert.equal(ws.json.exam.has_question_paper, false);
    assert.equal(ws.json.exam.policy.immutable, true);
    assert.equal(ws.json.exam.policy.rules.camera, true);
    assert.equal(ws.json.exam.policy.rules.network_lock_required, true);
    assert.equal(ws.json.exam.policy.rules.hotspot_required, false);
    assert.equal(ws.json.counts.roster, 4);
    assert.equal(ws.json.counts.joined, 2);
    assert.equal(ws.json.counts.not_joined, 2);
    assert.equal(ws.json.counts.finished, 1);
    assert.equal(ws.json.counts.flags_waiting, 1);
    assert.equal(ws.json.setup.sign_in_issued, 0);
    assert.ok(ws.json.my_permissions.includes("exam.end"));
    const inv = await running.call(invigilator, `/api/v1/exams/${f.exam.id}/workspace`);
    assert.equal(inv.status, 200);
    assert.ok(!inv.json.my_permissions.includes("exam.write"), "permissions are the roles assigned on this exam");
    assert.ok(inv.json.my_permissions.includes("session.live_view"));
    assert.equal(inv.json.setup.sign_in_issued, null, "sign-in counts need roster.import");
    assert.equal((await running.call(outsider, `/api/v1/exams/${f.exam.id}/workspace`)).status, 404, "outside the exam's scope: a uniform not found");
    assert.equal((await running.call(f.admin, `/api/v1/exams/00000000-0000-4000-8000-000000000009/workspace`)).status, 404);
  } finally { await running.close(); }
});

test("candidates tab: one row per candidate with status, filters, search and paging", async () => {
  const f = fixture(5);
  openItem(f.store, f.exam.id, f.sessions[0]);
  const running = await serve(f.store);
  try {
    const all = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/candidates`);
    assert.equal(all.status, 200);
    assert.equal(all.json.total, 5);
    assert.deepEqual(all.json.items.map((r: { display_name: string }) => r.display_name), ["Candidate 0", "Candidate 1", "Candidate 2", "Candidate 3", "Candidate 4"]);
    const [first, second, third] = all.json.items;
    assert.equal(first.session_id, f.sessions[0]);
    assert.notEqual(first.status, "not_joined");
    assert.equal(first.flags_waiting, 1);
    assert.equal(second.status, "finished");
    assert.equal(third.status, "not_joined");
    assert.equal(third.session_id, null);
    assert.equal(third.sign_in.issued, false, "roster managers see sign-in status");
    assert.equal(all.json.counts.not_joined, 3);
    assert.equal(all.json.counts.all, 5);
    const waiting = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/candidates?status=not_joined&limit=2`);
    assert.equal(waiting.json.items.length, 2);
    assert.equal(waiting.json.total, 3);
    assert.equal(waiting.json.next_cursor, 2);
    const next = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/candidates?status=not_joined&limit=2&cursor=2`);
    assert.equal(next.json.items.length, 1);
    assert.equal(next.json.next_cursor, null);
    const search = await running.call(f.admin, `/api/v1/exams/${f.exam.id}/candidates?q=s3`);
    assert.deepEqual(search.json.items.map((r: { user_id: string }) => r.user_id), ["S3"]);
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}/candidates?status=bogus`)).status, 400);
    assert.equal((await running.call(f.admin, `/api/v1/exams/${f.exam.id}/candidates?limit=900`)).status, 400);
    // A reviewer reads statuses but not sign-in details or queue counts.
    const reviewer = addStaff(f.store, f.orgId, "rev2", ["reviewer"]);
    f.store.staffAssignments.push({ examId: f.exam.id, userId: reviewer.id, role: "reviewer" });
    const read = await running.call(reviewer, `/api/v1/exams/${f.exam.id}/candidates`);
    assert.equal(read.status, 200);
    assert.equal(read.json.items[0].sign_in, undefined);
    assert.equal(read.json.items[0].flags_waiting, null);
  } finally { await running.close(); }
});

test("the console read models are reads: they change no state", async () => {
  const f = fixture();
  const running = await serve(f.store);
  const before = JSON.stringify({ sessions: [...f.store.sessions.values()], items: [...f.store.triageItems.values()], exams: [...f.store.exams.values()] });
  const audit = f.store.audit.length;
  try {
    for (const path of ["/api/v1/console/exams", `/api/v1/exams/${f.exam.id}/workspace`, `/api/v1/exams/${f.exam.id}/candidates`]) {
      assert.equal((await running.call(f.admin, path)).status, 200, path);
    }
  } finally { await running.close(); }
  assert.equal(JSON.stringify({ sessions: [...f.store.sessions.values()], items: [...f.store.triageItems.values()], exams: [...f.store.exams.values()] }), before);
  assert.equal(f.store.audit.length, audit);
  const source = readFileSync(new URL("../src/console-views.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /app\.(post|put|patch|delete)\(/, "only GET routes");
});
