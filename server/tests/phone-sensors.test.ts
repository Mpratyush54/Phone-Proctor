import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { FINDING_LABELS, FINDING_TYPES, RISK, WORKER_FINDING_TYPES, recordEpisode, triageDue, triageTick, type FindingType } from "../src/triage.js";
import { PHONE_SENSORS, notePhoneSensors, phoneSensorState, type SensorBatchBody } from "../src/signals.js";
import { parseSensorBody } from "../src/phone-sensors.js";
import { notices, noticeHash } from "../src/consent.js";
import { recordConsent } from "../src/consent.js";
import { buildCandidateExport } from "../src/privacy.js";
import { readZip } from "../src/zip.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * Phone lockdown mode (SDD §12.6, restored 2026-11-29): the phone sends compact per-second sensor
 * features; the server validates and keeps them, and decides the review signals itself
 * (PHONE_MOVED, PHONE_TO_EAR, PHONE_COVERED, MAGNETIC_ANOMALY, PHONE_SENSORS_UNAVAILABLE).
 */

const P = PHONE_SENSORS;
const SENSOR_TYPES = ["PHONE_MOVED", "PHONE_TO_EAR", "PHONE_COVERED", "MAGNETIC_ANOMALY", "PHONE_SENSORS_UNAVAILABLE"] as const;
const ALL = { accelerometer: true, gyroscope: true, proximity: true, light: true, magnetometer: true };

function fixture(policy: Record<string, unknown> = { camera: true, screen: true, phone_evidence: true, media_transport: "livekit" }, consent = true) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "SENS", "Sensors exam", policy);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Candidate 1" }, { student_external_id: "s2", display_name: "Candidate 2" }]);
  store.openExam(ctx, exam.id);
  const pairs = [...store.enrollments.values()].map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    store.agentCapabilities.set(session.id, { allowed: ["camera", "screen"] } as never);
    grantConsent(store, session.id, laptop.device_credential_id);
    const phone = store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
    if (consent) grantConsent(store, session.id, phone.device_credential_id);
    session.desired = session.observed = "IN_EXAM";
    return { session, laptop, phone };
  });
  return { store, ctx, exam, ...pairs[0], other: pairs[1] };
}
type F = ReturnType<typeof fixture>;

type Sample = Partial<SensorBatchBody["batches"][number]["samples"][number]>;
const still: Sample = { motion: 0.05, motion_var: 0.001, rotation: 0.5, tilt: 1, proximity: "far", light: 3, magnetic: 2 };
let seqs = new WeakMap<object, number>();
/** One request from the phone: `n` per-second samples ending at `at` (phone and server clocks agree here). */
function send(f: F, at: number, samples: Sample[], sensors = ALL, seq?: number) {
  const next = seq ?? (seqs.get(f) ?? 0) + 1;
  seqs.set(f, next);
  const body: SensorBatchBody = { sent_at: at, sensors, batches: [{ seq: next, samples: samples.map((s, i) => ({ ...still, ...s, t: at - (samples.length - 1 - i) * 1000 }) as never) }] };
  return notePhoneSensors(f.store, f.session.id, f.phone.device_credential_id, body, at);
}
/** `seconds` samples of `sample`, one per second, sent in batches of 5 starting at `from`. Returns the time after the last one. */
function stream(f: F, from: number, seconds: number, sample: Sample, sensors = ALL) {
  let t = from;
  for (let left = seconds; left > 0; left -= 5) {
    const n = Math.min(5, left);
    t += n * 1000;
    send(f, t - 1000, Array.from({ length: n }, () => sample), sensors);
  }
  return t;
}
const episodes = (f: F, type?: FindingType) => (f.store.sessions.get(f.session.id)!.ai?.episodes ?? []).filter((e) => !type || e.type === type);
const open = (f: F, type: FindingType) => episodes(f, type).filter((e) => e.endedAt === undefined);
const darkCamera = (f: F, at: number) => recordEpisode(f.store, f.session, { findingKey: `dark-${at}:start`, episodeId: `dark-${at}`, type: "STREAM_STALLED",
  phase: "start", confidence: 0.8, startedAt: at, detector: "stream_content", detectorVersion: "1", details: { reason: "dark" },
  evidence: [{ track_sid: "TR_phone", stream: "phone:camera", from: at, to: at }], source: "worker" }, at);

// ---------------------------------------------------------------- contract

test("sensor finding types have a weight, a neutral label, stay out of the AI worker's schema and never queue at once", () => {
  for (const type of SENSOR_TYPES) {
    assert.ok((FINDING_TYPES as readonly string[]).includes(type), type);
    assert.ok(!(WORKER_FINDING_TYPES as readonly string[]).includes(type), `${type} is not a worker finding`);
    assert.ok(RISK.severity[type].weight > 0);
    assert.equal(RISK.severity[type].immediate, false, `${type} is a review signal: never auto-queued, never auto-fail`);
    assert.doesNotMatch(FINDING_LABELS[type], /cheat|suspicious|violation|fraud/i);
  }
  const yaml = readFileSync(new URL("../../contracts/v1/openapi.yaml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.ok(yaml.includes("\n  /api/v1/sessions/{id}/phone-sensors:\n"));
  assert.match(yaml, /PhoneSensorBatch:/);
});

test("the sensor notice is a new notice in a new file; older files keep their texts", () => {
  const published = notices();
  const sensors = published.notices.find((n) => n.id === "phone.sensors.v1")!;
  assert.ok(sensors, "phone.sensors.v1 is published");
  assert.equal(published.version, "v5");
  assert.deepEqual(sensors.capabilities, ["sensors"]);
  assert.equal(sensors.device, "phone");
  const text = sensors.text.en;
  for (const phrase of [/motion/, /orientation/, /proximity/, /light/, /magnetic/, /picked up|moved/, /ear/, /covered/, /every second/, /No location/,
    /never proof/, /deleted when your exam session ends/, /one year after the exam closes/, /90 days/, /appeal or a legal reason/, /paused/]) {
    assert.match(text, phrase);
  }
});

// ---------------------------------------------------------------- validation

test("telemetry bodies are validated: bounded, ordered, in range, features only", () => {
  const sample = { t: 1_000, motion: 0.1, motion_var: 0, rotation: 1, tilt: 2, proximity: "far", light: 2, magnetic: 3 };
  const ok = { sent_at: 5_000, sensors: ALL, batches: [{ seq: 1, samples: [sample, { ...sample, t: 2_000 }] }] };
  assert.equal(parseSensorBody(ok).batches.length, 1);
  const bad = (body: unknown) => assert.throws(() => parseSensorBody(body), (e: { status?: number }) => e.status === 400);
  bad({ ...ok, batches: [] });
  bad({ ...ok, batches: Array.from({ length: 13 }, (_, i) => ({ seq: i + 1, samples: [sample] })) });
  bad({ ...ok, batches: [{ seq: 1, samples: Array.from({ length: 16 }, (_, i) => ({ ...sample, t: i })) }] });
  bad({ ...ok, batches: [{ seq: 2, samples: [sample] }, { seq: 1, samples: [sample] }] });
  bad({ ...ok, batches: [{ seq: 1, samples: [{ ...sample, t: 2_000 }, sample] }] });
  bad({ ...ok, batches: [{ seq: 1, samples: [{ ...sample, tilt: 181 }] }] });
  bad({ ...ok, batches: [{ seq: 1, samples: [{ ...sample, light: 7 }] }] });
  bad({ ...ok, batches: [{ seq: 1, samples: [{ ...sample, proximity: "close" }] }] });
  bad({ ...ok, batches: [{ seq: 1, samples: [{ ...sample, latitude: 52.1 }] }] });
  bad({ ...ok, batches: [{ seq: 1, samples: [{ ...sample, raw: [1, 2, 3] }] }] });
  bad({ ...ok, location: { lat: 1 } });
  bad({ ...ok, sensors: { ...ALL, gps: true } });
});

// ---------------------------------------------------------------- signals

test("PHONE_MOVED opens only after the tilt or motion holds past its threshold for the open time, and closes after the clear time", () => {
  const f = fixture();
  const t0 = Date.now();
  let t = stream(f, t0, 10, still);
  // Turned a little (under the threshold) for a long time: nothing.
  t = stream(f, t, 20, { tilt: P.movedTiltDeg - 1 });
  assert.equal(episodes(f, "PHONE_MOVED").length, 0);
  // Over the threshold for less than the open time (2 s): nothing.
  t = stream(f, t, Math.floor(P.movedOpenMs / 1000), { tilt: P.movedTiltDeg + 5 });
  t = stream(f, t, 5, still);
  assert.equal(episodes(f, "PHONE_MOVED").length, 0, "a short nudge is not a move");
  // Held: opens, dated from the first sample over the threshold.
  const turned = t;
  t = stream(f, t, 10, { tilt: P.movedTiltDeg + 5 });
  const moved = open(f, "PHONE_MOVED");
  assert.equal(moved.length, 1);
  assert.equal(moved[0].startedAt, turned);
  assert.equal(moved[0].source, "phone");
  assert.equal(moved[0].details?.reason, "turned");
  assert.ok(moved[0].confidence < 1, "the phone's own report");
  // Back in place, briefly over again within the clear time: still one episode.
  t = stream(f, t, 10, still);
  t = stream(f, t, 5, { tilt: P.movedTiltDeg + 10 });
  t = stream(f, t, Math.ceil(P.movedCloseMs / 1000) - 5, still);
  assert.equal(episodes(f, "PHONE_MOVED").length, 1);
  assert.equal(open(f, "PHONE_MOVED").length, 1);
  t = stream(f, t, 10, still);
  assert.equal(open(f, "PHONE_MOVED").length, 0, "closed once it stayed clear for the clear time");
  assert.equal(episodes(f, "PHONE_MOVED").length, 1);

  // The documented values (docs/detection-limits.md): 15° held for a minute is not a move, 25° is.
  const h = fixture();
  let w = stream(h, t0, 5, still);
  w = stream(h, w, 60, { tilt: 15, motion: 1.2 });
  assert.equal(episodes(h, "PHONE_MOVED").length, 0, "15°, 1.2 m/s²: under the thresholds");
  w = stream(h, w, 5, { tilt: 25 });
  assert.equal(open(h, "PHONE_MOVED").length, 1, "25° for 5 s: moved");

  // Sustained motion without turning (carried around flat).
  const g = fixture();
  let u = stream(g, t0, 5, still);
  u = stream(g, u, 2, { motion: P.movedMotion + 1 });
  u = stream(g, u, 3, still);
  assert.equal(episodes(g, "PHONE_MOVED").length, 0, "a knock is not a move");
  u = stream(g, u, 6, { motion: P.movedMotion + 1 });
  assert.equal(open(g, "PHONE_MOVED")[0]?.details?.reason, "motion");
});

test("PHONE_TO_EAR needs the proximity sensor covered with the phone raised; PHONE_COVERED needs the camera dark too", () => {
  const t0 = Date.now();
  const f = fixture();
  let t = stream(f, t0, 5, still);
  // Near but lying as placed (a hand over the screen): not at the ear.
  t = stream(f, t, 10, { proximity: "near", tilt: 5 });
  assert.equal(episodes(f, "PHONE_TO_EAR").length, 0);
  t = stream(f, t, 5, still);
  t = stream(f, t, 5, { proximity: "near", tilt: P.toEarTiltDeg + 20, light: 0 });
  assert.equal(open(f, "PHONE_TO_EAR").length, 1);
  assert.equal(episodes(f, "PHONE_COVERED").length, 0, "the camera is not dark: not covered");

  // Covered: light dark, proximity near, and the worker sees the phone camera dark.
  const g = fixture();
  let u = stream(g, t0, 5, still);
  u = stream(g, u, 20, { proximity: "near", light: 0 });
  assert.equal(episodes(g, "PHONE_COVERED").length, 0, "the phone alone does not decide: its camera must look dark to the server");
  darkCamera(g, u);
  u = stream(g, u, Math.floor(P.coveredOpenMs / 1000) - 2, { proximity: "near", light: 0 });
  assert.equal(episodes(g, "PHONE_COVERED").length, 0, "not before the open time");
  u = stream(g, u, 5, { proximity: "near", light: 0 });
  assert.equal(open(g, "PHONE_COVERED").length, 1);
  // Light back: clears.
  u = stream(g, u, Math.ceil(P.coveredCloseMs / 1000) + 5, still);
  assert.equal(open(g, "PHONE_COVERED").length, 0);

  // A phone without a light sensor (iOS) is judged on proximity alone, with the camera dark.
  const h = fixture();
  let v = stream(h, t0, 5, { light: null }, { ...ALL, light: false });
  darkCamera(h, v);
  v = stream(h, v, 15, { proximity: "near", light: null });
  assert.equal(open(h, "PHONE_COVERED").length, 1);
});

test("MAGNETIC_ANOMALY: field change against the baseline beyond the threshold, held", () => {
  const t0 = Date.now();
  const f = fixture();
  let t = stream(f, t0, 5, still);
  t = stream(f, t, 30, { magnetic: P.magneticDeltaUt - 1 });
  assert.equal(episodes(f, "MAGNETIC_ANOMALY").length, 0);
  t = stream(f, t, 3, { magnetic: P.magneticDeltaUt + 10 });
  t = stream(f, t, 3, still);
  assert.equal(episodes(f, "MAGNETIC_ANOMALY").length, 0);
  t = stream(f, t, 10, { magnetic: P.magneticDeltaUt + 10 });
  assert.equal(open(f, "MAGNETIC_ANOMALY").length, 1);
  assert.equal(open(f, "MAGNETIC_ANOMALY")[0].details?.change_ut, P.magneticDeltaUt + 10);
});

test("sensor signals feed the risk score as review signals; none opens a queue item on its own", () => {
  const f = fixture();
  let t = stream(f, Date.now(), 5, still);
  t = stream(f, t, 10, { tilt: 90, motion: 5, magnetic: 500 });
  assert.ok((f.session.risk?.score ?? 0) > 0, "counted in the risk score");
  assert.equal([...f.store.triageItems.values()].filter((i) => i.sessionId === f.session.id).length, 0, "never an automatic item from one weak signal");
});

test("telemetry while paused is kept but raises nothing; open sensor episodes end at a pause", () => {
  const f = fixture();
  let t = stream(f, Date.now(), 5, still);
  t = stream(f, t, 10, { tilt: 60 });
  assert.equal(open(f, "PHONE_MOVED").length, 1);
  f.session.desired = f.session.observed = "PAUSED";
  triageTick(f.store, t);
  assert.equal(open(f, "PHONE_MOVED").length, 0, "the phone stops at a pause: the episode ends there");
  t = stream(f, t + P.movedCloseMs, 20, { tilt: 60, magnetic: 900 });
  triageTick(f.store, t + P.movedCloseMs);
  assert.equal(episodes(f, "PHONE_MOVED").length, 1);
  assert.equal(episodes(f, "MAGNETIC_ANOMALY").length, 0);
  assert.ok((f.session.signals?.sensors?.batches ?? 0) > 0, "stored");
});

test("batches are taken in sequence: a repeat is acknowledged without being applied again; gaps and dropped batches are counted", () => {
  const f = fixture();
  const t = Date.now();
  const first = send(f, t, [still], ALL, 1);
  assert.deepEqual([first.accepted, first.duplicates], [1, 0]);
  const again = send(f, t + 1000, [{ tilt: 90 }], ALL, 1);
  assert.deepEqual([again.accepted, again.duplicates], [0, 1]);
  const sensors = f.session.signals!.sensors!;
  assert.equal(sensors.lastSeq, 1);
  send(f, t + 5000, [still], ALL, 4);
  assert.equal(f.session.signals!.sensors!.missing, 2);
  // Kept per session: the latest values and a short recent window only.
  for (let i = 0; i < 20; i++) send(f, t + 6000 + i * 5000, [still, still, still, still, still], ALL, 5 + i);
  assert.ok(f.session.signals!.sensors!.recent.length <= P.recentKept);
  assert.equal(f.session.signals!.sensors!.lastSeq, 24);
});

test("a phone whose clock runs ahead or behind cannot move its samples outside the batch's arrival window", () => {
  const f = fixture();
  const now = Date.now();
  const body: SensorBatchBody = { sent_at: now + 3_600_000, sensors: ALL, batches: [{ seq: 1, samples: [{ ...still, t: now + 3_600_000 - 4000 } as never, { ...still, t: now + 3_600_000 } as never] }] };
  notePhoneSensors(f.store, f.session.id, f.phone.device_credential_id, body, now);
  assert.equal(f.session.signals!.sensors!.lastAt, now, "dated by the server's clock");
  const late: SensorBatchBody = { sent_at: now + 1000, sensors: ALL, batches: [{ seq: 2, samples: [{ ...still, t: now - 3_600_000 } as never, { ...still, t: now + 1000 } as never] }] };
  notePhoneSensors(f.store, f.session.id, f.phone.device_credential_id, late, now + 1000);
  assert.ok(f.session.signals!.sensors!.recent.every((r) => r.at >= now - P.maxBackdateMs), "never earlier than allowed, never before what was seen");
});

test("missing telemetry from a phone that should send it is a signal, not a pass", () => {
  const t = Date.now();
  // Paired, present, consented, in the exam, and nothing arrives.
  const f = fixture();
  f.session.phoneSeenAt = t;
  triageTick(f.store, t);
  triageTick(f.store, t + P.firstMs - 1);
  assert.equal(episodes(f, "PHONE_SENSORS_UNAVAILABLE").length, 0);
  assert.equal(triageDue(f.store, t + P.firstMs + 1), true);
  triageTick(f.store, t + P.firstMs + 1);
  assert.equal(open(f, "PHONE_SENSORS_UNAVAILABLE")[0]?.details?.reason, "not_received");
  // Telemetry arrives: closed. Then it stops while the phone is still there.
  f.session.phoneSeenAt = t + P.firstMs + 2000;
  send(f, t + P.firstMs + 2000, [still]);
  assert.equal(open(f, "PHONE_SENSORS_UNAVAILABLE").length, 0);
  triageTick(f.store, t + P.firstMs + 2000 + P.staleMs - 1);
  assert.equal(open(f, "PHONE_SENSORS_UNAVAILABLE").length, 0);
  triageTick(f.store, t + P.firstMs + 2000 + P.staleMs + 1);
  const stopped = open(f, "PHONE_SENSORS_UNAVAILABLE")[0];
  assert.equal(stopped?.details?.reason, "stopped");
  assert.equal(stopped.startedAt, t + P.firstMs + 2000 + P.staleMs, "dated when it became overdue");

  // A phone that reports no usable sensor at all.
  const g = fixture();
  send(g, t, [{ motion: null, motion_var: null, rotation: null, tilt: null, proximity: null, light: null, magnetic: null }],
    { accelerometer: false, gyroscope: false, proximity: false, light: false, magnetometer: false });
  assert.equal(open(g, "PHONE_SENSORS_UNAVAILABLE")[0]?.details?.reason, "no_sensors");

  // A phone app that never shows the sensor notice (answered the current phone notices without it).
  const h = fixture(undefined, false);
  const answer = (id: string) => ({ notice_id: id, notice_sha256: noticeHash(notices().notices.find((n) => n.id === id)!.text.en), granted: true });
  recordConsent(h.store, h.session.id, h.phone.device_credential_id, { consents: [answer("phone.snapshot.v1"), answer("phone.live_video.v3")] }, t);
  h.session.phoneSeenAt = t;
  triageTick(h.store, t);
  triageTick(h.store, t + P.firstMs + 1);
  assert.equal(open(h, "PHONE_SENSORS_UNAVAILABLE")[0]?.details?.reason, "not_consented");

  // Not expected: phone lost or unpaired (their own signals), no phone yet, paused, or no phone evidence in the policy.
  const cases: [string, (x: F) => void][] = [
    ["lost", (x) => { x.session.phoneSeenAt = t; x.session.phoneLost = true; }],
    ["never polled", () => undefined],
    ["paused", (x) => { x.session.phoneSeenAt = t; x.session.desired = x.session.observed = "PAUSED"; }],
  ];
  for (const [name, prepare] of cases) {
    const x = fixture();
    prepare(x);
    triageTick(x.store, t);
    triageTick(x.store, t + P.firstMs * 3);
    assert.equal(episodes(x, "PHONE_SENSORS_UNAVAILABLE").length, 0, name);
  }
  const noPhone = fixture({ camera: true, screen: true, phone_evidence: false, media_transport: "livekit" });
  noPhone.session.phoneSeenAt = t;
  triageTick(noPhone.store, t);
  triageTick(noPhone.store, t + P.firstMs * 3);
  assert.equal(episodes(noPhone, "PHONE_SENSORS_UNAVAILABLE").length, 0, "no phone evidence in the policy");
});

test("the live tile shows the phone's sensor state", () => {
  const f = fixture();
  let t = stream(f, Date.now(), 5, still);
  assert.deepEqual(phoneSensorState(f.session).flags, []);
  t = stream(f, t, 10, { tilt: 70, magnetic: 400 });
  assert.deepEqual(phoneSensorState(f.session).flags.sort(), ["magnetic", "moved"]);
  const tile = f.store.snapshot(f.exam.id).sessions.find((s) => s.session_id === f.session.id)!;
  assert.deepEqual((tile.phone_sensors as { flags: string[] }).flags.sort(), ["magnetic", "moved"]);
  const pushed = f.store.deltas(f.exam.id, 0).filter((d) => (d.payload as { patch?: { phone_sensors?: unknown } })?.patch?.phone_sensors !== undefined
    || (d as { patch?: { phone_sensors?: unknown } }).patch?.phone_sensors !== undefined);
  assert.ok(pushed.length >= 1, "changes are pushed to the console as tile updates");
});

test("the candidate's export shows the sensor telemetry kept; the samples go when the session ends", async () => {
  const f = fixture();
  const t = stream(f, Date.now(), 10, still);
  const enrollment = f.store.enrollments.get(f.session.enrollmentId)!;
  const read = async () => JSON.parse(readZip((await buildCandidateExport(f.store, enrollment, false, undefined)).zip).get("phone_sensors.json")!.toString("utf8"));
  const exported = await read();
  assert.equal(exported[0].session_id, f.session.id);
  assert.equal(exported[0].recent.length, 10);
  assert.deepEqual(Object.keys(exported[0].recent[0]).sort(), ["at", "light", "magnetic", "motion", "motion_var", "proximity", "rotation", "tilt"]);
  f.session.desired = f.session.observed = "ENDED";
  triageTick(f.store, t + 1000);
  const after = await read();
  assert.equal(after[0].recent.length, 0, "data minimisation: no samples kept after the session ends");
  assert.equal(after[0].batches, 2, "the counts stay with the record");
});

// ---------------------------------------------------------------- HTTP

async function serve(f: F) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), f.store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, base: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}` };
}
const body = (seq: number, at = Date.now()) => JSON.stringify({ sent_at: at, sensors: ALL, batches: [{ seq, samples: [{ ...still, t: at }] }] });

test("phone-sensors: only this session's own phone may post; consent, policy and exam state are checked by the server", async () => {
  const f = fixture();
  const { server, base } = await serve(f);
  const url = (id = f.session.id) => `${base}/api/v1/sessions/${id}/phone-sensors`;
  const auth = (device: { refresh_token: string; device_credential_id: string }) =>
    ({ "content-type": "application/json", authorization: `Bearer ${device.refresh_token}`, "x-device-credential-id": device.device_credential_id });
  const post = (headers: Record<string, string>, payload = body(1), id?: string) => fetch(url(id), { method: "POST", headers, body: payload });
  try {
    assert.equal((await post({ "content-type": "application/json" })).status, 401, "no credential");
    assert.equal((await post({ ...auth(f.phone), authorization: "Bearer forged" })).status, 401, "forged");
    assert.equal((await post(auth(f.laptop))).status, 401, "the laptop is not the phone");
    assert.equal((await post(auth(f.other.phone))).status, 401, "another session's phone cannot post here");
    assert.equal((await post(auth(f.other.phone), body(1), randomUUID())).status, 401, "nor to an unknown session");
    assert.equal(f.session.signals?.sensors, undefined, "nothing stored");

    const ok = await post(auth(f.phone));
    assert.equal(ok.status, 200);
    const answer = await ok.json() as { accepted: number; last_seq: number; interval_s: number };
    assert.equal(answer.accepted, 1);
    assert.equal(answer.last_seq, 1);
    assert.ok(answer.interval_s >= 1);
    assert.equal((await post(auth(f.phone), body(2))).status, 429, "one request every two seconds at most");

    assert.equal((await post(auth(f.other.phone), "{\"sent_at\":1}", f.other.session.id)).status, 400, "validated");

    // Consent withdrawn for sensors: refused.
    const g = fixture(undefined, false);
    const g2 = await serve(g);
    try {
      const refused = await fetch(`${g2.base}/api/v1/sessions/${g.session.id}/phone-sensors`, { method: "POST", headers: auth(g.phone), body: body(1) });
      assert.equal(refused.status, 403);
      assert.equal((await refused.json()).code, "CONSENT_REQUIRED");
      // Ended: refused, nothing kept.
      grantConsent(g.store, g.session.id, g.phone.device_credential_id);
      g.session.desired = g.session.observed = "ENDED";
      assert.equal((await fetch(`${g2.base}/api/v1/sessions/${g.session.id}/phone-sensors`, { method: "POST", headers: auth(g.phone), body: body(1) })).status, 409);
      // The laptop reports the end before staff's state catches up: refused too.
      g.session.desired = "IN_EXAM";
      assert.equal((await fetch(`${g2.base}/api/v1/sessions/${g.session.id}/phone-sensors`, { method: "POST", headers: auth(g.phone), body: body(1) })).status, 409);
      assert.equal(g.session.signals?.sensors, undefined, "nothing kept from an ended session");
    } finally { g2.server.close(); }

    // phone-status tells the phone whether to send.
    const status = await (await fetch(`${base}/api/v1/sessions/${f.other.session.id}/phone-status`, { headers: auth(f.other.phone) })).json();
    assert.equal(status.sensors_enabled, true);
    assert.equal(status.consent.sensors, true);
    f.other.session.desired = f.other.session.observed = "PAUSED";
    assert.equal((await (await fetch(`${base}/api/v1/sessions/${f.other.session.id}/phone-status`, { headers: auth(f.other.phone) })).json()).sensors_enabled, false);
  } finally { server.close(); }
});
