import assert from "node:assert/strict";
import test from "node:test";
import { decideClock, settleAssessments, startAssessmentForSession, type ExamAttempt } from "../src/assessment.js";
import { HEARTBEAT_TIMEOUT_MS, Store } from "../src/store.js";
import { tickDue } from "../src/worker.js";

function startedAttempt() {
  const store = new Store("pepper");
  const exam = { id: "exam", orgId: "org", code: "HB", title: "Exam", status: "OPEN", version: 1, policyId: "policy" };
  const session = { id: "session", examId: exam.id, orgId: exam.orgId, enrollmentId: "enrollment", desired: "IN_EXAM",
    observed: "IN_EXAM", controlGen: 1, connGen: 1, connectivity: "online", attention: "normal" };
  store.exams.set(exam.id, exam);
  store.policies.set("policy", { id: "policy", examId: exam.id, version: 1, body: { camera: true }, immutable: true });
  store.sessions.set(session.id, session);
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: "device" });
  store.devices.set("device", { id: "device", enrollmentId: session.enrollmentId, kind: "laptop", familyId: "family" });
  store.candidateAccess.set(session.enrollmentId, { codeHash: "used", codeExpires: 0, browserHash: "joined", browserExpires: Date.now() + 3_600_000, deviceId: "device" });
  store.assessments.set(exam.id, { durationMinutes: 60, instructions: "", restrictClipboard: false, version: 1, questions: [{ type: "written", prompt: "Explain." }] });
  startAssessmentForSession(store, session.id, true);
  const attempt = store.examAttempts.get(session.enrollmentId)!;
  settleAssessments(store, attempt.startedAt);
  return { store, session: store.sessions.get(session.id)!, attempt };
}

const events = (store: Store, type?: string) => (store.sessions.get("session")!.timeline || [])
  .filter((e) => !type || e.event_type === type);

test("heartbeat timeout records DISCONNECTED once, stops the clock, and recovery records RECONNECTED once", () => {
  const { store, session, attempt } = startedAttempt();
  const t0 = attempt.startedAt;
  store.presence.set(session.id, { online: true, ts: t0 });
  assert.equal(tickDue(store, t0 + HEARTBEAT_TIMEOUT_MS), false, "not yet timed out");
  const timeout = t0 + HEARTBEAT_TIMEOUT_MS + 1;
  assert.equal(tickDue(store, timeout), true);
  store.expirePresence(timeout);
  assert.equal(session.connectivity, "offline");
  const disconnected = events(store, "DISCONNECTED");
  assert.equal(disconnected.length, 1);
  assert.equal(disconnected[0].details?.reason, "heartbeat_timeout");
  assert.equal(disconnected[0].at, timeout);
  assert.deepEqual(attempt.hold, { since: timeout, reason: "device_offline" }, "clock stopped in the same mutation");

  // No duplicates from a second sweep or from the socket closing afterwards.
  store.expirePresence(timeout + 5_000);
  store.noteConnection(session.id, false, "laptop connection closed", timeout + 6_000);
  assert.equal(events(store, "DISCONNECTED").length, 1);
  assert.equal(tickDue(store, timeout + 7_000), false, "nothing is due while the laptop stays offline");

  // The next heartbeat brings it back (gateway path).
  const back = timeout + 120_000;
  session.connectivity = "online";
  store.presence.set(session.id, { online: true, ts: back });
  store.noteConnection(session.id, true, "heartbeat_resumed", back);
  store.noteConnection(session.id, true, "heartbeat_resumed", back + 1_000);
  assert.equal(events(store, "RECONNECTED").length, 1);
  assert.equal(attempt.hold, undefined);
  // One candidate offline is not a server-confirmed outage (#118): the time waits for staff approval.
  assert.equal(attempt.creditedMs ?? 0, 0, "not credited on its own");
  assert.equal(attempt.pendingCredits?.[0]?.ms, 120_000, "exactly the time offline waits for approval");
  const adjusted = events(store, "EXAM_CLOCK_ADJUSTED");
  assert.equal(adjusted.length, 1);
  assert.equal(adjusted[0].details?.reason, "device_offline");
  assert.equal(adjusted[0].details?.pending_approval_ms, 120_000);
  decideClock(store, attempt, "approve_credit", "staff-user", back + 2_000);
  assert.equal(attempt.creditedMs, 120_000, "credited exactly the time offline once approved");
});

test("a socket close is credited the same way, even when the deadline is far away", () => {
  const { store, session, attempt } = startedAttempt();
  const t0 = attempt.startedAt;
  const original = attempt.deadline;
  session.connectivity = "offline";
  store.noteConnection(session.id, false, "laptop connection closed", t0 + 10_000);
  assert.equal(events(store, "DISCONNECTED").length, 1);
  session.connectivity = "online";
  session.connGen += 1;
  store.noteConnection(session.id, true, undefined, t0 + 130_000);
  assert.equal(attempt.deadline, original, "a lone outage is not credited on its own (#118)");
  decideClock(store, attempt, "approve_credit", "staff-user", t0 + 131_000);
  assert.equal(attempt.deadline, original + 120_000, "two minutes credited on approval, without waiting for the deadline");
  // Heartbeat timeout after a recorded socket close does not duplicate.
  session.connectivity = "offline";
  store.noteConnection(session.id, false, "laptop connection closed", t0 + 200_000);
  store.presence.set(session.id, { online: false, ts: t0 + 200_000 });
  store.expirePresence(t0 + 400_000);
  assert.equal(events(store, "DISCONNECTED").length, 2);
});

test("the worker is due when a pause has not yet stopped the clock", () => {
  const { store, session, attempt } = startedAttempt();
  const now = attempt.startedAt + 5_000;
  assert.equal(tickDue(store, now), false);
  session.desired = "PAUSED";
  assert.equal(tickDue(store, now), true);
  settleAssessments(store, now);
  assert.equal(attempt.hold?.reason, "paused_by_staff");
  assert.equal(tickDue(store, now + 1_000), false);
});

test("after a restart the outage is measured from the last durable heartbeat, not the last clock check", () => {
  const { store, attempt } = startedAttempt();
  const copy: ExamAttempt = structuredClone(attempt);
  copy.lastAccruedAt = attempt.startedAt;
  store.examAttempts.set(copy.enrollmentId, copy);
  // The server stayed healthy (heartbeat) for ten minutes after the last clock check, then was down for one minute.
  store.serverAliveAt = attempt.startedAt + 600_000;
  const before = copy.deadline;
  settleAssessments(store, store.serverAliveAt + 60_000);
  settleAssessments(store, store.serverAliveAt + 61_000);
  assert.equal(copy.deadline, before + 60_000);
  assert.equal(copy.adjustments?.[0].reason, "server_unavailable");
  assert.equal(copy.adjustments?.[0].from, store.serverAliveAt);
});
