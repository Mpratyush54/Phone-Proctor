import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { startGateway } from "../src/gateway.js";
import { ANSWER_GRACE_MS, effectiveDeadline, settleAssessments, startAssessmentForSession, type ExamAttempt } from "../src/assessment.js";
import { Store, type StaffContext } from "../src/store.js";

function listen(server: http.Server, scheme = "http") {
  return new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("addr");
      resolve(`${scheme}://127.0.0.1:${addr.port}`);
    });
  });
}

async function call(base: string, path: string, init: RequestInit & { staff?: { raw: string; csrf: string } } = {}) {
  const headers = new Headers(init.headers);
  if (init.staff) {
    headers.set("cookie", `pp_session=${init.staff.raw}`);
    headers.set("x-csrf-token", init.staff.csrf);
  }
  if (init.body) headers.set("content-type", "application/json");
  const res = await fetch(base + path, { ...init, headers });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) as any : null };
}

function addStaff(store: Store, orgId: string, name: string, roles: string[]) {
  const user = store.upsertUser(`${name.toLowerCase()}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role: role as "reviewer" });
  return { id: user.id, session: store.createStaffSession(orgId, user.id) };
}

function enrolledSession(store: Store, ctx: StaffContext, policy: unknown = { camera: true }) {
  const exam = store.createExam(ctx, "E" + store.exams.size, "Exam", policy);
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s" + store.enrollments.size, display_name: "Ada Lovelace" }]);
  const enrollment = [...store.enrollments.values()].at(-1)!;
  const cred = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  return { exam, enrollment, cred, session: store.sessions.get(cred.session_id)! };
}

test("appeals: original reviewer is recorded, reviewers are assigned, decisions are restricted", async () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const author = { id: seeded.userId, session: store.createStaffSession(seeded.orgId, seeded.userId) };
  const second = addStaff(store, seeded.orgId, "Grace", ["reviewer"]);
  const third = addStaff(store, seeded.orgId, "Alan", ["reviewer"]);
  const { session, exam } = enrolledSession(store, store.lookupStaff(author.session.raw)!);
  // Reviewers only see exams they are assigned to (#76).
  for (const reviewer of [second, third]) store.assignStaff(store.lookupStaff(author.session.raw)!, exam.id, reviewer.id, "reviewer");
  const cfg = loadConfig({ NODE_ENV: "test", ORIGIN_ALLOWLIST: "http://127.0.0.1" } as NodeJS.ProcessEnv);
  const server = http.createServer(createApp(cfg, store));
  const base = await listen(server);
  try {
    const staff = await call(base, "/api/v1/staff?role=reviewer", { staff: author.session });
    assert.equal(staff.status, 200);
    assert.deepEqual(new Set(staff.json.items.map((row: { user_id: string }) => row.user_id)), new Set([author.id, second.id, third.id]));

    const created = await call(base, `/api/v1/sessions/${session.id}/findings`, { method: "POST", staff: author.session, body: JSON.stringify({ label: "Second person visible" }) });
    const findingId = created.json.id;
    const listed = await call(base, "/api/v1/findings", { staff: author.session });
    const row = listed.json.items.find((f: { id: string }) => f.id === findingId);
    assert.equal(row.original_reviewer_id, author.id);
    assert.equal(row.candidate_name, "Ada Lovelace");

    // Only a decided finding can be appealed, and only assigned reviewers other than the author decide it (#116).
    assert.equal((await call(base, `/api/v1/findings/${findingId}/appeal`, { method: "POST", staff: author.session, body: JSON.stringify({ appeal_reviewer_id: second.id }) })).status, 409);
    assert.equal((await call(base, `/api/v1/findings/${findingId}/decision`, { method: "POST", staff: author.session, body: JSON.stringify({ decision: "confirmed" }) })).status, 403);
    const fourth = addStaff(store, seeded.orgId, "Barbara", ["reviewer"]);
    store.assignStaff(store.lookupStaff(author.session.raw)!, exam.id, fourth.id, "reviewer");
    assert.equal((await call(base, `/api/v1/findings/${findingId}/reviewers`, { method: "POST", staff: author.session, body: JSON.stringify({ a: third.id, b: fourth.id }) })).status, 200);
    assert.equal((await call(base, `/api/v1/findings/${findingId}/decision`, { method: "POST", staff: third.session, body: JSON.stringify({ decision: "confirmed" }) })).status, 200);
    const self = await call(base, `/api/v1/findings/${findingId}/appeal`, { method: "POST", staff: author.session, body: JSON.stringify({ original_reviewer_id: author.id, appeal_reviewer_id: author.id }) });
    assert.equal(self.status, 403);
    const appeal = await call(base, `/api/v1/findings/${findingId}/appeal`, { method: "POST", staff: author.session, body: JSON.stringify({ original_reviewer_id: author.id, appeal_reviewer_id: second.id }) });
    assert.equal(appeal.status, 200);
    const appealId = appeal.json.id;

    const byAuthor = await call(base, `/api/v1/appeals/${appealId}/decision`, { method: "POST", staff: author.session, body: JSON.stringify({ outcome: "overturned", rationale: "I disagree" }) });
    assert.equal(byAuthor.status, 403);
    const byOther = await call(base, `/api/v1/appeals/${appealId}/decision`, { method: "POST", staff: fourth.session, body: JSON.stringify({ outcome: "upheld", rationale: "Looks fine" }) });
    assert.equal(byOther.status, 403);
    const invalid = await call(base, `/api/v1/appeals/${appealId}/decision`, { method: "POST", staff: second.session, body: JSON.stringify({ outcome: "maybe", rationale: "x" }) });
    assert.equal(invalid.status, 400);
    const decided = await call(base, `/api/v1/appeals/${appealId}/decision`, { method: "POST", staff: second.session, body: JSON.stringify({ outcome: "overturned", rationale: "The second person was a technician." }) });
    assert.equal(decided.status, 200);
    assert.equal(decided.json.decidedBy, second.id);
    assert.equal(typeof decided.json.decidedAt, "number");
    const again = await call(base, `/api/v1/appeals/${appealId}/decision`, { method: "POST", staff: second.session, body: JSON.stringify({ outcome: "upheld", rationale: "changed" }) });
    assert.equal(again.status, 409);
    const appeals = await call(base, "/api/v1/appeals", { staff: author.session });
    assert.equal(appeals.json.items[0].outcome, "overturned");
    assert.equal(store.findings.get(findingId)?.status, "overturned");

    // Confirm / clear a provisional finding, limited to assigned reviewers once assigned.
    const other = await call(base, `/api/v1/sessions/${session.id}/findings`, { method: "POST", staff: author.session, body: JSON.stringify({ label: "Looked away" }) });
    const assign = await call(base, `/api/v1/findings/${other.json.id}/reviewers`, { method: "POST", staff: author.session, body: JSON.stringify({ a: second.id, b: third.id }) });
    assert.equal(assign.status, 200);
    const unassigned = await call(base, `/api/v1/findings/${other.json.id}/decision`, { method: "POST", staff: author.session, body: JSON.stringify({ decision: "confirmed" }) });
    assert.equal(unassigned.status, 403);
    const cleared = await call(base, `/api/v1/findings/${other.json.id}/decision`, { method: "POST", staff: third.session, body: JSON.stringify({ decision: "cleared", note: "Reading the question aloud." }) });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.status, "cleared");
    assert.equal(cleared.json.decidedBy, third.id);
    const twice = await call(base, `/api/v1/findings/${other.json.id}/decision`, { method: "POST", staff: second.session, body: JSON.stringify({ decision: "confirmed" }) });
    assert.equal(twice.status, 409);
    assert.deepEqual(store.findingReviewers(other.json.id), { original: author.id, assigned: [second.id, third.id] });

    const detail = await call(base, `/api/v1/sessions/${session.id}`, { staff: author.session });
    assert.equal(detail.json.candidate.display_name, "Ada Lovelace");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("bulk recovery uses each session's current control generation; plain bulk resume stays rejected", () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const a = enrolledSession(store, ctx);
  const b = enrolledSession(store, ctx);
  for (const [session, generation] of [[a.session, 3], [b.session, 7]] as const) {
    Object.assign(session, { desired: "IN_EXAM", observed: "DEGRADED", connectivity: "online", controlGen: generation });
  }
  const ready = enrolledSession(store, ctx).session;
  const plain = store.bulkCommands(ctx, [a.session.id], "EXAM_RESUME", "k1");
  assert.equal(plain.all_ok, false, "without a generation proof a degraded session cannot be resumed");
  const result = store.bulkCommands(ctx, [a.session.id, b.session.id, ready.id], "RECOVER", "k2");
  assert.deepEqual(result.results.map((row) => row.ok), [true, true, false]);
  const commands = [...store.commands.values()].filter((c) => c.idempotencyKey.startsWith("k2"));
  assert.deepEqual(commands.map((c) => [c.type, (c.body as { expected_control_generation: number }).expected_control_generation]), [["EXAM_RESUME", 3], ["EXAM_RESUME", 7]]);
  assert.equal(store.bulkCommands(ctx, [a.session.id], "RECOVER", "k2").results[0].ok, false, "an older authorization cannot be reused");
});

test("warnings carry a staff message and a display receipt", () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const { session } = enrolledSession(store, ctx);
  assert.throws(() => store.acceptCommand(ctx, session.id, "WARN", "w0", { message: "x".repeat(501) }), /500/);
  const bulk = store.bulkCommands(ctx, [session.id], "WARN", "w1", { message: "Keep your eyes on your screen." });
  const cmd = store.commands.get(bulk.results[0].command_id!)!;
  assert.deepEqual(cmd.body, { message: "Keep your eyes on your screen." });
  const result = store.commandResult(session.id, cmd.id, true, session.observed, { displayed_at: 1_700_000_000 });
  assert.equal((result.result as { displayed_at: number }).displayed_at, 1_700_000_000);
});

function startedAttempt(policy: Record<string, unknown> = { camera: true }) {
  const store = new Store("pepper");
  const exam = { id: "exam", orgId: "org", code: "QA", title: "Exam", status: "OPEN", version: 1, policyId: "policy" };
  const session = { id: "session", examId: exam.id, orgId: exam.orgId, enrollmentId: "enrollment", desired: "IN_EXAM",
    observed: "IN_EXAM", controlGen: 1, connGen: 1, connectivity: "online", attention: "normal" };
  store.exams.set(exam.id, exam);
  store.policies.set("policy", { id: "policy", examId: exam.id, version: 1, body: policy, immutable: true });
  store.sessions.set(session.id, session);
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: "device" });
  store.devices.set("device", { id: "device", enrollmentId: session.enrollmentId, kind: "laptop", familyId: "family" });
  store.candidateAccess.set(session.enrollmentId, { codeHash: "used", codeExpires: 0, browserHash: "joined", browserExpires: Date.now() + 3_600_000, deviceId: "device" });
  store.assessments.set(exam.id, { durationMinutes: 10, instructions: "", restrictClipboard: false, version: 1, questions: [{ type: "written", prompt: "Explain." }] });
  startAssessmentForSession(store, session.id, true);
  const attempt = store.examAttempts.get(session.enrollmentId)!;
  return { store, session, attempt };
}

test("time paused by staff or lost to an outage is not charged and is recorded", () => {
  const { store, session, attempt } = startedAttempt();
  const t0 = attempt.startedAt;
  const original = attempt.deadline;
  settleAssessments(store, t0 + 1_000);
  session.desired = "PAUSED";
  settleAssessments(store, t0 + 60_000);
  assert.equal(effectiveDeadline(store, attempt, t0 + 90_000), original + 30_000, "the clock is stopped while paused");
  session.desired = "IN_EXAM";
  settleAssessments(store, t0 + 180_000);
  assert.equal(attempt.deadline, original + 120_000);
  session.connectivity = "offline";
  settleAssessments(store, t0 + 200_000);
  session.connectivity = "online";
  session.observed = "DEGRADED";
  settleAssessments(store, t0 + 230_000);
  session.observed = "IN_EXAM";
  settleAssessments(store, t0 + 260_000);
  // One laptop offline (#118) or reporting itself interrupted (#121) is not server-confirmed: its
  // 30 s each wait for staff approval.
  assert.equal(attempt.deadline, original + 120_000);
  assert.deepEqual(attempt.pendingCredits?.map((row) => [row.reason, row.ms]), [["device_offline", 30_000], ["device_interrupted", 30_000]]);
  const adjustments = (session as { timeline?: { event_type: string; details?: Record<string, unknown> }[] }).timeline!
    .filter((e) => e.event_type === "EXAM_CLOCK_ADJUSTED").map((e) => [e.details!.reason, e.details!.credited_ms]);
  assert.deepEqual(adjustments, [["paused_by_staff", 120_000], ["device_offline", 0], ["device_interrupted", 0]]);
  settleAssessments(store, attempt.deadline + ANSWER_GRACE_MS - 1);
  assert.equal(attempt.receipt, undefined);
  settleAssessments(store, attempt.deadline + ANSWER_GRACE_MS);
  assert.equal(attempt.receipt?.reason, "time_limit");
});

test("credited time is capped by policy and server downtime is credited after a restart", () => {
  const { store, session, attempt } = startedAttempt({ camera: true, max_clock_extension_minutes: 1 });
  const t0 = attempt.startedAt;
  const original = attempt.deadline;
  settleAssessments(store, t0);
  session.desired = "PAUSED";
  settleAssessments(store, t0 + 1_000);
  session.desired = "IN_EXAM";
  settleAssessments(store, t0 + 301_000);
  assert.equal(attempt.deadline, original + 60_000, "credit never exceeds the policy cap");
  assert.equal(attempt.adjustments?.at(-1)?.capReached, true);

  // A restarted process sees a new attempt object whose last durable check is old.
  const restarted = startedAttempt();
  const copy: ExamAttempt = structuredClone(restarted.attempt);
  copy.lastAccruedAt = restarted.attempt.startedAt + 10_000;
  restarted.store.examAttempts.set(copy.enrollmentId, copy);
  const before = copy.deadline;
  settleAssessments(restarted.store, copy.lastAccruedAt + 120_000);
  settleAssessments(restarted.store, copy.lastAccruedAt + 121_000);
  assert.equal(copy.deadline, before + 120_000);
  assert.equal(copy.adjustments?.[0].reason, "server_unavailable");
});

test("gateway records server-side disconnect and reconnect events", async () => {
  const store = new Store();
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const { cred, exam } = enrolledSession(store, ctx);
  const server = startGateway(store, { listen: false });
  const url = await listen(server, "ws");
  const connect = async () => {
    const ws = new WebSocket(url);
    await new Promise((resolve) => ws.once("open", resolve));
    const recv = () => new Promise<Record<string, unknown>>((resolve) => ws.once("message", (data) => resolve(JSON.parse(String(data)))));
    ws.send(JSON.stringify({ v: 1, type: "hello" }));
    await recv();
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: { device_credential_id: cred.device_credential_id, refresh_token: cred.refresh_token, session_id: cred.session_id } }));
    assert.equal((await recv()).type, "resumed");
    return ws;
  };
  const kinds = () => (store.sessions.get(cred.session_id)!.timeline || []).map((e) => e.event_type);
  const waitFor = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20)); };
  try {
    const first = await connect();
    assert.deepEqual(kinds(), []);
    first.close();
    await waitFor(() => kinds().includes("DISCONNECTED"));
    const second = await connect();
    await waitFor(() => kinds().includes("RECONNECTED"));
    assert.deepEqual(kinds(), ["DISCONNECTED", "RECONNECTED"]);
    const row = store.snapshot(exam.id).sessions[0] as { connection_signal?: { kind: string } };
    assert.equal(row.connection_signal?.kind, "RECONNECTED");
    second.close();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("phone polling, loss, restore and phone-initiated unpairing are recorded by the server", async () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const { session, exam } = enrolledSession(store, ctx, { camera: true, phone_evidence: true });
  const phone = store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
  const cfg = loadConfig({ NODE_ENV: "test", ORIGIN_ALLOWLIST: "http://127.0.0.1" } as NodeJS.ProcessEnv);
  const server = http.createServer(createApp(cfg, store));
  const base = await listen(server);
  const headers = { authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id };
  // Loss and unpairing also raise triage findings (AI_FLAG rows, signals.test.ts); this test is about the server's own records.
  const kinds = () => (session.timeline || []).map((e) => e.event_type).filter((kind) => kind !== "AI_FLAG");
  try {
    Object.assign(session, { desired: "IN_EXAM", observed: "IN_EXAM", connectivity: "online" });
    assert.equal((await call(base, `/api/v1/sessions/${session.id}/phone-status`, { headers })).status, 200);
    const seen = session.phoneSeenAt!;
    store.sweepPhones(seen + 19_000);
    assert.deepEqual(kinds(), []);
    store.sweepPhones(seen + 21_000);
    store.sweepPhones(seen + 40_000);
    assert.deepEqual(kinds(), ["PHONE_LOST"]);
    assert.equal((await call(base, `/api/v1/sessions/${session.id}/phone-status`, { headers })).status, 200);
    assert.deepEqual(kinds(), ["PHONE_LOST", "PHONE_RESTORED"]);

    const wrong = await call(base, `/api/v1/sessions/${session.id}/phone-unpair`, { method: "POST", headers: { ...headers, authorization: "Bearer nope" } });
    assert.equal(wrong.status, 401);
    const unpaired = await call(base, `/api/v1/sessions/${session.id}/phone-unpair`, { method: "POST", headers });
    assert.equal(unpaired.status, 204);
    assert.equal(store.devices.get(phone.device_credential_id)?.revoked, true);
    assert.deepEqual(kinds(), ["PHONE_LOST", "PHONE_RESTORED", "PHONE_UNPAIRED"]);
    assert.equal((await call(base, `/api/v1/sessions/${session.id}/phone-status`, { headers })).status, 401);
    store.sweepPhones(Date.now() + 60_000);
    assert.equal(kinds().length, 3, "an unpaired phone is not reported lost");
    const row = store.snapshot(exam.id).sessions[0] as { phone_signal?: { kind: string } };
    assert.equal(row.phone_signal?.kind, "PHONE_UNPAIRED");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("review summary separates camera, screen, workspace, phone and connection signals", async () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const staff = store.createStaffSession(seeded.orgId, seeded.userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const { session, exam, enrollment } = enrolledSession(store, ctx);
  store.assessments.set(exam.id, { durationMinutes: 10, instructions: "", restrictClipboard: false, version: 1, questions: [{ type: "written", prompt: "Explain." }] });
  store.examAttempts.set(enrollment.id, { enrollmentId: enrollment.id, sessionId: session.id, startedAt: Date.now(), deadline: Date.now() + 600_000,
    version: 0, answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {} });
  const events = [{ event_type: "FACE_ABSENT" }, { event_type: "OBSERVATION_UNAVAILABLE", capability: "camera" },
    { event_type: "OBSERVATION_UNAVAILABLE", capability: "screen" }, { event_type: "OBSERVATION_UNAVAILABLE", capability: "workspace" },
    { event_type: "OBSERVATION_UNAVAILABLE", capability: "connection" }];
  events.forEach((payload, index) => store.ingestEvent(session.id, index + 1, "b" + index, "a".repeat(64), payload));
  store.recordServerEvent(session.id, "DISCONNECTED");
  store.recordServerEvent(session.id, "PHONE_LOST");
  const cfg = loadConfig({ NODE_ENV: "test", ORIGIN_ALLOWLIST: "http://127.0.0.1" } as NodeJS.ProcessEnv);
  const server = http.createServer(createApp(cfg, store));
  const base = await listen(server);
  try {
    const result = await call(base, `/api/v1/exams/${exam.id}/submissions`, { staff });
    const row = result.json.items[0];
    assert.deepEqual(row.camera, { absence: 1, multipleFaces: 0, unavailable: 1 });
    assert.deepEqual(row.capabilities, {
      camera: { absence: 1, multipleFaces: 0, unavailable: 1 }, screen: { unavailable: 1 }, workspace: { unavailable: 1 },
      phone: { lost: 1, unpaired: 0 }, connection: { disconnected: 1, interrupted: 1 },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
