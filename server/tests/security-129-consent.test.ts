// #129 (finding 4): worker stills and baselines follow the candidate's camera consent.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { ingestFinding, mintWorkerCredential } from "../src/triage.js";
import { completeCheck, MIN_WINDOW_MS, startCheck } from "../src/prechecks.js";
import { putBaseline, sweepBaselines, baselinesDue, type BaselinePut } from "../src/worker-baselines.js";
import { streamConsented } from "../src/consent-gate.js";
import { grantConsent } from "./helpers/consent.js";

const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "test-livekit-secret-that-is-long-enough-000" } as const;

function fixture(consent = true) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "C129-" + randomUUID().slice(0, 6), "Consent", { camera: true, phone_evidence: true, prechecks: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "c1", display_name: "Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  if (consent) {
    grantConsent(store, laptop.session_id, laptop.device_credential_id);
    grantConsent(store, laptop.session_id, phone.device_credential_id);
  }
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  return { store, exam, session, laptop: laptop.device_credential_id, phone: phone.device_credential_id };
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig(ENV), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const jpeg = async () => sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 10, g: 200, b: 30 } } }).jpeg().toBuffer();

test("worker stills: refused without the camera's consent, after a withdrawal, and for frames captured after it (phone:front is phone video)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-129-stills-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = dir;
  const f = fixture(false);
  f.session.desired = f.session.observed = "IN_EXAM";
  const { base, close } = await serve(f.store);
  try {
    const now = Date.now();
    const episode = "ep-" + randomUUID();
    ingestFinding(f.store, f.exam.id, { finding_id: "f-" + randomUUID(), episode_id: episode, session_id: f.session.id, type: "MULTIPLE_FACES", phase: "start",
      confidence: 0.9, started_at: now - 1000, evidence: [], detector: { name: "face_count", version: "1" } }, now);
    const blob = await jpeg();
    const headers = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}`, "content-type": "application/json" };
    const post = (stream: string, capturedAt = Date.now()) => fetch(`${base}/exams/${f.exam.id}/worker/stills`, { method: "POST", headers,
      body: JSON.stringify({ session_id: f.session.id, episode_id: episode, stream, track_sid: "TR_cam", captured_at: capturedAt, content_type: "image/jpeg",
        data_base64: blob.toString("base64"), sha256: createHash("sha256").update(blob).digest("hex") }) });
    const code = async (response: Response) => [response.status, (await response.json()).code];

    assert.deepEqual(await code(await post("laptop:camera")), [403, "CONSENT_REQUIRED"], "no camera notice answered yet");
    assert.deepEqual(await code(await post("phone:front")), [403, "CONSENT_REQUIRED"], "the room view needs the phone video notice");
    grantConsent(f.store, f.session.id, f.laptop);
    grantConsent(f.store, f.session.id, f.phone);
    assert.equal(streamConsented(f.store, f.session.id, "phone:front"), true, "phone:front maps to live_video");
    const beforeWithdrawal = Date.now() - 1;
    await delay(5);
    // Withdrawn: a late or outboxed still is refused, whenever it was taken.
    grantConsent(f.store, f.session.id, f.laptop, false, ["camera"]);
    grantConsent(f.store, f.session.id, f.phone, false, ["live_video"]);
    assert.deepEqual(await code(await post("laptop:camera", beforeWithdrawal)), [403, "CONSENT_REQUIRED"]);
    assert.deepEqual(await code(await post("phone:front", beforeWithdrawal)), [403, "CONSENT_REQUIRED"]);
    await delay(5);
    const duringWithdrawal = Date.now();
    await delay(5);
    // Agreed again: a frame captured while it was withdrawn is still refused; one from before or after is stored.
    grantConsent(f.store, f.session.id, f.laptop, true, ["camera"]);
    assert.deepEqual(await code(await post("laptop:camera", duringWithdrawal)), [403, "CONSENT_REQUIRED"], "captured after the withdrawal");
    assert.equal((await post("laptop:camera", beforeWithdrawal)).status, 201, "captured with consent, sent after it was given again");
    assert.equal(f.store.media.size, 1);
  } finally {
    await close();
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker baselines: PUT needs the source camera's consent; a withdrawal drops the affected baselines and refuses new ones", async () => {
  const f = fixture();
  const { store, exam, session } = f;
  const at = Date.now();
  for (const step of ["id_face", "gaze_calibration"] as const) {
    startCheck(store, session, step, "laptop", at - (MIN_WINDOW_MS[step] ?? 0));
    completeCheck(store, session, step, "laptop", {}, undefined, at);
  }
  const values = Array.from({ length: 128 }, (_, i) => Math.sin(i + 1));
  const norm = Math.hypot(...values);
  const bytes = Buffer.alloc(512);
  values.forEach((v, i) => bytes.writeFloatLE(v / norm, i * 4));
  const png = (await sharp({ create: { width: 160, height: 90, channels: 3, background: { r: 90, g: 90, b: 90 } } }).grayscale().png().toBuffer()).toString("base64");
  const bodies: BaselinePut[] = [
    { session_id: session.id, kind: "identity_template", data: bytes.toString("base64"), detector_version: "id@1" },
    { session_id: session.id, kind: "head_pose", data: { yaw: 1, pitch: 2, yaw_std: 3, pitch_std: 3, samples: 9 }, detector_version: "pose@1" },
    { session_id: session.id, kind: "placement_reference", data: { png_base64: png, frame_width: 640, ignore_box: null }, accepted_at: 0, detector_version: "p@1" },
    { session_id: session.id, kind: "placement_reference", camera: "front", data: { png_base64: png, frame_width: 640, ignore_box: null }, accepted_at: 0, detector_version: "p@1" },
  ];
  for (const body of bodies) putBaseline(store, exam.id, body);
  const slots = () => Object.keys(store.workerBaselines.get(session.id) ?? {}).sort();
  assert.deepEqual(slots(), ["head_pose", "identity_template", "placement_reference", "placement_reference:front"]);

  // The laptop camera notice withdrawn: the face template and head pose go at once, placement references stay.
  grantConsent(store, session.id, f.laptop, false, ["camera"]);
  assert.deepEqual(slots(), ["placement_reference", "placement_reference:front"]);
  assert.ok(store.audit.some((row) => row.action === "worker.baselines_deleted" && (row.payload as { reason: string }).reason === "consent_withdrawn"));
  assert.throws(() => putBaseline(store, exam.id, bodies[0]), (e: { code?: string }) => e.code === "CONSENT_REQUIRED");
  assert.throws(() => putBaseline(store, exam.id, bodies[1]), (e: { code?: string }) => e.code === "CONSENT_REQUIRED");

  // Phone video withdrawn: both placement references go; neither can be stored again.
  grantConsent(store, session.id, f.phone, false, ["live_video"]);
  assert.deepEqual(slots(), []);
  assert.equal(store.workerBaselines.has(session.id), false);
  for (const body of bodies.slice(2)) assert.throws(() => putBaseline(store, exam.id, body), (e: { code?: string }) => e.code === "CONSENT_REQUIRED");

  // Over HTTP too, for a candidate who never answered the notices.
  const g = fixture(false);
  const { base, close } = await serve(g.store);
  try {
    const response = await fetch(`${base}/exams/${g.exam.id}/worker/baselines`, { method: "PUT",
      headers: { authorization: `Bearer ${mintWorkerCredential(g.store, g.exam).credential}`, "content-type": "application/json" },
      body: JSON.stringify({ ...bodies[2], session_id: g.session.id }) });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "CONSENT_REQUIRED");
  } finally { await close(); }
});

test("worker baselines: the server tick drops baselines whose camera consent is no longer a yes", () => {
  const f = fixture();
  const at = Date.now();
  startCheck(f.store, f.session, "id_face", "laptop", at - (MIN_WINDOW_MS.id_face ?? 0));
  completeCheck(f.store, f.session, "id_face", "laptop", {}, undefined, at);
  const values = Array.from({ length: 128 }, (_, i) => Math.cos(i));
  const norm = Math.hypot(...values);
  const bytes = Buffer.alloc(512);
  values.forEach((v, i) => bytes.writeFloatLE(v / norm, i * 4));
  putBaseline(f.store, f.exam.id, { session_id: f.session.id, kind: "identity_template", data: bytes.toString("base64"), detector_version: "id@1" });
  assert.equal(baselinesDue(f.store), false);
  // A withdrawal that reached the store without going through the consent route (restored from a checkpoint, say).
  for (const row of f.store.consents.values()) {
    const record = row as { sessionId: string; capabilities: string[]; granted: boolean };
    if (record.sessionId === f.session.id && record.capabilities.includes("camera")) record.granted = false;
  }
  assert.equal(baselinesDue(f.store), true);
  assert.equal(sweepBaselines(f.store), 1);
  assert.equal(f.store.workerBaselines.has(f.session.id), false);
});
