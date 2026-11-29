import assert from "node:assert/strict";
import type { Store } from "../../src/store.js";
import { startAssessmentForSession } from "../../src/assessment.js";

/**
 * Seed an open exam with one candidate whose laptop is online and whose browser
 * has joined, then start the attempt. Returns helpers bound to `base` (…/api/v1).
 */
export async function startedCandidate(store: Store, base: string, paper?: Parameters<Store["assessments"]["set"]>[1]) {
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "INT" + store.exams.size, "Integrity exam", { camera: true });
  store.assessments.set(exam.id, paper ?? { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
    questions: [{ type: "written", prompt: "Explain." }, { type: "written", prompt: "Describe." }] });
  store.importRoster(ctx, exam.id, [{ student_external_id: "cand" + store.enrollments.size, display_name: "Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].at(-1)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "test-device");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const issued = await fetch(`${base}/exams/${exam.id}/candidate-codes`, { method: "POST", headers: staffHeaders, body: JSON.stringify({ enrollmentId: enrollment.id }) });
  assert.equal(issued.status, 201);
  const desktop = await fetch(`${base}/desktop/${session.id}/open`, { method: "POST", headers: {
    authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id } });
  assert.equal(desktop.status, 200);
  const proof = (await desktop.json()).desktop_proof as string;
  const join = await fetch(`${base}/candidate/join`, { method: "POST", headers: { "x-exam-desktop": proof, "content-type": "application/json" },
    body: JSON.stringify({ code: (await issued.json()).code }) });
  assert.equal(join.status, 200);
  const cookie = join.headers.get("set-cookie")!.split(";")[0];
  const csrf = (await join.json()).csrf as string;
  session.desired = "IN_EXAM";
  session.observed = "IN_EXAM";
  startAssessmentForSession(store, session.id, true);
  const attempt = store.examAttempts.get(enrollment.id)!;
  assert.ok(attempt, "attempt started");
  const candidateHeaders = { "x-exam-desktop": proof, cookie, "x-candidate-csrf": csrf, "content-type": "application/json" };
  const candidate = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${base}/candidate/${path}`, { method, headers: candidateHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
  const answer = async (number: number, value: string) => {
    const result = await candidate("answer", "PATCH", { number, version: store.examAttempts.get(enrollment.id)!.version, value });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result;
  };
  return { orgId, userId, staff, staffHeaders, ctx, exam, enrollment, session, laptop, attempt, proof, candidate, answer, cookie, candidateHeaders };
}
