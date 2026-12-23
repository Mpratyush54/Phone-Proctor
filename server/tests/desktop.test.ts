import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import sharp from "sharp";
import { loadConfig } from "../src/config.js";
import { installDesktop, requireDesktop } from "../src/desktop.js";
import { Store, type StaffContext } from "../src/store.js";
import { createApp } from "../src/app.js";
import { settleAssessments, startAssessmentForSession } from "../src/assessment.js";
import { installSupervision } from "../src/supervision.js";
import { LiveDesk } from "../src/live-desk.js";

test("managed desktop access binds valid laptop credentials and proof to the enrolled certificate", async () => {
  const store = new Store("desktop-test-pepper");
  const org = store.createOrg("Managed desktop QA", "managed-desktop-qa");
  const ctx: StaffContext = { userId: "staff", orgId: org.id, roles: ["exam_admin"], permissions: new Set(["exam.write", "roster.import"]) };
  const exam = store.createExam(ctx, "TEST", "Managed exam", { camera: true });
  const enrollmentId = "enrollment";
  store.enrollments.set(enrollmentId, { id: enrollmentId, orgId: org.id, examId: exam.id, studentExternalId: "one", displayName: "Candidate" });
  store.openExam(ctx, exam.id);
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollmentId).token, "test");
  const device = store.devices.get(laptop.device_credential_id)!;
  const fingerprint = "a".repeat(40);
  device.managedFingerprint = fingerprint;
  const gatewayKey = "gateway-key-".repeat(4);
  const cfg = { ...loadConfig(), production: true, DESKTOP_GATEWAY_KEY: gatewayKey };
  const app = express();
  installDesktop(app, store, cfg);
  app.get("/candidate", (req, res) => { requireDesktop(store, req, cfg); res.send("candidate"); });
  app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.sendStatus(err.status || 500));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const managedHeaders = { "x-desktop-gateway-key": gatewayKey, "x-desktop-client-fingerprint": fingerprint };
  const open = (headers = {}) => fetch(`${base}/api/v1/desktop/${laptop.session_id}/open`, { method: "POST", headers: {
    authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id, ...headers,
  } });
  try {
    assert.equal((await open()).status, 403);
    assert.equal((await open({ ...managedHeaders, "x-desktop-client-fingerprint": "b".repeat(40) })).status, 403);
    const issued = await open(managedHeaders);
    assert.equal(issued.status, 200);
    const proof = (await issued.json()).desktop_proof;
    const access = (headers = {}, token = proof) => fetch(`${base}/candidate`, { headers: { "x-exam-desktop": token, ...headers } });
    assert.equal((await access()).status, 403);
    assert.equal((await access(managedHeaders, proof + "x")).status, 403);
    assert.equal((await access(managedHeaders)).status, 200);
    device.revoked = true;
    assert.equal((await access(managedHeaders)).status, 403);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("production requires live supervision to start or serve questions", async () => {
  const store = new Store("desktop-test-pepper");
  const { userId, orgId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "LIVE", "Supervised assessment", { camera: true, prechecks: false });
  store.assessments.set(exam.id, { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: true,
    questions: [{ type: "written", prompt: "Sample question" }] });
  const enrollment = store.importRoster(ctx, exam.id, [{ student_external_id: "one", display_name: "Candidate" }])[0];
  const candidate = [...store.enrollments.values()].find((row) => row.examId === exam.id)!;
  assert.ok(enrollment);
  store.openExam(ctx, exam.id);
  const laptop = store.redeemEnrollment(store.issueToken(ctx, candidate.id).token, "test");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  const gatewayKey = "gateway-key-".repeat(4);
  const fingerprint = "a".repeat(40);
  store.devices.get(laptop.device_credential_id)!.managedFingerprint = fingerprint;
  const cfg = { ...loadConfig(), production: true, DESKTOP_GATEWAY_KEY: gatewayKey };
  const live = new LiveDesk(store);
  const server = createApp(cfg, store, live).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const managed = { "x-desktop-gateway-key": gatewayKey, "x-desktop-client-fingerprint": fingerprint };
  const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const start = () => fetch(`${base}/sessions/${session.id}/commands`, { method: "POST", headers: staffHeaders,
    body: JSON.stringify({ type: "EXAM_START", idempotency_key: "production-start" }) });
  try {
    const codeResponse = await fetch(`${base}/exams/${exam.id}/candidate-codes`, { method: "POST", headers: staffHeaders, body: JSON.stringify({ enrollmentId: candidate.id }) });
    assert.equal(codeResponse.status, 201);
    const proofResponse = await fetch(`${base}/desktop/${session.id}/open`, { method: "POST", headers: { ...managed,
      authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id } });
    assert.equal(proofResponse.status, 200);
    const candidateHeaders = { ...managed, "x-exam-desktop": (await proofResponse.json()).desktop_proof, "content-type": "application/json" };
    const join = await fetch(`${base}/candidate/join`, { method: "POST", headers: candidateHeaders, body: JSON.stringify({ code: (await codeResponse.json()).code }) });
    assert.equal(join.status, 200);
    const joinedHeaders = { ...candidateHeaders, cookie: join.headers.get("set-cookie")!.split(";")[0], "x-candidate-csrf": (await join.json()).csrf };
    assert.equal((await start()).status, 409);
    assert.equal(session.desired, "READY");
    const path = `${base}/exams/${exam.id}/live-desk`;
    const openDesk = () => fetch(path, { method: "POST", headers: staffHeaders, body: JSON.stringify({ sessionIds: [session.id] }) });
    const closeDesk = async (response: Response) => fetch(path, { method: "DELETE", headers: { ...staffHeaders, "x-live-desk": (await response.json()).lease } });
    const desk = await openDesk();
    assert.equal(desk.status, 201);
    const started = await start();
    assert.equal(started.status, 200);
    assert.equal((await closeDesk(desk)).status, 204);
    store.commandResult(session.id, (await started.json()).id, true, "IN_EXAM");
    startAssessmentForSession(store, session.id, live.hasCoverage(session.id));
    const read = async () => (await fetch(`${base}/candidate/assessment`, { headers: joinedHeaders })).json();
    const beforeViewing = await read();
    assert.equal(beforeViewing.state, "awaiting_supervision");
    assert.equal(beforeViewing.deadline, undefined);
    assert.equal(beforeViewing.question, undefined);
    const newDesk = await openDesk();
    assert.equal(newDesk.status, 201);
    const lease = (await newDesk.clone().json()).lease as string;
    // #111: a preview (JPEG) lease covers a candidate in the exam only once preview frames flow.
    const stillWaiting = await read();
    assert.equal(stillWaiting.state, "awaiting_supervision", "an opened desk is not supervision before frames flow");
    const jpeg = (await sharp({ create: { width: 12, height: 12, channels: 3, background: "blue" } }).jpeg().toBuffer()).toString("base64");
    await live.ingest(session.id, "camera", jpeg, async (work) => work());
    const reported = await fetch(`${path}/media`, { method: "POST", headers: { ...staffHeaders, "x-live-desk": lease },
      body: JSON.stringify({ connected: true, receiving: [session.id] }) });
    assert.equal(reported.status, 204);
    const inExam = await read();
    assert.equal(inExam.question.prompt, "Sample question");
    assert.ok(inExam.deadline);
    assert.equal((await fetch(path, { method: "DELETE", headers: { ...staffHeaders, "x-live-desk": lease } })).status, 204);
    // #117: losing coverage after the start does not lock the candidate out: they keep answering
    // during the supervision grace period while their clock runs.
    const grace = await read();
    assert.equal(grace.state, "active");
    assert.equal(grace.clockStopped, false);
    assert.equal((await fetch(`${base}/candidate/answer`, { method: "PATCH", headers: joinedHeaders,
      body: JSON.stringify({ number: 0, value: "answer", version: 0 }) })).status, 200);
    // Once the grace has run out, answering pauses and the clock stops (and is credited back later).
    installSupervision(store, (id) => live.hasCoverage(id), { graceMs: 0, now: 0 });
    settleAssessments(store);
    const waiting = await read();
    assert.equal(waiting.state, "awaiting_supervision");
    assert.equal(waiting.question, undefined);
    assert.equal(waiting.clockStopped, true);
    assert.equal(store.examAttempts.get(session.enrollmentId)?.hold?.reason, "supervision_lost");
    assert.equal((await fetch(`${base}/candidate/answer`, { method: "PATCH", headers: joinedHeaders,
      body: JSON.stringify({ number: 0, value: "answer 2", version: 1 }) })).status, 409);
  } finally { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
