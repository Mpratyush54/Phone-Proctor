import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { Store } from "../src/store.js";
import { applyWebhook, type WebhookEvent } from "../src/media.js";
import { findingSchema } from "../src/triage.js";
import { grantConsent } from "./helpers/consent.js";
import { baselineKinds, openBaseline, putBaseline, putSchema, readBaselines, exportBaselines } from "../src/worker-baselines.js";

/**
 * #115: the phone publishes two camera tracks, `phone-back` (desk view: screen code and
 * placement) and `phone-front` (room view, often muted between short glances). Since the
 * 2026-12-11 role swap the app names them by role, `phone-main` (front camera) and `phone-room`
 * (back camera); the old names keep their roles for older apps. They are two
 * views end to end: the back camera alone decides whether the phone's camera stream is lost,
 * and each camera keeps its own placement reference.
 */

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "DUAL-" + randomUUID().slice(0, 6), "Dual camera", { camera: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "d1", display_name: "Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  grantConsent(store, laptop.session_id, phone.device_credential_id); // #129: placement references need the phone video notice
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  session.desired = session.observed = "IN_EXAM";
  return { store, ctx, exam, session, phone };
}

function events(f: ReturnType<typeof fixture>) {
  const room = { name: `exam-${f.exam.id}` };
  const identity = `${f.session.id}:${f.phone.device_credential_id}:phone`;
  const t0 = Math.floor(Date.now() / 1000) - 600;
  let n = 0;
  return (event: string, offset: number, track?: WebhookEvent["track"]): WebhookEvent =>
    ({ event, id: `E${++n}`, createdAt: t0 + offset, room, participant: { identity, sid: "PA_1" }, ...(track ? { track } : {}) });
}

const timeline = (f: ReturnType<typeof fixture>, type: string) =>
  (f.store.sessions.get(f.session.id)!.timeline || []).filter((e) => e.event_type === type).map((e) => e.details?.stream);

test("a lost back camera is a lost phone stream even while the front camera is still published", () => {
  const f = fixture();
  const ev = events(f);
  applyWebhook(f.store, ev("track_published", 0, { sid: "TR_back", source: "CAMERA", name: "phone-back" }));
  applyWebhook(f.store, ev("track_published", 1, { sid: "TR_front", source: "CAMERA", name: "phone-front" }));
  const media = () => f.store.sessions.get(f.session.id)!.media!;
  assert.equal(media().streams["phone:camera"].live, true);
  assert.equal(media().streams["phone:front"]?.live, true, "the room view is its own stream");
  applyWebhook(f.store, ev("track_unpublished", 10, { sid: "TR_back", source: "CAMERA", name: "phone-back" }));
  assert.deepEqual(timeline(f, "STREAM_LOST"), ["phone:camera"], "the desk view is gone: that is what invigilators must hear about");
  assert.equal(media().streams["phone:camera"].live, false);
  assert.equal(f.session.streamSignal?.stream, "phone:camera");
  applyWebhook(f.store, ev("track_published", 20, { sid: "TR_back2", source: "CAMERA", name: "phone-back" }));
  assert.deepEqual(timeline(f, "STREAM_RESTORED"), ["phone:camera"]);
});

test("a front camera that is absent, unpublished or comes and goes never counts as a lost phone stream", () => {
  const f = fixture();
  const ev = events(f);
  applyWebhook(f.store, ev("track_published", 0, { sid: "TR_back", source: "CAMERA", name: "phone-back" }));
  applyWebhook(f.store, ev("track_published", 1, { sid: "TR_front", source: "CAMERA", name: "phone-front" }));
  applyWebhook(f.store, ev("track_unpublished", 5, { sid: "TR_front", source: "CAMERA", name: "phone-front" }));
  applyWebhook(f.store, ev("track_published", 9, { sid: "TR_front2", source: "CAMERA", name: "phone-front" }));
  assert.deepEqual(timeline(f, "STREAM_LOST"), []);
  assert.deepEqual(timeline(f, "STREAM_RESTORED"), []);
  assert.equal(f.session.streamSignal, undefined, "no stream alert reaches the wall");
  const media = f.store.sessions.get(f.session.id)!.media!;
  assert.equal(media.streams["phone:camera"].live, true);
  assert.equal(media.streams["phone:front"].live, true);
  // The phone leaving takes both views down, but only the desk view is reported.
  applyWebhook(f.store, ev("participant_left", 30));
  assert.deepEqual(timeline(f, "STREAM_LOST"), ["phone:camera"]);
});

test("SID-less events keep the two cameras apart, and a phone with only a front camera has no desk view", () => {
  const f = fixture();
  const ev = events(f);
  applyWebhook(f.store, ev("track_published", 0, { source: "CAMERA", name: "phone-front" }));
  const media = () => f.store.sessions.get(f.session.id)!.media!;
  assert.equal(media().streams["phone:camera"]?.live ?? false, false, "the room view does not stand in for the desk view");
  applyWebhook(f.store, ev("track_published", 2, { source: "CAMERA" }));
  assert.equal(media().streams["phone:camera"].live, true, "an unnamed (older app) camera track is the desk view");
  applyWebhook(f.store, ev("track_unpublished", 4, { source: "CAMERA", name: "phone-front" }));
  assert.equal(media().streams["phone:camera"].live, true, "removing the front track leaves the back one alone");
  assert.deepEqual(timeline(f, "STREAM_LOST"), []);
});

test("role-named tracks (2026-12-11): phone-main (front camera) is the desk view, phone-room (back camera) the room view", () => {
  const f = fixture();
  const ev = events(f);
  applyWebhook(f.store, ev("track_published", 0, { sid: "TR_main", source: "CAMERA", name: "phone-main" }));
  applyWebhook(f.store, ev("track_published", 1, { sid: "TR_room", source: "CAMERA", name: "phone-room" }));
  const media = () => f.store.sessions.get(f.session.id)!.media!;
  assert.equal(media().streams["phone:camera"].live, true, "the front camera's main view is the desk view");
  assert.equal(media().streams["phone:front"]?.live, true, "the back camera's room view keeps the room-view stream key");
  applyWebhook(f.store, ev("track_unpublished", 5, { sid: "TR_room", source: "CAMERA", name: "phone-room" }));
  assert.deepEqual(timeline(f, "STREAM_LOST"), [], "the room view is auxiliary: never reported lost");
  applyWebhook(f.store, ev("track_unpublished", 10, { sid: "TR_main", source: "CAMERA", name: "phone-main" }));
  assert.deepEqual(timeline(f, "STREAM_LOST"), ["phone:camera"]);
  // SID-less events keep them apart too.
  applyWebhook(f.store, ev("track_published", 20, { source: "CAMERA", name: "phone-room" }));
  assert.equal(media().streams["phone:camera"].live, false, "the room view does not stand in for the desk view");
});

// ---------------------------------------------------------------- placement references per camera

const png = async (shade = 90) => (await sharp({ create: { width: 160, height: 90, channels: 3, background: { r: shade, g: shade, b: shade } } })
  .grayscale().png().toBuffer()).toString("base64");

test("placement references are kept per camera; back is the default; the front one cannot be swapped into the back slot", async () => {
  const f = fixture();
  const ref = async (camera: "back" | "front" | undefined, shade: number, acceptedAt = 0) => putBaseline(f.store, f.exam.id, putSchema.parse({
    session_id: f.session.id, kind: "placement_reference", data: { png_base64: await png(shade), frame_width: 640, ignore_box: null },
    accepted_at: acceptedAt, detector_version: "v", ...(camera ? { camera } : {}) }));
  await ref(undefined, 90);
  await ref("front", 150);
  assert.deepEqual(baselineKinds(f.store, f.session.id), ["placement_reference", "placement_reference:front"]);
  await assert.rejects(ref("back", 91), /already stored/, "one reference per acceptance and camera");
  await assert.rejects(ref("front", 151), /already stored/);
  const read = readBaselines(f.store, f.session.id);
  assert.deepEqual(read.unreadable, []);
  assert.deepEqual(read.baselines.map((b) => [b.kind, b.camera, b.accepted_at]), [["placement_reference", "back", 0], ["placement_reference", "front", 0]]);
  const [back, front] = read.baselines.map((b) => (b.data as { png_base64: string }).png_base64);
  assert.equal(back, await png(90));
  assert.equal(front, await png(150));
  // A sealed front reference moved into the back slot does not open: the AAD names the camera.
  const rows = f.store.workerBaselines.get(f.session.id)!;
  assert.equal(openBaseline(f.store, f.session.id, { ...rows["placement_reference:front"]!, camera: undefined }), undefined);
  // A new acceptance: each camera stores its own reference for it.
  f.session.placementAcceptedAt = 5;
  await ref("front", 160, 5);
  assert.deepEqual(readBaselines(f.store, f.session.id).baselines.map((b) => [b.camera, b.accepted_at]), [["back", 0], ["front", 5]]);
  assert.deepEqual(exportBaselines(f.store, [f.session.id]).map((row) => [row.kind, row.camera]), [["placement_reference", "back"], ["placement_reference", "front"]]);
  assert.equal(putSchema.safeParse({ session_id: f.session.id, kind: "placement_reference", data: { png_base64: await png(), frame_width: 640, ignore_box: null },
    accepted_at: 5, detector_version: "v", camera: "side" }).success, false);
  assert.equal(putSchema.safeParse({ session_id: f.session.id, kind: "head_pose", data: { yaw: 1, pitch: 1, yaw_std: 1, pitch_std: 1, samples: 3 },
    detector_version: "v", camera: "front" }).success, false, "only placement references name a camera");
});

test("worker findings may point at the phone's room view", () => {
  const now = Date.now();
  const base = { finding_id: "f-0000000001", episode_id: "ep-000000001", session_id: randomUUID(), type: "SECOND_PERSON", phase: "start",
    confidence: 0.8, started_at: now - 3000, detector: { name: "room_faces", version: "1.0.0" } };
  assert.equal(findingSchema.safeParse({ ...base, evidence: [{ track_sid: "TR_front", stream: "phone:front", from: now - 3000, to: now }] }).success, true);
  assert.equal(findingSchema.safeParse({ ...base, evidence: [{ track_sid: "TR_front", stream: "phone:side", from: now - 3000, to: now }] }).success, false);
});
