import { grantConsent } from "./helpers/consent.js";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { startAssessmentForSession } from "../src/assessment.js";
import { applyWebhook } from "../src/media.js";
import { noteExamWindowSignal, SIGNAL_TIMING, signalsDue } from "../src/signals.js";
import { notices, noticeHash, recordConsent } from "../src/consent.js";
import { consentChanged } from "../src/consent-gate.js";
import { mintWorkerCredential, triageTick } from "../src/triage.js";

/**
 * Regression tests for the round-3 red team (#128, redteam3/attack3.ts A-G): each attack is replayed
 * and the defence must fire.
 */

const PAPER = { version: 1, durationMinutes: 60, instructions: "", restrictClipboard: false, questions: [{ type: "written" as const, prompt: "Q" }] };
const SECRET = "test-livekit-secret-that-is-long-enough-000";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET,
  WORKER_SERVICE_TOKEN: "w".repeat(20) + "-worker-service-token-0001" } as const;
const POLICY = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" };

function setup(policy: Record<string, unknown> = POLICY) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "RT" + randomUUID().slice(0, 8), "Red team", policy);
  store.assessments.set(exam.id, PAPER);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s0", display_name: "C0" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera", "screen", "microphone"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  store.candidateAccess.set(enrollment.id, { codeHash: "used", codeExpires: 0, browserHash: "x", browserExpires: Date.now() + 3_600_000, deviceId: laptop.device_credential_id });
  grantConsent(store, session.id, laptop.device_credential_id); grantConsent(store, session.id, phone.device_credential_id);
  session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
  startAssessmentForSession(store, session.id, true);
  const wh = (event: string, sid: string, source: string, at: number, psid = "PA_laptop") => applyWebhook(store, { event, id: randomUUID(),
    createdAt: at / 1000, room: { name: `exam-${exam.id}` }, participant: { identity: `${session.id}:${laptop.device_credential_id}:laptop`, sid: psid },
    track: { sid, source } }, at);
  const consent = (capability: string, granted: boolean, at: number) => recordConsent(store, session.id, laptop.device_credential_id, {
    consents: notices().notices.filter((n) => n.device === "laptop" && n.capabilities.includes(capability))
      .map((n) => ({ notice_id: n.id, notice_sha256: noticeHash(n.text.en), granted, locale: "en" })) }, at);
  return { store, ctx, exam, session, laptop, wh, consent };
}

type S = ReturnType<typeof setup>["session"];
const episodes = (s: S, type: string, pred: (d: Record<string, unknown>) => boolean = () => true) =>
  (s.ai?.episodes ?? []).filter((e) => e.type === type && pred(e.details ?? {}));
const items = (store: Store) => [...store.triageItems.values()].filter((i) => i.kind === "alert");
const openItems = (store: Store) => items(store).filter((i) => i.status === "open");
const tick = (store: Store, from: number, to: number, step = 5_000) => { for (let t = from; t <= to; t += step) triageTick(store, t, 0); };

// ---------------------------------------------------------------- C / G: streams lost while DEGRADED

test("#128.1 (C) webcam and screen unpublished while the laptop is DEGRADED are recorded and reported", () => {
  const { store, session, wh } = setup();
  const t0 = Date.now() - 3_600_000;
  wh("track_published", "TR_cam", "CAMERA", t0 - 1_000); wh("track_published", "TR_scr", "SCREEN_SHARE", t0 - 1_000);
  session.observed = "DEGRADED";
  const r1 = wh("track_unpublished", "TR_cam", "CAMERA", t0 + 1_000);
  const r2 = wh("track_unpublished", "TR_scr", "SCREEN_SHARE", t0 + 1_000);
  assert.deepEqual([r1.recorded, r2.recorded], [["STREAM_LOST"], ["STREAM_LOST"]]);
  triageTick(store, t0 + 10_000, 0);
  session.observed = "IN_EXAM";
  tick(store, t0 + 20_000, t0 + 5 * 60_000);
  for (const stream of ["laptop:camera", "laptop:screen_share"]) {
    assert.equal(episodes(session, "STREAM_LOST", (d) => d.stream === stream && d.reason !== "brief").length, 1, `${stream} lost`);
  }
  assert.ok(openItems(store).some((i) => i.types.includes("STREAM_LOST")), "queued");
});

test("#128.1 (G) after staff dismiss the DEGRADED item and RECOVER, a webcam still missing re-queues", () => {
  const { store, session, wh } = setup();
  const t0 = Date.now() - 3_600_000;
  wh("track_published", "TR_cam", "CAMERA", t0 - 1_000);
  session.observed = "DEGRADED";
  wh("track_unpublished", "TR_cam", "CAMERA", t0 + 1_000);
  tick(store, t0, t0 + 180_000);
  for (const i of store.triageItems.values()) if (i.status === "open") { i.status = "resolved"; i.resolvedAt = t0 + 181_000; i.action = "dismiss"; }
  session.observed = "IN_EXAM";
  tick(store, t0 + 182_000, t0 + 30 * 60_000, 10_000);
  assert.ok(openItems(store).some((i) => i.types.includes("STREAM_LOST")), "the open webcam loss queues again");
});

test("#128.1 a stream lost while paused is reported once the exam resumes and it is still absent", () => {
  const { store, session, wh } = setup();
  const t0 = Date.now() - 3_600_000;
  wh("track_published", "TR_cam", "CAMERA", t0 - 1_000);
  session.desired = "PAUSED"; session.observed = "PAUSED";
  assert.deepEqual(wh("track_unpublished", "TR_cam", "CAMERA", t0 + 1_000).recorded, [], "not in the exam: nothing yet");
  tick(store, t0, t0 + 60_000);
  assert.equal(episodes(session, "STREAM_LOST").length, 0);
  session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
  assert.equal(signalsDue(store, t0 + 65_000), true, "the re-check is due");
  triageTick(store, t0 + 65_000, 0);
  assert.ok((session.timeline ?? []).some((e) => e.event_type === "STREAM_LOST" && e.details?.reason === "absent_on_resume"));
  tick(store, t0 + 70_000, t0 + 90_000);
  assert.equal(episodes(session, "STREAM_LOST", (d) => d.stream === "laptop:camera").length, 1, "opens after the grace period");
  // Republished: restored.
  assert.deepEqual(wh("track_published", "TR_cam2", "CAMERA", t0 + 95_000).recorded, ["STREAM_RESTORED"]);
});

test("#128.1 worker state lists required streams the server reports lost (one source of truth)", async () => {
  const { store, exam, session, wh } = setup();
  const server = http.createServer(createApp(loadConfig(ENV), store));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const headers = { authorization: `Bearer ${mintWorkerCredential(store, exam).credential}` };
  const state = async () => (await (await fetch(`${base}/exams/${exam.id}/worker/state`, { headers })).json());
  try {
    const first = await state();
    assert.equal(first.laptop_camera, true); assert.equal(first.screen, true); assert.equal(first.microphone, true);
    assert.deepEqual(first.sessions[0].streams_lost, [], "never published: the worker's missing check owns it");
    const t = Date.now() - 60_000;
    wh("track_published", "TR_cam", "CAMERA", t - 5_000); wh("track_published", "TR_mic", "MICROPHONE", t - 5_000);
    wh("track_unpublished", "TR_cam", "CAMERA", t); wh("track_unpublished", "TR_mic", "MICROPHONE", t);
    assert.deepEqual((await state()).sessions[0].streams_lost, ["laptop:camera", "laptop:microphone"]);
    wh("track_published", "TR_cam2", "CAMERA", t + 1_000);
    assert.deepEqual((await state()).sessions[0].streams_lost, ["laptop:microphone"]);
    void session;
  } finally { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
});

// ---------------------------------------------------------------- A: microphone

test("#128.2 (A) a required microphone withdrawn and unpublished is reported and queued", () => {
  const { store, session, wh, consent } = setup();
  const t0 = Date.now() + 1_000;
  for (const [sid, src] of [["TR_cam", "CAMERA"], ["TR_scr", "SCREEN_SHARE"], ["TR_mic", "MICROPHONE"]]) wh("track_published", sid, src, t0 - 1_000);
  consent("microphone", false, t0);
  wh("track_unpublished", "TR_mic", "MICROPHONE", t0 + 500);
  tick(store, t0, t0 + 5 * 60_000, 10_000);
  assert.equal(episodes(session, "STREAM_LOST", (d) => d.stream === "laptop:microphone").length, 1, "mic loss reported");
  assert.equal(episodes(session, "CONSENT_WITHDRAWN", (d) => d.capability === "microphone").length, 1, "withdrawal reported");
  assert.ok(openItems(store).some((i) => i.severity !== "low"), "queued");
});

test("#128.2 the microphone is not watched when the policy does not ask for audio", () => {
  const { store, session, wh } = setup({ ...POLICY, microphone: false });
  const t0 = Date.now() - 3_600_000;
  wh("track_published", "TR_mic", "MICROPHONE", t0 - 1_000);
  wh("track_unpublished", "TR_mic", "MICROPHONE", t0);
  tick(store, t0, t0 + 2 * 60_000, 10_000);
  assert.equal(episodes(session, "STREAM_LOST", (d) => d.stream === "laptop:microphone").length, 0);
});

// ---------------------------------------------------------------- B / F: consent withdrawn mid-exam

test("#128.3 (B) integrity consent withdrawn mid-exam queues at least medium at once", () => {
  const { store, session, consent } = setup();
  const t0 = Date.now() + 1_000;
  consent("integrity", false, t0 + 1_000);
  const withdrawn = episodes(session, "CONSENT_WITHDRAWN", (d) => d.capability === "integrity");
  assert.equal(withdrawn.length, 1);
  assert.equal(withdrawn[0].endedAt, undefined, "open while withdrawn");
  const item = openItems(store).find((i) => i.types.includes("CONSENT_WITHDRAWN"));
  assert.ok(item && (item.severity === "medium" || item.severity === "high"), "queued at least medium at once");
  consent("integrity", true, t0 + 60_000);
  assert.equal(withdrawn[0].endedAt, undefined, "granted again: a 2 min debounce first");
  triageTick(store, t0 + 60_000 + 2 * 60_000, 0);
  assert.equal(withdrawn[0].endedAt, t0 + 60_000, "then closed at the re-grant");
});

test("#128.3 (F) camera consent withdraw/re-grant cycles queue at the first withdrawal", () => {
  const { store, session, wh, consent } = setup();
  const t0 = Date.now() + 1_000;
  wh("track_published", "TR_k0", "CAMERA", t0 - 1_000, "PA_n0");
  let n = 0;
  for (let t = t0; t < t0 + 5 * 60_000; t += 12_000) {
    consent("camera", false, t);
    if (n === 0) assert.ok(openItems(store).some((i) => i.types.includes("CONSENT_WITHDRAWN")), "queued at the first withdrawal");
    wh("participant_left", "TR_k" + n, "CAMERA", t + 200, "PA_n" + n);
    consent("camera", true, t + 10_000);
    n++;
    wh("track_published", "TR_k" + n, "CAMERA", t + 11_000, "PA_n" + n);
    triageTick(store, t + 11_500, 0);
  }
  assert.equal(episodes(session, "CONSENT_WITHDRAWN").length, 1, "one episode while it keeps flapping");
  assert.ok(episodes(session, "STREAM_LOST", (d) => d.reason === "intermittent").length >= 1, "toggling under the grace is caught too");
});

test("#128.3 a capability never granted is not a withdrawal; a withdrawal while paused counts on resume", () => {
  const { store, session, consent } = setup();
  const t0 = Date.now() + 1_000;
  session.desired = "PAUSED"; session.observed = "PAUSED";
  consent("screen", false, t0);
  assert.equal(episodes(session, "CONSENT_WITHDRAWN").length, 0, "not in the exam");
  session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
  triageTick(store, t0 + 5_000, 0);
  assert.equal(episodes(session, "CONSENT_WITHDRAWN", (d) => d.capability === "screen").length, 1, "still withdrawn on resume");
});

test("#128.3 declining a notice never agreed to is not a withdrawal", () => {
  const { store, session, consent } = setup();
  const t0 = Date.now() + 1_000;
  // As if the integrity notice had never been answered: only the other notices were granted.
  for (const [id, value] of [...store.consents.entries()]) {
    const row = value as { sessionId: string; capabilities: string[] };
    if (row.sessionId === session.id && row.capabilities.includes("integrity")) store.consents.delete(id);
  }
  consentChanged(store);
  consent("integrity", false, t0);
  triageTick(store, t0 + 5_000, 0);
  assert.equal(episodes(session, "CONSENT_WITHDRAWN").length, 0);
});

// ---------------------------------------------------------------- D: sub-grace toggling

test("#128.4 (D) a camera toggled off under the 15 s grace opens STREAM_LOST (intermittent); each short loss is an instant", () => {
  const { store, session, wh } = setup();
  const t0 = Date.now() - 3_600_000;
  let t = t0; let n = 0;
  wh("track_published", "TR_c0", "CAMERA", t - 1_000);
  while (t < t0 + 10 * 60_000) {
    wh("track_unpublished", "TR_c" + n, "CAMERA", t); triageTick(store, t + 7_000, 0);
    n++; wh("track_published", "TR_c" + n, "CAMERA", t + 14_000); triageTick(store, t + 15_000, 0);
    t += 16_000;
  }
  const intermittent = episodes(session, "STREAM_LOST", (d) => d.reason === "intermittent" && d.stream === "laptop:camera");
  assert.equal(intermittent.length, 1, "one episode while the toggling lasts");
  assert.ok(intermittent[0].startedAt <= t0 + 2 * 16_000 + 1, "opens by the third loss");
  const brief = episodes(session, "STREAM_LOST", (d) => d.reason === "brief").length;
  assert.ok(brief >= 2 && brief <= 3, `short losses before the episode are instants (${brief})`);
  assert.ok(openItems(store).length >= 1, "queued");
  // Toggling stops: the episode ends once the window has moved on.
  tick(store, t + 20_000, t + 6 * 60_000, 10_000);
  assert.ok(intermittent[0].endedAt, "ends when the rule no longer holds");
});

test("#128.4 one short network blip leaves an instant, not an episode or an item", () => {
  const { store, session, wh } = setup();
  const t0 = Date.now() - 3_600_000;
  wh("track_published", "TR_a", "CAMERA", t0 - 1_000);
  wh("track_unpublished", "TR_a", "CAMERA", t0);
  wh("track_published", "TR_b", "CAMERA", t0 + 3_000);
  tick(store, t0, t0 + 2 * 60_000, 10_000);
  const brief = episodes(session, "STREAM_LOST");
  assert.equal(brief.length, 1); assert.equal(brief[0].details?.reason, "brief"); assert.equal(brief[0].endedAt, t0 + 3_000);
  assert.equal(items(store).length, 0);
});

test("#128.4 a brief desk-view loss is not urgent", () => {
  const { store, exam, session } = setup();
  const phone = [...store.devices.values()].find((d) => d.enrollmentId === session.enrollmentId && d.kind === "phone")!;
  const t0 = Date.now() - 3_600_000;
  const desk = (event: string, sid: string, at: number) => applyWebhook(store, { event, id: randomUUID(), createdAt: at / 1000, room: { name: `exam-${exam.id}` },
    participant: { identity: `${session.id}:${phone.id}:phone`, sid: "PA_P" }, track: { sid, source: "CAMERA", name: "phone-back" } }, at);
  desk("track_published", "TR_p0", t0 - 1_000);
  desk("track_unpublished", "TR_p0", t0);
  desk("track_published", "TR_p1", t0 + 2_000);
  assert.equal(items(store).filter((i) => i.severity === "high").length, 0);
});

// ---------------------------------------------------------------- E: exam page left in short bursts

test("#128.7 (E) leaving the exam page for 4.9 s at a time opens EXAM_WINDOW_LEFT (frequent); each leave is an instant", () => {
  const { store, session } = setup();
  const t0 = Date.now() - 3_600_000;
  let k = 0;
  for (let t = t0; t < t0 + 10 * 60_000; t += 5_000) {
    noteExamWindowSignal(store, session.id, "hidden", t); noteExamWindowSignal(store, session.id, "visible", t + 4_900); k++;
    if (k % 12 === 0) triageTick(store, t + 4_950, 0);
  }
  const frequent = episodes(session, "EXAM_WINDOW_LEFT", (d) => d.reason === "frequent");
  assert.equal(frequent.length, 1);
  // #139: dated when the threshold is crossed (the fifth leave), the first leave kept as a detail.
  assert.equal(frequent[0].startedAt, t0 + 4 * 5_000, "at the crossing");
  assert.equal(frequent[0].details?.first_at, t0, "the first leave in the window");
  const brief = episodes(session, "EXAM_WINDOW_LEFT", (d) => d.reason === "brief").length;
  assert.ok(brief >= 4 && brief <= 5, `short leaves before the episode are instants, then the episode covers them (${brief})`);
  assert.ok(openItems(store).length >= 1, "queued");
});

test("#128.7 more than 30 s away in total within 5 min opens it, a few short leaves do not", () => {
  const { store, session } = setup();
  const t0 = Date.now() - 3_600_000;
  for (const [i, len] of [3_000, 4_000].entries()) {
    noteExamWindowSignal(store, session.id, "hidden", t0 + i * 60_000); noteExamWindowSignal(store, session.id, "visible", t0 + i * 60_000 + len);
  }
  assert.equal(episodes(session, "EXAM_WINDOW_LEFT", (d) => d.reason === "frequent").length, 0, "two short leaves: no episode");
  // Four more of 4.9 s plus one 12 s leave (which opens its own) = over 30 s.
  noteExamWindowSignal(store, session.id, "hidden", t0 + 130_000); noteExamWindowSignal(store, session.id, "visible", t0 + 150_000);
  assert.ok(SIGNAL_TIMING.windowAwayCumulativeMs === 30_000);
  noteExamWindowSignal(store, session.id, "hidden", t0 + 160_000); noteExamWindowSignal(store, session.id, "visible", t0 + 164_900);
  assert.equal(episodes(session, "EXAM_WINDOW_LEFT", (d) => d.reason === "frequent").length, 1, "31.9 s in total");
});
