// #131 exam clock edges (round-3 judge): a restart during an open hold, the supervision grace after a
// hold, denying device time still in progress, the review item's offline time after pre-emption, and
// saves to unreached questions in the post-deadline grace.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { accrueClock, decideClock, settleAssessments, startAssessmentForSession, HOLD_REVIEW_AFTER_MS, type ExamAttempt } from "../src/assessment.js";
import { installSupervision, SUPERVISION_GRACE_MS } from "../src/supervision.js";

function running(startedAt: number, policy: Record<string, unknown> = { camera: true, prechecks: false, rescan_after_offline_seconds: 0 }) {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "J" + Math.random().toString(36).slice(2, 7), "Judge", policy);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "S1" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "device");
  const session = store.sessions.get(laptop.session_id)!;
  Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
  const attempt: ExamAttempt = { id: "a", enrollmentId: enrollment.id, sessionId: session.id, startedAt, deadline: startedAt + 3600_000, version: 0,
    answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: startedAt };
  store.examAttempts.set(enrollment.id, attempt);
  return { store, session, attempt };
}
const clockItems = (store: Store, sid: string) => [...store.triageItems.values()].filter((i) => i.sessionId === sid && i.types.includes("CLOCK_HOLD_REVIEW") && i.status === "open");
const pendingMs = (attempt: ExamAttempt) => (attempt.pendingCredits ?? []).reduce((s, r) => s + r.ms, 0);

/** What a checkpoint restore does: a fresh attempt object (unseen), every laptop offline, serverAliveAt = last heartbeat. */
function restart(store: Store, attempt: ExamAttempt, aliveAt: number) {
  const fresh = structuredClone(attempt);
  store.examAttempts.set(attempt.enrollmentId, fresh);
  store.serverAliveAt = aliveAt;
  for (const s of store.sessions.values()) s.connectivity = "offline";
  return fresh;
}

test("#131 R1 a restart during a staff pause: the outage and the reconnect after it are credited", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0);
  accrueClock(store, attempt, t0);
  session.desired = "PAUSED"; accrueClock(store, attempt, t0 + 1_000);
  assert.equal(attempt.hold?.reason, "paused_by_staff");
  const a = restart(store, attempt, t0 + 2_000);
  const up = t0 + 5 * 60_000;
  accrueClock(store, a, up);                                            // checkpoint load
  assert.equal(a.offline?.confirmed, true, "the offline record set in the first check after the outage is confirmed");
  session.connectivity = "online"; accrueClock(store, a, up + 90_000);  // laptop reconnects 90 s later
  session.desired = "IN_EXAM"; accrueClock(store, a, up + 120_000);
  assert.equal(a.creditedMs, up + 120_000 - (t0 + 1_000), `credited ${a.creditedMs}, pending ${JSON.stringify(a.pendingCredits)}`);
  assert.equal(pendingMs(a), 0);
  const reasons = (a.adjustments ?? []).map((row) => row.reason);
  assert.deepEqual(reasons.slice(0, 2), ["paused_by_staff", "server_unavailable"], "the pause ends where the server went down");
  assert.equal(a.adjustments![0].to, t0 + 2_000);
});

test("#131 R2 a restart while an unconfirmed device_offline hold is open: the server's own downtime is credited", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0);
  accrueClock(store, attempt, t0);
  session.connectivity = "offline"; accrueClock(store, attempt, t0 + 1_000);
  assert.equal(attempt.hold?.reason, "device_offline");
  const a = restart(store, attempt, t0 + 5_000);
  const up = t0 + 10 * 60_000;
  accrueClock(store, a, up);
  session.connectivity = "online"; accrueClock(store, a, up + 2_000);
  assert.ok((a.creditedMs ?? 0) >= up - (t0 + 5_000), `credited ${a.creditedMs}, pending ${JSON.stringify(a.pendingCredits)}`);
  // Only the 4 s offline before the server went down waits for staff.
  assert.deepEqual(a.pendingCredits?.map((r) => [r.from, r.to, r.ms]), [[t0 + 1_000, t0 + 5_000, 4_000]]);
});

test("#131 R3 a pause past the cap interrupted by a restart keeps its cap review (not raised twice)", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0, { camera: true, prechecks: false, rescan_after_offline_seconds: 0, max_clock_extension_minutes: 1 });
  settleAssessments(store, t0);
  session.desired = "PAUSED"; settleAssessments(store, t0 + 1_000);
  settleAssessments(store, t0 + 2 * 60_000);
  assert.ok(attempt.hold?.capAt, "cap review raised");
  const capAt = attempt.hold!.capAt;
  const a = restart(store, attempt, t0 + 2 * 60_000 + 1_000);
  session.connectivity = "online";
  settleAssessments(store, t0 + 10 * 60_000);
  assert.equal(a.hold?.reason, "paused_by_staff");
  assert.equal(a.hold?.capAt, capAt, "the resumed pause carries its cap review");
});

test("#131 S1 coverage present all through a staff pause: the grace applies after resume", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0);
  let covered = true;
  installSupervision(store, () => covered, { now: t0 });
  settleAssessments(store, t0 + 1_000);
  session.desired = "PAUSED"; session.observed = "PAUSED";
  for (let t = t0 + 2_000; t < t0 + 20 * 60_000; t += 10_000) settleAssessments(store, t);
  session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
  covered = false; // the console drops right as the candidate resumes
  settleAssessments(store, t0 + 20 * 60_000);
  assert.equal(attempt.hold, undefined, `locked at once as ${attempt.hold?.reason}; grace ${SUPERVISION_GRACE_MS} ms not given`);
  settleAssessments(store, t0 + 20 * 60_000 + SUPERVISION_GRACE_MS);
  assert.equal(attempt.hold?.reason, "supervision_lost", "the grace still runs out");
});

test("#131 S2 coverage present through a device outage: the grace applies after the laptop is back", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0);
  let covered = true;
  installSupervision(store, () => covered, { now: t0 });
  settleAssessments(store, t0 + 1_000);
  session.connectivity = "offline";
  for (let t = t0 + 2_000; t < t0 + 10 * 60_000; t += 10_000) settleAssessments(store, t);
  session.connectivity = "online"; covered = false;
  settleAssessments(store, t0 + 10 * 60_000);
  assert.equal(attempt.hold, undefined, `locked at once as ${attempt.hold?.reason}`);
});

test("#131 D1 denying an outage still in progress: the denied part never comes back; only later time waits", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0);
  accrueClock(store, attempt, t0);
  session.connectivity = "offline"; settleAssessments(store, t0 + 1_000);
  settleAssessments(store, t0 + 1_000 + HOLD_REVIEW_AFTER_MS);
  assert.equal(clockItems(store, session.id).length, 1);
  const deniedAt = t0 + 2_000 + HOLD_REVIEW_AFTER_MS;
  decideClock(store, attempt, "deny_credit", "staff", deniedAt);
  assert.equal(attempt.offline?.deniedUntil, deniedAt);
  for (const i of clockItems(store, session.id)) { i.status = "resolved"; i.resolvedAt = deniedAt + 1_000; }
  const back = t0 + 5 * 60_000;
  session.connectivity = "online"; settleAssessments(store, back);
  // Before #131 the whole outage (299 s, denied part included) was pending again.
  assert.deepEqual(attempt.pendingCredits?.map((r) => [r.from, r.to, r.ms]), [[deniedAt, back, back - deniedAt]]);
  assert.equal(attempt.creditedMs ?? 0, 0);
  // The item raised again is about the time after the decision only.
  assert.equal(clockItems(store, session.id)[0]?.review?.offlineMs, back - deniedAt);
});

test("#131 D2 an interruption denied in progress and then approved credits only the time after the denial", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0);
  accrueClock(store, attempt, t0);
  session.observed = "DEGRADED"; settleAssessments(store, t0 + 1_000);
  decideClock(store, attempt, "deny_credit", "staff", t0 + 31_000);
  decideClock(store, attempt, "approve_credit", "staff", t0 + 41_000);
  session.observed = "IN_EXAM"; settleAssessments(store, t0 + 61_000);
  assert.equal(attempt.creditedMs, 30_000, "credited from the denial on");
  assert.equal(pendingMs(attempt), 0);
});

test("#131 F1 review facts do not double-count offline time once a device_offline hold is pre-empted by a staff pause", () => {
  const t0 = 10_000_000;
  const { store, session, attempt } = running(t0);
  accrueClock(store, attempt, t0);
  session.connectivity = "offline"; settleAssessments(store, t0 + 1_000);
  session.desired = "PAUSED"; settleAssessments(store, t0 + 2 * 60_000 + 1_000);
  assert.equal(clockItems(store, session.id)[0]?.review?.offlineMs, 2 * 60_000, "2 min offline when the pause pre-empted it");
  settleAssessments(store, t0 + 3 * 60_000 + 1_000);
  const item = clockItems(store, session.id)[0];
  assert.ok(item, "item raised");
  assert.ok((item.review?.offlineMs ?? 0) <= 3 * 60_000, `offlineMs ${item.review?.offlineMs} > actual 180000`);
  // A later refresh counts the paused-while-offline stretch once.
  session.connectivity = "online"; settleAssessments(store, t0 + 4 * 60_000 + 1_000);
  assert.equal(pendingMs(attempt), 4 * 60_000, "all 4 offline minutes wait for staff, each once");
  assert.equal(clockItems(store, session.id)[0]?.review?.offlineMs, 4 * 60_000);
});

// ---------------------------------------------------------------- unreached answers in the grace

const PAPER = { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
  questions: [{ type: "written" as const, prompt: "Q-A" }, { type: "written" as const, prompt: "Q-B" }, { type: "written" as const, prompt: "Q-C" }] };

test("#131 G1 in the post-deadline grace only questions already reached take a save", async () => {
  const store = new Store("clock-131");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "G131-" + Math.random().toString(36).slice(2, 8), "Grace", { camera: true, prechecks: false });
  store.assessments.set(exam.id, PAPER);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s0", display_name: "Cand" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-g");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera", "screen", "microphone"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  store.candidateAccess.set(enrollment.id, { codeHash: "used", codeExpires: 0, browserHash: "joined", browserExpires: Date.now() + 3_600_000, deviceId: laptop.device_credential_id });
  const live = new LiveDesk(store);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store, live));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const call = async (method: string, url: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + url, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
  };
  try {
    const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf };
    const device = { authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id };
    const issued = await call("POST", `/exams/${exam.id}/candidate-codes`, staffHeaders, { enrollmentId: enrollment.id });
    assert.equal(issued.status, 201);
    const open = await call("POST", `/desktop/${session.id}/open`, device);
    assert.equal(open.status, 200);
    const joined = await call("POST", "/candidate/join", { "x-exam-desktop": open.body.desktop_proof }, { code: issued.body.code });
    assert.equal(joined.status, 200);
    const headers = { "x-exam-desktop": open.body.desktop_proof, cookie: joined.headers.get("set-cookie")!.split(";")[0], "x-candidate-csrf": joined.body.csrf };
    session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
    startAssessmentForSession(store, session.id, true);
    const attempt = store.examAttempts.get(enrollment.id)!;
    assert.ok(attempt);
    assert.equal((await call("POST", "/candidate/open", headers, { number: 1 })).status, 200);
    // The deadline passed a moment ago: the 5 s grace is open.
    attempt.deadline = Date.now() - 1_000;
    attempt.lastAccruedAt = Date.now();
    const unreached = await call("PATCH", "/candidate/answer", headers, { number: 2, value: "early", version: attempt.version });
    assert.equal(unreached.status, 409, "a question never served cannot be answered in the grace");
    assert.equal(attempt.answers[attempt.order[2]], undefined);
    const reached = await call("PATCH", "/candidate/answer", headers, { number: 1, value: "in flight", version: attempt.version });
    assert.equal(reached.status, 200, "a save in flight to a reached question still counts");
    assert.equal(attempt.answers[attempt.order[1]], "in flight");
  } finally {
    live.close(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
