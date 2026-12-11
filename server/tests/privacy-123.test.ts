import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { findNotice, NOTICE_FILES, noticeFiles, noticeHash, notices, publishedNotices, recordConsent } from "../src/consent.js";
import { consentGranted } from "../src/consent-gate.js";
import { planClips, type ClipSettings } from "../src/clips.js";
import { completeCheck, startCheck } from "../src/prechecks.js";
import { buildCandidateExport, eraseCandidate } from "../src/privacy.js";
import { purgeSessions, runRetention } from "../src/retention.js";
import { ApiError, Store } from "../src/store.js";
import { readZip } from "../src/zip.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * Regression tests for the round-2 privacy judge (#123): consent is enforced by the server, the
 * notices say what is collected (v3), the guardian rule covers every capture path, and erasure,
 * retention and the export cover every class of data. J1-J3 are the judge's own tests, inverted.
 */

const DAY = 86_400_000;
const SECRET = "test-livekit-secret-that-is-long-enough-000";
const MEDIA_ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET } as const;
const SETTINGS: ClipSettings = { enabled: true, clipMs: 30_000, maxClipMs: 120_000, checkMaxMs: 180_000, perSessionHour: 30 };

const V1_HASHES: Record<string, string> = {
  "laptop.camera.v1": "e9a0358346effed39ee18c3ab5e4c4a8931296c2baccab62ffc411e94f742d3a",
  "laptop.screen.v1": "7a0d75f4c699b7403807a91963b48a7dd12a6b721c9e12d61be2989ae516dc3e",
  "laptop.microphone.v1": "ef24923fcd215a0fb126ff6cf0818e592205af3ee1f6ebddbfa46be01a781234",
  "phone.snapshot.v1": "f4a915ebcc0acb92f7fde6ccdc47aafffafded93b5d70f1f1cff75ee115b12e4",
  "phone.live_video.v1": "2ce217e9750aa3e6796d0724ad07f0d40925a2ef9697d83f871a0af38f4bf666",
};
/** The v2 texts as published (#107): records made under them name these hashes. */
const V2_HASHES: Record<string, string> = {
  "laptop.camera.v2": "9ffc35d458fff02fc9b02edc6214dd0d49e7cffe0b7b63b0e319376e3f645ca5",
  "laptop.screen.v1": "7a0d75f4c699b7403807a91963b48a7dd12a6b721c9e12d61be2989ae516dc3e",
  "laptop.microphone.v2": "de91080a2162f71949611301464fada929fae9ef972d840e422db36cbaf898ae",
  "phone.snapshot.v1": "f4a915ebcc0acb92f7fde6ccdc47aafffafded93b5d70f1f1cff75ee115b12e4",
  "phone.live_video.v2": "c2baf00834df3a25fb52b7452617a9fa18d8201b31768f745981e1c0d00df291",
};

type Policy = Record<string, unknown>;

function fixture(policy: Policy = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" },
  roster: { student_external_id: string; display_name: string; minor?: boolean; guardian_consent_ref?: string }[] = [{ student_external_id: "s0", display_name: "Asha" }]) {
  const store = new Store("p123");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "P123", "Privacy 123", policy);
  store.importRoster(ctx, exam.id, roster);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  const pairPhone = () => store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
  return { store, orgId, userId, staff, ctx, exam, enrollment, laptop, session, pairPhone };
}

async function serve(store: Store, env: Record<string, string> = MEDIA_ENV) {
  const server = http.createServer(createApp(loadConfig(env as NodeJS.ProcessEnv), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

const headers = (cred: { refresh_token: string; device_credential_id: string }) =>
  ({ "content-type": "application/json", authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id });

const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;

async function snapshotBody() {
  const blob = await sharp({ create: { width: 20, height: 20, channels: 3, background: "white" } }).jpeg().toBuffer();
  return JSON.stringify({ content_type: "image/jpeg", sha256: createHash("sha256").update(blob).digest("hex"), data_base64: blob.toString("base64") });
}

// ---------------------------------------------------------------- notices v3

test("notice files: v6 is published (v5 with phone.live_video.v4), v1 and v2 stay byte-for-byte, and each capability has one current notice", () => {
  assert.equal(NOTICE_FILES.length, 6);
  const [v1, v2] = noticeFiles();
  assert.deepEqual(Object.fromEntries(v1.notices.map((n) => [n.id, noticeHash(n.text.en)])), V1_HASHES);
  assert.deepEqual(Object.fromEntries(v2.notices.map((n) => [n.id, noticeHash(n.text.en)])), V2_HASHES);
  assert.equal(notices().version, "v6");
  const published = publishedNotices();
  assert.deepEqual(published.notices.map((n) => n.id),
    ["laptop.camera.v3", "laptop.screen.v1", "laptop.microphone.v2", "laptop.integrity.v2", "phone.snapshot.v1", "phone.live_video.v4", "phone.sensors.v1"]);
  const keys = published.notices.flatMap((n) => n.capabilities.map((c) => `${n.device}:${c}`));
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(findNotice("laptop.integrity.v2")!.notice.capabilities, ["integrity"]);
  assert.equal(findNotice("laptop.integrity.v1")!.retired, true);
  assert.equal(findNotice("laptop.camera.v2")!.retired, true);
  assert.equal(findNotice("phone.live_video.v2")!.retired, true);
  assert.equal(findNotice("phone.live_video.v3")!.retired, true, "v6 replaced it (swapped camera roles)");
});

test("phone.live_video.v4 (2026-12-11): the front camera shows the candidate, desk and laptop screen; the back camera the room; the rest is v3's text", () => {
  const text = (id: string) => findNotice(id)!.notice.text.en;
  const v4 = text("phone.live_video.v4");
  assert.match(v4, /The phone stands beside you with its screen facing you: the front camera shows you, your desk and your laptop screen, and you see its picture on the phone so you can aim it\./);
  assert.match(v4, /The back camera faces away from you and shows the room, and invigilators may look through it at random moments during the exam\./);
  assert.doesNotMatch(v4, /back camera shows your desk/);
  assert.doesNotMatch(v4, /front camera shows the room/);
  const v3 = text("phone.live_video.v3");
  const rest = (t: string) => t.slice(t.indexOf("Live video is watched as it happens."));
  assert.equal(rest(v4), rest(v3), "only the camera sentences changed");
  assert.equal(findNotice("phone.live_video.v4")!.version, "v6");
});

test("v3 texts name the face template, re-matching, the baselines, the integrity data and both phone cameras", () => {
  const text = (id: string) => findNotice(id)!.notice.text.en;
  const camera = text("laptop.camera.v3");
  assert.match(camera, /^I agree to camera analysis and live camera viewing while the exam is active\. /);
  assert.match(camera, /face template/);
  assert.match(camera, /128 numbers/);
  assert.match(camera, /check-in photo/);
  assert.match(camera, /every 10 to 20 minutes/);
  assert.match(camera, /head-pose baseline/);
  assert.match(camera, /deleted when your exam session ends or the exam closes/);
  const integrity = text("laptop.integrity.v1");
  for (const pattern of [/how many displays/, /remote-access apps/, /virtual machine/, /virtual camera/, /hidden from screen capture/,
    /Window titles .* are not collected/, /fingerprint/, /Why:/, /never proof/, /one year after the exam closes/, /90 days/]) {
    assert.match(integrity, pattern);
  }
  const phone = text("phone.live_video.v3");
  assert.match(phone, /both of its cameras/);
  assert.match(phone, /back camera/);
  assert.match(phone, /front camera/);
  assert.match(phone, /random moments/);
  assert.match(phone, /placement reference/);
  for (const id of ["laptop.camera.v3", "phone.live_video.v3"]) {
    assert.match(text(id), /starts (at|when) .*flag/);
    assert.match(text(id), /[Nn]othing before the flag is recorded/);
    assert.match(text(id), /appeal or a legal reason/);
  }
});

test("a new session cannot consent to a v2 notice; a session that consented under v2 keeps working", async () => {
  const f = fixture();
  const answer = (id: string, granted = true) => ({ notice_id: id, notice_sha256: noticeHash(findNotice(id)!.notice.text.en), granted });
  assert.throws(() => recordConsent(f.store, f.session.id, f.laptop.device_credential_id, { consents: [answer("laptop.camera.v2")] }), errorCode("NOTICE_RETIRED"));
  // Simulate the record the v2 server stored before the update.
  const [stored] = recordConsent(f.store, f.session.id, f.laptop.device_credential_id, { consents: [answer("laptop.camera.v3")] });
  Object.assign(f.store.consents.get(stored.id)!, { noticeId: "laptop.camera.v2", noticeVersion: "v2", noticeSha256: V2_HASHES["laptop.camera.v2"] });
  assert.equal(consentGranted(f.store, f.session.id, "laptop", "camera"), true, "the v2 grant still counts");
  // The device may repeat its v2 answer in that session (retired-notice rule), and a repeat withdrawal counts.
  recordConsent(f.store, f.session.id, f.laptop.device_credential_id, { consents: [answer("laptop.camera.v2", false)] });
  assert.equal(consentGranted(f.store, f.session.id, "laptop", "camera"), false);
  // A v2-era session (no integrity notice existed) keeps sending integrity hints.
  f.session.desired = f.session.observed = "IN_EXAM";
  f.store.ingestEvent(f.session.id, 1, "b-legacy", "a".repeat(64), { event_type: "INTEGRITY_HINT", hints: { monitor_count: 2 } });
  assert.equal(f.session.signals?.hints?.last.monitor_count, 2);
});

// ---------------------------------------------------------------- J1: consent is enforced

test("J1: a phone that declined its notices cannot store snapshots; granting and withdrawing take effect at once", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "p123-ev-"));
  const prev = process.env.EVIDENCE_DIR; process.env.EVIDENCE_DIR = dir;
  const f = fixture({ camera: true, phone_evidence: true });
  const phone = f.pairPhone();
  f.session.desired = f.session.observed = "IN_EXAM"; f.session.connectivity = "online";
  f.store.agentCapabilities.set(f.session.id, { allowed: ["camera"], observationMode: "desktop-v1" });
  const server = await serve(f.store, { NODE_ENV: "test" });
  try {
    const consentUrl = `${server.base}/sessions/${f.session.id}/consent`;
    const phoneNotices = notices().notices.filter((n) => n.device === "phone");
    const post = (granted: boolean, ids = phoneNotices.map((n) => n.id)) => fetch(consentUrl, { method: "POST", headers: headers(phone), body: JSON.stringify({ consents:
      phoneNotices.filter((n) => ids.includes(n.id)).map((n) => ({ notice_id: n.id, notice_sha256: noticeHash(n.text.en), granted, locale: "en" })) }) });
    const upload = () => snapshotBody().then((body) => fetch(`${server.base}/sessions/${f.session.id}/phone-snapshots`, { method: "POST", headers: headers(phone), body }));
    // No record at all: refused.
    let up = await upload();
    assert.equal(up.status, 403);
    assert.equal((await up.json()).code, "CONSENT_REQUIRED");
    assert.equal((await post(false)).status, 201);
    up = await upload();
    assert.equal(up.status, 403, "declined: refused");
    assert.equal(f.store.media.size, 0);
    const status = await (await fetch(`${server.base}/sessions/${f.session.id}/phone-status`, { headers: headers(phone) })).json();
    assert.equal(status.may_capture, false);
    assert.deepEqual(status.consent, { snapshot: false, live_video: false, sensors: false });
    assert.equal((await post(true)).status, 201);
    up = await upload();
    assert.equal(up.status, 201, "granted: stored");
    assert.equal(f.store.media.size, 1);
    // A later granted:false is a withdrawal.
    assert.equal((await post(false, ["phone.snapshot.v1"])).status, 201);
    await new Promise((resolve) => setTimeout(resolve, 3100)); // the per-phone rate limit
    up = await upload();
    assert.equal(up.status, 403, "withdrawn: refused");
    assert.equal(f.store.media.size, 1);
  } finally {
    await server.close(); await rm(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = prev;
  }
});

test("media tokens: each source needs its notice; a withdrawal queues the grant for eviction", async () => {
  const f = fixture();
  const phone = f.pairPhone();
  const server = await serve(f.store);
  try {
    const laptopToken = () => fetch(`${server.base}/desktop/${f.session.id}/media/token`, { method: "POST", headers: headers(f.laptop) });
    const phoneToken = () => fetch(`${server.base}/sessions/${f.session.id}/media/token`, { method: "POST", headers: headers(phone) });
    let response = await laptopToken();
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "CONSENT_REQUIRED");
    response = await phoneToken();
    assert.equal(response.status, 403, "phone live video without its notice");
    // Camera only: the token publishes the camera alone.
    grantConsent(f.store, f.session.id, f.laptop.device_credential_id, true, ["camera"]);
    response = await laptopToken();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).sources, ["camera"]);
    grantConsent(f.store, f.session.id, f.laptop.device_credential_id, true);
    response = await laptopToken();
    assert.deepEqual((await response.json()).sources, ["camera", "screen_share", "microphone"]);
    grantConsent(f.store, f.session.id, phone.device_credential_id, true, ["live_video"]);
    response = await phoneToken();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).sources, ["camera"]);
    assert.equal(f.store.mediaGrants.size, 3, "one grant per token (#129)");
    // Withdraw the microphone: the laptop participant is removed (it reconnects with a token without it).
    const mic = findNotice("laptop.microphone.v2")!.notice;
    recordConsent(f.store, f.session.id, f.laptop.device_credential_id, { consents: [{ notice_id: mic.id, notice_sha256: noticeHash(mic.text.en), granted: false }] });
    const revoked = [...f.store.mediaRevocations.values()];
    assert.equal(revoked.length, 1);
    assert.equal(revoked[0].reason, "consent_withdrawn");
    assert.match(revoked[0].identity, /:laptop:[0-9a-f]{12}$/);
    response = await laptopToken();
    assert.deepEqual((await response.json()).sources, ["camera", "screen_share"]);
    // Withdraw the phone's live video.
    grantConsent(f.store, f.session.id, phone.device_credential_id, false, ["live_video"]);
    assert.ok([...f.store.mediaRevocations.values()].some((r) => /:phone:[0-9a-f]{12}$/.test(r.identity) && r.reason === "consent_withdrawn"));
    assert.equal((await phoneToken()).status, 403);
  } finally { await server.close(); }
});

test("recorded checks need the notice of the device and capability they record", () => {
  const f = fixture();
  const phone = f.pairPhone();
  assert.throws(() => startCheck(f.store, f.session, "id_face", "laptop"), errorCode("CONSENT_REQUIRED"));
  assert.throws(() => startCheck(f.store, f.session, "room_scan", "phone"), errorCode("CONSENT_REQUIRED"));
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id, true, ["camera"]);
  assert.equal(startCheck(f.store, f.session, "id_face", "laptop").state, "in_progress");
  assert.equal(startCheck(f.store, f.session, "gaze_calibration", "laptop").state, "in_progress");
  assert.throws(() => startCheck(f.store, f.session, "voice_sample", "laptop"), errorCode("CONSENT_REQUIRED"), "the microphone has its own notice");
  // The snapshot notice alone does not cover recorded phone video.
  grantConsent(f.store, f.session.id, phone.device_credential_id, true, ["snapshot"]);
  assert.throws(() => startCheck(f.store, f.session, "room_scan", "phone"), errorCode("CONSENT_REQUIRED"));
  grantConsent(f.store, f.session.id, phone.device_credential_id, true, ["live_video"]);
  assert.equal(startCheck(f.store, f.session, "room_scan", "phone").state, "in_progress");
  // Withdrawn during the check: completing it (and its upload) is refused.
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id, false, ["camera"]);
  assert.throws(() => completeCheck(f.store, f.session, "id_face", "laptop", {}, undefined), errorCode("CONSENT_REQUIRED"));
});

test("clips: tracks without a granted notice are never recorded, and a withdrawal stops a running recording", () => {
  const f = fixture();
  const phone = f.pairPhone();
  const now = Date.now();
  const track = (kind: "laptop" | "phone", source: string) => ({ identity: `${f.session.id}:x:${kind}`, kind, source, live: true, at: now, real: true });
  f.session.media = { streams: {}, seen: [], tracks: { TR_webcam: track("laptop", "camera"), TR_back: track("phone", "camera") } };
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id, true, ["camera"]);
  grantConsent(f.store, f.session.id, phone.device_credential_id, true, ["live_video"]);
  startCheck(f.store, f.session, "id_face", "laptop", now);
  startCheck(f.store, f.session, "room_scan", "phone", now);
  // Only the laptop's camera consent stays: the phone withdraws before the tick plans clips.
  grantConsent(f.store, f.session.id, phone.device_credential_id, false, ["live_video"]);
  planClips(f.store, SETTINGS, now + 1_000);
  const jobs = () => Object.values(f.store.clips.jobs);
  assert.deepEqual(jobs().map((j) => j.stream), ["laptop:camera"], "no clip of the phone after the withdrawal");
  const job = jobs()[0];
  job.status = "recording"; job.egressId = "EG_1";
  const stopAt = job.stopAt;
  assert.ok(stopAt > now + 60_000);
  // The laptop withdraws camera consent: the recording stops now.
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id, false, ["camera"]);
  assert.ok(job.stopAt <= Date.now(), "the running recording is stopped at the withdrawal");
  assert.equal(job.maxStopAt, job.stopAt);
});

test("integrity hints: refused without the integrity notice, window titles are never stored", () => {
  const f = fixture({ camera: true });
  f.session.desired = f.session.observed = "IN_EXAM"; f.session.connectivity = "online";
  const hint = (extra: Record<string, unknown> = {}) => ({ event_type: "INTEGRITY_HINT", hints: { monitor_count: 2, remote_session: false, remote_tools: [], hypervisor: false,
    virtual_cameras: [], capture_excluded_windows: [{ process: "WhatsApp.exe", title: "Chat with Dr. Priya Sharma - HIV test results", affinity: 17 }], ...extra } });
  f.store.ingestEvent(f.session.id, 1, "b1", "a".repeat(64), hint());
  assert.equal(f.session.signals?.hints, undefined, "no hints are applied without consent");
  assert.doesNotMatch(JSON.stringify(f.store.events), /WhatsApp|Priya|monitor_count/, "nothing of the hint is stored");
  assert.doesNotMatch(JSON.stringify(f.store.rawOutbox), /WhatsApp|Priya/);
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id, true, ["camera", "integrity"]);
  f.store.ingestEvent(f.session.id, 2, "b2", "b".repeat(64), hint());
  assert.equal(f.session.signals?.hints?.last.monitor_count, 2);
  const stored = JSON.stringify([f.store.events, f.store.rawOutbox, f.session.signals, [...f.store.triageItems.values()]]);
  assert.match(stored, /WhatsApp\.exe/, "the app name is kept");
  assert.doesNotMatch(stored, /Priya|HIV|title/, "window titles are dropped on arrival (data minimisation)");
  // Withdrawal: later hints are refused again.
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id, false, ["integrity"]);
  f.store.ingestEvent(f.session.id, 3, "b3", "c".repeat(64), hint({ monitor_count: 3 }));
  assert.equal(f.session.signals?.hints?.last.monitor_count, 2);
});

// ---------------------------------------------------------------- J3: minors

test("J3: a minor without guardian consent cannot record consent, pair, publish, snapshot or run checks", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "p123-minor-"));
  const prev = process.env.EVIDENCE_DIR; process.env.EVIDENCE_DIR = dir;
  const f = fixture(undefined, [{ student_external_id: "m0", display_name: "Minor", minor: true }]);
  assert.equal(f.enrollment.minor, true);
  assert.equal(f.enrollment.guardianConsentRef, undefined);
  const guardian = errorCode("GUARDIAN_CONSENT_REQUIRED");
  assert.throws(() => startCheck(f.store, f.session, "id_face", "laptop"), guardian, "recorded biometric check");
  assert.throws(() => grantConsent(f.store, f.session.id, f.laptop.device_credential_id), guardian, "consent recording");
  assert.throws(() => f.store.issuePairingToken(f.ctx, f.session.id), guardian, "pairing token");
  // A pairing token issued before the roster was marked minor cannot be redeemed either.
  f.enrollment.minor = false;
  const token = f.store.issuePairingToken(f.ctx, f.session.id).token;
  f.enrollment.minor = true;
  assert.throws(() => f.store.redeemPhonePairing(f.session.id, token), guardian, "pairing");
  f.enrollment.minor = false;
  const phone = f.pairPhone();
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id);
  grantConsent(f.store, f.session.id, phone.device_credential_id);
  f.enrollment.minor = true;
  assert.throws(() => startCheck(f.store, f.session, "room_scan", "phone"), guardian);
  f.enrollment.minor = false;
  startCheck(f.store, f.session, "id_face", "laptop");
  f.enrollment.minor = true;
  assert.throws(() => completeCheck(f.store, f.session, "id_face", "laptop", {}, undefined), guardian, "check complete");
  f.session.desired = f.session.observed = "IN_EXAM"; f.session.connectivity = "online";
  f.store.agentCapabilities.set(f.session.id, { allowed: ["camera"], observationMode: "desktop-v1" });
  const server = await serve(f.store);
  try {
    for (const [url, cred] of [[`${server.base}/desktop/${f.session.id}/media/token`, f.laptop], [`${server.base}/sessions/${f.session.id}/media/token`, phone]] as const) {
      const response = await fetch(url, { method: "POST", headers: headers(cred) });
      assert.equal(response.status, 409, url);
      assert.equal((await response.json()).code, "GUARDIAN_CONSENT_REQUIRED");
    }
    const snap = await fetch(`${server.base}/sessions/${f.session.id}/phone-snapshots`, { method: "POST", headers: headers(phone), body: await snapshotBody() });
    assert.equal(snap.status, 409);
    assert.equal(f.store.media.size, 0);
    // Once staff record the guardian consent reference, everything works.
    f.enrollment.guardianConsentRef = "FORM-1"; f.enrollment.guardianConsentAt = Date.now();
    assert.equal((await fetch(`${server.base}/desktop/${f.session.id}/media/token`, { method: "POST", headers: headers(f.laptop) })).status, 200);
    assert.equal((await fetch(`${server.base}/sessions/${f.session.id}/phone-snapshots`, { method: "POST", headers: headers(phone), body: await snapshotBody() })).status, 201);
    assert.doesNotThrow(() => grantConsent(f.store, f.session.id, f.laptop.device_credential_id));
  } finally {
    await server.close(); await rm(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = prev;
  }
});
