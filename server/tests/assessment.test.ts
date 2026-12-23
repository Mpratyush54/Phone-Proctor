import assert from "node:assert/strict";
import test from "node:test";
import { ANSWER_GRACE_MS, startAssessmentForSession, settleAssessments } from "../src/assessment.js";
import { Store } from "../src/store.js";

test("an acknowledged assessment expires once without a student page and retains its end command", () => {
  const store = new Store("pepper");
  const exam = { id: "exam", orgId: "org", code: "QA", title: "Assessment", status: "OPEN", version: 1, policyId: "policy" };
  const session = { id: "session", examId: exam.id, orgId: exam.orgId, enrollmentId: "enrollment", desired: "IN_EXAM",
    observed: "READY", controlGen: 1, connGen: 1, connectivity: "online", attention: "normal" };
  store.exams.set(exam.id, exam);
  store.policies.set("policy", { id: "policy", examId: exam.id, version: 1, body: { camera: true }, immutable: true });
  store.sessions.set(session.id, session);
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: "device" });
  store.assessments.set(exam.id, { durationMinutes: 1, instructions: "", restrictClipboard: false, version: 1,
    questions: [{ type: "written", prompt: "Show your work." }] });
  startAssessmentForSession(store, session.id, true);
  assert.equal(store.examAttempts.size, 0);
  session.observed = "IN_EXAM";
  startAssessmentForSession(store, session.id, true);
  assert.equal(store.examAttempts.size, 0, "the timer must wait for a joined candidate");
  assert.equal(store.readiness(exam.id), "Degraded");
  const device = { id: "device", enrollmentId: session.enrollmentId, kind: "laptop" as const, familyId: "family", revoked: false };
  store.devices.set(device.id, device);
  store.candidateAccess.set(session.enrollmentId, { codeHash: "used", codeExpires: 0, browserHash: "joined", browserExpires: Date.now() + 1000, deviceId: "wrong-device" });
  assert.equal(store.assessmentReady(session.id), false);
  store.candidateAccess.get(session.enrollmentId)!.deviceId = device.id;
  assert.equal(store.assessmentReady(session.id), true);
  device.revoked = true;
  assert.equal(store.assessmentReady(session.id), false);
  device.revoked = false;
  exam.status = "DRAFT";
  assert.equal(store.assessmentReady(session.id), false);
  exam.status = "OPEN";
  startAssessmentForSession(store, session.id, true);
  const attempt = store.examAttempts.get(session.enrollmentId)!;
  assert.equal(attempt.deadline - attempt.startedAt, 60_000);
  startAssessmentForSession(store, session.id, true);
  assert.equal(store.examAttempts.get(session.enrollmentId), attempt);
  attempt.answers[0] = "Saved work";
  settleAssessments(store, attempt.deadline - 1);
  assert.equal(attempt.receipt, undefined);
  // Saves already in flight at the deadline are accepted for a short server-time grace.
  settleAssessments(store, attempt.deadline);
  assert.equal(attempt.receipt, undefined);
  settleAssessments(store, attempt.deadline + ANSWER_GRACE_MS);
  const receipt = store.examAttempts.get(session.enrollmentId)?.receipt;
  assert.equal(receipt?.reason, "time_limit");
  assert.equal(session.desired, "ENDED");
  settleAssessments(store, attempt.deadline + ANSWER_GRACE_MS + 1000);
  assert.equal(store.examAttempts.get(session.enrollmentId)?.receipt, receipt);
  assert.equal(attempt.answers[0], "Saved work");
  store.expireStaleCommands(attempt.deadline + 200_000);
  assert.deepEqual(store.pendingCommands(session.id).map((command) => command.type), ["EXAM_END"]);
});

test("a start the server refuses names the one condition staff must fix", () => {
  const store = new Store("pepper");
  const exam = { id: "exam", orgId: "org", code: "QA", title: "Assessment", status: "OPEN", version: 1, policyId: "policy" };
  const session = { id: "session", examId: exam.id, orgId: exam.orgId, enrollmentId: "enrollment", desired: "READY",
    observed: "READY", controlGen: 1, connGen: 1, connectivity: "offline", attention: "normal" };
  store.exams.set(exam.id, exam);
  store.policies.set("policy", { id: "policy", examId: exam.id, version: 1, body: { camera: true }, immutable: true });
  store.sessions.set(session.id, session);
  store.assessments.set(exam.id, { durationMinutes: 1, instructions: "", restrictClipboard: false, version: 1,
    questions: [{ type: "written", prompt: "Show your work." }] });
  assert.match(store.assessmentBlocker(session.id) ?? "", /laptop app is not connected/);
  session.connectivity = "online";
  assert.match(store.assessmentBlocker(session.id) ?? "", /installed exam app/);
  store.agentCapabilities.set(session.id, { allowed: [], observationMode: "desktop-v1", deviceId: "device" });
  assert.match(store.assessmentBlocker(session.id) ?? "", /laptop camera/);
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: "device" });
  assert.match(store.assessmentBlocker(session.id) ?? "", /finished signing in/);
  const device = { id: "device", enrollmentId: session.enrollmentId, kind: "laptop" as const, familyId: "family", revoked: false };
  store.devices.set(device.id, device);
  store.candidateAccess.set(session.enrollmentId, { codeHash: "used", codeExpires: 0, browserHash: "joined", browserExpires: Date.now() - 1, deviceId: device.id });
  assert.match(store.assessmentBlocker(session.id) ?? "", /sign-in has expired/);
  store.candidateAccess.get(session.enrollmentId)!.browserExpires = Date.now() + 60_000;
  assert.equal(store.assessmentBlocker(session.id), undefined);
  assert.equal(store.assessmentReady(session.id), true);
  device.revoked = true;
  assert.match(store.assessmentBlocker(session.id) ?? "", /no longer registered/);
});
