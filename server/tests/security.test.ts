import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ApiError, RETENTION, Store } from "../src/store.js";

function fixture() {
  const store = new Store("test-pepper");
  const local = store.seedDev();
  const session = store.createStaffSession(local.orgId, local.userId);
  const ctx = store.lookupStaff(session.raw)!;
  const exam = store.createExam(ctx, "SEC", "Security exam", { prechecks: false });
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Candidate" }]);
  store.openExam(ctx, exam.id); // enrollment can only be redeemed while the exam is OPEN
  const enrollment = [...store.enrollments.values()][0];
  const device = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fingerprint");
  return { store, session, ctx, exam, device };
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return { base: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("sensitive routes deny unauthenticated requests and ignore forged OIDC cookie claims", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    for (const path of [
      `/api/v1/sessions/${f.device.session_id}/media/uploads`, `/api/v1/media/m/verify`,
      `/api/v1/findings/f/reviewers`, `/api/v1/findings/f/appeal`, "/api/v1/auth/step-up", "/api/v1/auth/logout",
    ]) {
      const response = await fetch(running.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(response.status, 401, path);
    }
    const before = f.store.staffSessions.size;
    const response = await fetch(running.base + "/api/v1/auth/callback?state=attacker&nonce=n", {
      redirect: "manual", headers: { cookie: `pp_oidc=${encodeURIComponent(JSON.stringify({ state: "attacker", nonce: "n", verifier: "v" }))}` },
    });
    assert.equal(response.status, 401);
    assert.equal(f.store.staffSessions.size, before);
    assert.equal(response.headers.get("set-cookie"), null);
  } finally { await running.close(); }
});

test("tenant checks cover console streams, readiness, commands, findings, media, and legal holds", async () => {
  const f = fixture();
  const other = f.store.createOrg("Other", "other");
  const user = f.store.upsertUser("other@example.com", "issuer", "other", "Other");
  f.store.memberships.set(`${other.id}:${user.id}`, { orgId: other.id, userId: user.id });
  f.store.roles.push({ orgId: other.id, userId: user.id, role: "platform_ops" });
  const outsider = f.store.createStaffSession(other.id, user.id);
  f.store.markStepUp(outsider.raw);
  const command = f.store.acceptCommand(f.ctx, f.device.session_id, "WARN", "warn", {});
  const finding = f.store.addFinding(f.ctx, f.device.session_id, "Needs human review");
  const running = await serve(f.store);
  try {
    const headers = { cookie: `pp_session=${outsider.raw}`, "content-type": "application/json", "x-csrf-token": outsider.csrf };
    assert.equal((await fetch(running.base + "/api/v1/findings", { headers })).status, 403, "platform operations cannot read tenant evidence");
    for (const role of ["reviewer", "exam_admin", "lead_invigilator"] as const) {
      f.store.roles.push({ orgId: other.id, userId: user.id, role });
    }
    for (const path of [
      `/api/v1/exams/${f.exam.id}/readiness`, `/api/v1/exams/${f.exam.id}/sessions`,
      `/api/v1/exams/${f.exam.id}/enrollments`, `/api/v1/console/snapshot?exam_id=${f.exam.id}`,
      `/api/v1/console/deltas?exam_id=${f.exam.id}`, `/api/v1/commands/${command.id}`,
      `/api/v1/sessions/${f.device.session_id}/thumbnail`, `/api/v1/health/exams/${f.exam.id}`,
    ]) assert.equal((await fetch(running.base + path, { headers })).status, 404, path); // cross-tenant reads as not found
    for (const path of [
      `/api/v1/findings/${finding.id}/reviewers`, `/api/v1/findings/${finding.id}/appeal`,
      `/api/v1/sessions/${f.device.session_id}/legal-hold`, `/api/v1/sessions/${f.device.session_id}/live/start`,
      `/api/v1/sessions/${f.device.session_id}/media/uploads`,
    ]) assert.equal((await fetch(running.base + path, { method: "POST", headers, body: "{}" })).status, 404, path);
    assert.deepEqual((await (await fetch(running.base + "/api/v1/findings", { headers })).json()).items, []);
    assert.equal(f.store.legalHold.size, 0);
  } finally { await running.close(); }
});

test("logout and development step-up require session-bound CSRF", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    for (const path of ["/api/v1/auth/logout", "/api/v1/auth/step-up"]) {
      const response = await fetch(running.base + path, { method: "POST", headers: { cookie: `pp_session=${f.session.raw}` } });
      assert.equal(response.status, 403);
    }
    assert.ok(f.store.lookupStaff(f.session.raw));
    assert.equal(f.store.lookupStaff(f.session.raw)?.stepUpUntil, undefined);
  } finally { await running.close(); }
});

test("device authentication needs secret, scope, kind, and active credential family", () => {
  const f = fixture();
  assert.equal(f.store.authenticateDevice(f.device.session_id, f.device.device_credential_id, f.device.refresh_token, "laptop"), true);
  assert.equal(f.store.authenticateDevice(f.device.session_id, f.device.device_credential_id, "wrong"), false);
  assert.equal(f.store.authenticateDevice(f.device.session_id, f.device.device_credential_id, f.device.refresh_token, "phone"), false);
  assert.equal(f.store.authenticateDevice("other", f.device.device_credential_id, f.device.refresh_token), false);
  f.store.devices.get(f.device.device_credential_id)!.revoked = true;
  assert.equal(f.store.authenticateDevice(f.device.session_id, f.device.device_credential_id, f.device.refresh_token), false);
});

test("terminal sessions and immutable policy cannot be changed or resurrected", () => {
  const f = fixture();
  assert.throws(() => f.store.acceptCommand(f.ctx, f.device.session_id, "UNKNOWN", "unknown", {}), ApiError);
  assert.throws(() => f.store.acceptCommand(f.ctx, f.device.session_id, "EXAM_RESUME", "resume-before-pause", {}), ApiError);
  // The fixture already opened the exam (required before enrollment); it cannot be opened twice.
  assert.throws(() => f.store.openExam(f.ctx, f.exam.id), ApiError);
  assert.throws(() => f.store.updatePolicy(f.ctx, f.exam.id, { camera: false }), ApiError);
  f.store.markStepUp(f.session.raw);
  const ctx = f.store.lookupStaff(f.session.raw)!;
  const end = f.store.acceptCommand(ctx, f.device.session_id, "EXAM_END", "end", {});
  f.store.commandResult(f.device.session_id, end.id, true, "ENDED");
  assert.throws(() => f.store.acceptCommand(ctx, f.device.session_id, "EXAM_START", "resurrect", {}), ApiError);
  assert.throws(() => f.store.commandResult(f.device.session_id, end.id, true, "READY"), ApiError);
  assert.throws(() => f.store.issueToken(ctx, [...f.store.enrollments.keys()][0]), ApiError);
});

test("event cursor fills gaps and evidence is preserved beyond the old truncation threshold", () => {
  const f = fixture();
  const sid = f.device.session_id;
  const payload = { event_type: "VIOLATION" };
  assert.equal(f.store.ingestEvent(sid, 2, "second", "b".repeat(64), payload).acked_through, 0);
  assert.equal(f.store.ingestEvent(sid, 1, "first", "a".repeat(64), payload).acked_through, 2);
  assert.throws(() => f.store.ingestEvent(sid, -1, "bad", "a".repeat(64), payload));
  assert.throws(() => f.store.ingestEvent(sid, 3, "bad", "invalid", payload));
  // The old fixed 5000-row truncation is gone. Memory now keeps a bounded recent
  // window per session (PostgreSQL holds full history; see phase0-durability tests),
  // and nothing is dropped below the compaction threshold (#127: it scales with the
  // sessions, RETENTION.eventsMin for a single one).
  const below = RETENTION.eventsMin - 2;
  for (let i = 0; i < below; i++) f.store.ingestEvent(sid, i + 3, `batch-${i}`, "c".repeat(64), payload);
  assert.equal(f.store.events.length, RETENTION.eventsMin);
  assert.equal(f.store.events[0].batchId, "second");
  for (let i = below; i < 5000; i++) f.store.ingestEvent(sid, i + 3, `batch-${i}`, "c".repeat(64), payload);
  f.store.ingestEvent(sid, 5003, "after-threshold", "d".repeat(64), payload);
  assert.equal(f.store.eventsIngested, 5003);
  assert.equal(f.store.cursors.get(sid), 5003);
  assert.equal(f.store.recentEvents(sid).at(-1)?.batchId, "after-threshold", "the recent window is kept");
  assert.ok(f.store.events.length >= RETENTION.eventsPerSession && f.store.events.length < 5003, `events ${f.store.events.length}`);
});

test("stream cursors never reset after retention and stale consumers must request a snapshot", () => {
  const store = new Store();
  assert.equal(store.readiness("empty-exam"), "Blocked");
  store.appendStream("old-exam", {});
  store.examStream = Array.from({ length: 20001 }, (_, i) => ({ examId: "busy-exam", seq: i + 1, payload: {} }));
  store.appendStream("busy-exam", {});
  assert.equal(store.examStream.some((row) => row.examId === "old-exam"), false);
  assert.equal(store.appendStream("old-exam", {}), 2);
  assert.throws(() => store.deltas("old-exam", 0), /reload the snapshot/);
  assert.equal(store.snapshot("old-exam").stream_seq, 2);
});

test("policy save requires the current version to prevent lost updates", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    const headers = { cookie: `pp_session=${f.session.raw}`, "content-type": "application/json", "x-csrf-token": f.session.csrf };
    // The fixture exam is OPEN (so its candidate could enroll); version checks apply to draft policies.
    const draft = f.store.createExam(f.ctx, "DRAFT", "Draft exam", {});
    const target = running.base + `/api/v1/exams/${draft.id}/policy`;
    assert.equal((await fetch(target, { method: "PATCH", headers, body: "{}" })).status, 428);
    assert.equal((await fetch(target, { method: "PATCH", headers: { ...headers, "if-match": "1" }, body: '{"camera":true}' })).status, 200);
    assert.equal((await fetch(target, { method: "PATCH", headers: { ...headers, "if-match": "1" }, body: '{"camera":false}' })).status, 409);
    assert.deepEqual([...f.store.policies.values()].find((p) => p.examId === draft.id)!.body, { camera: true });
  } finally { await running.close(); }
});

test("unknown API routes return JSON errors, never the console HTML", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    const response = await fetch(running.base + "/api/v1/missing-endpoint", { headers: { cookie: `pp_session=${f.session.raw}`, accept: "text/html" } });
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") || "", /application\/json/);
    assert.equal((await response.json()).code, "NOT_FOUND");
    assert.match(response.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    const invalidCursor = await fetch(running.base + `/api/v1/exams/${f.exam.id}/sessions?cursor=NaN`, { headers: { cookie: `pp_session=${f.session.raw}` } });
    assert.equal(invalidCursor.status, 400);
  } finally { await running.close(); }
});

test("expired dispatched controls can be explicitly retried and recovery requires current generation proof", () => {
  const f = fixture();
  const sid = f.device.session_id;
  const start = f.store.acceptCommand(f.ctx, sid, "EXAM_START", "start", {});
  f.store.markDispatched(start.id);
  assert.throws(() => f.store.acceptCommand(f.ctx, sid, "EXAM_START", "duplicate-start", {}));
  start.createdAt = Date.now() - 200_000;
  assert.equal(f.store.expireStaleCommands(), 1);
  const retry = f.store.acceptCommand(f.ctx, sid, "EXAM_START", "retry-start", {});
  assert.equal(retry.status, "accepted");
  const warning = f.store.acceptCommand(f.ctx, sid, "WARN", "warning", {});
  assert.equal(warning.controlGen, retry.controlGen);
  f.store.commandResult(sid, retry.id, true, "IN_EXAM");
  assert.equal(f.store.sessions.get(sid)?.observed, "IN_EXAM");
  assert.throws(() => f.store.acceptCommand(f.ctx, sid, "EXAM_RESUME", "missing-proof", {}));
  assert.throws(() => f.store.acceptCommand(f.ctx, sid, "EXAM_RESUME", "stale-proof", { expected_control_generation: 0 }));
  const current = f.store.sessions.get(sid)!.controlGen;
  const recovery = f.store.acceptCommand(f.ctx, sid, "EXAM_RESUME", "recovery", { expected_control_generation: current });
  assert.equal(recovery.controlGen, current + 1);
});

test("new authorized lifecycle targets supersede older undelivered controls", () => {
  const f = fixture();
  const sid = f.device.session_id;
  const start = f.store.acceptCommand(f.ctx, sid, "EXAM_START", "start", {});
  f.store.markStepUp(f.session.raw);
  const end = f.store.acceptCommand(f.store.lookupStaff(f.session.raw)!, sid, "EXAM_END", "end", {});
  assert.equal(f.store.commands.get(start.id)?.status, "expired");
  assert.deepEqual(f.store.pendingCommands(sid).map((command) => command.id), [end.id]);
  assert.throws(() => f.store.commandResult(sid, start.id, true, "IN_EXAM"));
});
