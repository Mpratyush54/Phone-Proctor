import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";

test("replacement candidate codes revoke earlier browser admission before redemption and preserve saved work", async () => {
  const store = new Store("candidate-access-test");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "ACCESS", "Candidate admission", { camera: true });
  store.assessments.set(exam.id, { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: true,
    questions: [{ type: "written", prompt: "Explain your answer." }] });
  store.importRoster(ctx, exam.id, [{ student_external_id: "candidate", display_name: "Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "test-device");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  const live = new LiveDesk(store);
  const server = createApp(loadConfig({ NODE_ENV: "test" }), store, live).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const issue = async () => {
    const response = await fetch(`${base}/exams/${exam.id}/candidate-codes`, { method: "POST", headers: staffHeaders, body: JSON.stringify({ enrollmentId: enrollment.id }) });
    assert.equal(response.status, 201);
    return (await response.json()).code;
  };
  try {
    const desktop = await fetch(`${base}/desktop/${session.id}/open`, { method: "POST", headers: {
      authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id,
    } });
    assert.equal(desktop.status, 200);
    const desktopHeaders = { "x-exam-desktop": (await desktop.json()).desktop_proof, "content-type": "application/json" };
    const join = async (code: string) => fetch(`${base}/candidate/join`, { method: "POST", headers: desktopHeaders, body: JSON.stringify({ code }) });
    const firstCode = await issue();
    const firstJoin = await join(firstCode);
    assert.equal(firstJoin.status, 200);
    const oldCookie = firstJoin.headers.get("set-cookie")!.split(";")[0];
    const oldCsrf = (await firstJoin.json()).csrf;
    const read = (cookie: string) => fetch(`${base}/candidate/assessment`, { headers: { ...desktopHeaders, cookie } });
    assert.equal((await read(oldCookie)).status, 200);
    assert.equal(store.assessmentReady(session.id), true);
    store.examAttempts.set(enrollment.id, { enrollmentId: enrollment.id, sessionId: session.id, startedAt: Date.now(), deadline: Date.now() + 60_000,
      version: 1, answers: { "0": "Previously saved work" }, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {} });
    const replacement = await issue();
    assert.equal(store.assessmentReady(session.id), false, "old browser admission must no longer qualify as ready");
    assert.equal((await read(oldCookie)).status, 401);
    assert.equal(store.candidateAccess.get(enrollment.id)?.browserHash, undefined);
    assert.equal(store.candidateAccess.get(enrollment.id)?.deviceId, undefined);
    assert.equal((await join(firstCode)).status, 401);
    const secondJoin = await join(replacement);
    assert.equal(secondJoin.status, 200);
    const freshCookie = secondJoin.headers.get("set-cookie")!.split(";")[0];
    const freshCsrf = (await secondJoin.json()).csrf;
    assert.notEqual(freshCookie, oldCookie);
    assert.notEqual(freshCsrf, oldCsrf);
    assert.equal((await read(freshCookie)).status, 200);
    assert.equal((await read(oldCookie)).status, 401);
    assert.equal(store.assessmentReady(session.id), true);
    assert.equal(store.examAttempts.get(enrollment.id)?.answers[0], "Previously saved work");
  } finally {
    live.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
