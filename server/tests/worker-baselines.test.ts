import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Request } from "express";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { admitMutation } from "../src/admission.js";
import { captureStore } from "../src/db/checkpoint.js";
import { Keyring, KEY_ENV, KEY_PURPOSES } from "../src/keyring.js";
import { completeCheck, MIN_WINDOW_MS, redoCheck, startCheck } from "../src/prechecks.js";
import { runRetention } from "../src/retention.js";
import { Store } from "../src/store.js";
import { mintWorkerCredential } from "../src/triage.js";
import { tickDue } from "../src/worker.js";
import { baselinesDue, openBaseline, putBaseline, sealBaseline, sweepBaselines, type SealedBaseline } from "../src/worker-baselines.js";
import { readZip } from "../src/zip.js";
import { grantConsent } from "./helpers/consent.js";

// ---------------------------------------------------------------- fixtures

/** A normalised 128-d template as the worker sends it (float32 little endian, base64). */
function template(seed = 1) {
  const values = Array.from({ length: 128 }, (_, i) => Math.sin(seed * 31 + i));
  const norm = Math.hypot(...values);
  const bytes = Buffer.alloc(512);
  values.forEach((v, i) => bytes.writeFloatLE(v / norm, i * 4));
  return bytes.toString("base64");
}
const pose = { yaw: 2.5, pitch: -4, yaw_std: 3, pitch_std: 3, samples: 9 };
const png = async (shade = 90) => (await sharp({ create: { width: 160, height: 90, channels: 3, background: { r: shade, g: shade, b: shade } } })
  .grayscale().png().toBuffer()).toString("base64");

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "WB" + store.exams.size, "Baselines", { camera: true, phone_evidence: true, prechecks: true });
  store.importRoster(ctx, exam.id, [0, 1].map((i) => ({ student_external_id: `wb${i}`, display_name: `Candidate ${i}` })));
  store.openExam(ctx, exam.id);
  const sessions = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    grantConsent(store, laptop.session_id, laptop.device_credential_id); // #123
    // #129: placement references come from the phone's video, which needs its own notice.
    grantConsent(store, laptop.session_id, store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token).device_credential_id);
    return store.sessions.get(laptop.session_id)!;
  });
  const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  return { store, orgId, ctx, exam, sessions, staffHeaders };
}

/** Submit a laptop step so the worker may store the baseline derived from it. */
function submit(store: Store, session: Parameters<typeof startCheck>[1], step: "id_face" | "gaze_calibration") {
  const now = Date.now();
  // A full-length window (#114 enforces a minimum for gaze_calibration).
  startCheck(store, session, step, "laptop", now - (MIN_WINDOW_MS[step] ?? 0));
  completeCheck(store, session, step, "laptop", {}, undefined, now);
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const call = async (method: string, url: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : undefined };
  };
  return { base, call, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
const worker = (store: Store, exam: { id: string; orgId: string }) =>
  ({ authorization: `Bearer ${mintWorkerCredential(store, exam).credential}`, "content-type": "application/json" });

// ---------------------------------------------------------------- encryption

test("keyring: worker-baseline is its own purpose with a dedicated key and rotation", () => {
  assert.ok(KEY_PURPOSES.includes("worker-baseline"));
  assert.equal(KEY_ENV["worker-baseline"], "WORKER_BASELINE_KEY");
  const ring = Keyring.fromSecret("master-secret-for-the-keyring-tests-0001");
  const ids = new Set(KEY_PURPOSES.map((p) => ring.current(p).id));
  assert.equal(ids.size, KEY_PURPOSES.length, "every purpose derives a different key");
  const dedicated = Keyring.fromEnv({ SESSION_SECRET: "master-secret-for-the-keyring-tests-0001", WORKER_BASELINE_KEY: "b".repeat(40) });
  assert.notEqual(dedicated.current("worker-baseline").id, ring.current("worker-baseline").id);
  assert.equal(dedicated.current("worker").id, ring.current("worker").id, "other purposes are unaffected");
  assert.throws(() => loadConfig({ NODE_ENV: "test", WORKER_BASELINE_KEY: "short" }), /WORKER_BASELINE_KEY must be at least 32/);
});

test("sealing: AES-GCM bound to session and kind; no plaintext at rest; previous key still opens", () => {
  const f = fixture();
  const [a, b] = f.sessions;
  const data = template(3);
  const { sealed, sha256 } = sealBaseline(f.store, a.id, "identity_template", data);
  assert.match(sealed, /^wb1\.k[0-9a-f]{12}\.[^.]+\.[^.]+\.[^.]+$/);
  assert.ok(!sealed.includes(data.slice(8, 40)), "the template is not readable in the sealed form");
  const row: SealedBaseline = { kind: "identity_template", orgId: f.orgId, examId: f.exam.id, sealed, sha256, detectorVersion: "t", storedAt: 1 };
  assert.equal(openBaseline(f.store, a.id, row), data);
  assert.equal(openBaseline(f.store, b.id, row), undefined, "a ciphertext moved to another session does not open");
  assert.equal(openBaseline(f.store, a.id, { ...row, kind: "head_pose" }), undefined, "nor as another kind");
  const parts = sealed.split(".");
  const flipped = Buffer.from(parts[4], "base64");
  flipped[0] ^= 1;
  assert.equal(openBaseline(f.store, a.id, { ...row, sealed: [...parts.slice(0, 4), flipped.toString("base64")].join(".") }), undefined, "tampering is detected");
  // Rotation: the old key moves to WORKER_BASELINE_KEY_PREVIOUS and old rows still open.
  const old = "o".repeat(40);
  f.store.keyring = Keyring.fromEnv({ SESSION_SECRET: "s".repeat(40), WORKER_BASELINE_KEY: old });
  const before = sealBaseline(f.store, a.id, "head_pose", pose);
  f.store.keyring = Keyring.fromEnv({ SESSION_SECRET: "s".repeat(40), WORKER_BASELINE_KEY: "n".repeat(40), WORKER_BASELINE_KEY_PREVIOUS: old });
  assert.deepEqual(openBaseline(f.store, a.id, { ...row, kind: "head_pose", sealed: before.sealed }), pose);
  f.store.keyring = Keyring.fromEnv({ SESSION_SECRET: "s".repeat(40), WORKER_BASELINE_KEY: "n".repeat(40) });
  assert.equal(openBaseline(f.store, a.id, { ...row, kind: "head_pose", sealed: before.sealed }), undefined, "without the previous key it stays closed");
});

// ---------------------------------------------------------------- routes

test("routes: only this exam's worker credential; GET returns decrypted baselines, audited and not cached", async () => {
  const f = fixture();
  const [a, b] = f.sessions;
  const other = fixture();
  const { call, close } = await serve(f.store);
  const w = worker(f.store, f.exam);
  try {
    submit(f.store, a, "id_face");
    const put = { session_id: a.id, kind: "identity_template", data: template(), detector_version: "identity@0.1.0+sface" };
    for (const headers of [f.staffHeaders, worker(other.store, other.exam), { "content-type": "application/json" }, { ...w, authorization: "Bearer forged" }]) {
      assert.equal((await call("PUT", `/exams/${f.exam.id}/worker/baselines`, headers, put)).status, 401);
      assert.equal((await call("GET", `/exams/${f.exam.id}/worker/baselines?session_id=${a.id}`, headers)).status, 401);
    }
    assert.equal(f.store.workerBaselines.size, 0, "refused requests store nothing");
    const stored = await call("PUT", `/exams/${f.exam.id}/worker/baselines`, w, put);
    assert.equal(stored.status, 200);
    assert.equal(stored.headers.get("cache-control"), "no-store");
    assert.ok(!stored.text.includes(put.data.slice(0, 40)), "the answer does not echo the template");
    const audit = f.store.audit.find((r) => r.action === "worker.baseline_stored")!;
    assert.ok(audit && !JSON.stringify(audit).includes(put.data.slice(0, 40)), "audited without the content");

    const got = await call("GET", `/exams/${f.exam.id}/worker/baselines?session_id=${a.id}`, w);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("cache-control"), "no-store");
    assert.equal(got.body.baselines.length, 1);
    assert.equal(got.body.baselines[0].kind, "identity_template");
    assert.equal(got.body.baselines[0].data, put.data);
    assert.equal(got.body.baselines[0].attempt, 1);
    assert.ok(f.store.audit.some((r) => r.action === "worker.baselines_read" && (r.payload as { session_id: string }).session_id === a.id));
    assert.deepEqual((await call("GET", `/exams/${f.exam.id}/worker/baselines?session_id=${b.id}`, w)).body.baselines, []);
    assert.equal((await call("GET", `/exams/${f.exam.id}/worker/baselines?session_id=${other.sessions[0].id}`, w)).status, 404);
    assert.equal((await call("GET", `/exams/${f.exam.id}/worker/baselines?session_id=nope`, w)).status, 400);

    // The worker state lists which kinds the control plane holds, so a restarted worker knows what to fetch.
    const state = await call("GET", `/exams/${f.exam.id}/worker/state`, w);
    const rows = Object.fromEntries(state.body.sessions.map((s: { session_id: string; baselines: string[] }) => [s.session_id, s.baselines]));
    assert.deepEqual(rows[a.id], ["identity_template"]);
    assert.deepEqual(rows[b.id], []);

    // The write-queue gate admits the PUT only with this exam's worker credential.
    const admit = admitMutation(f.store, { workerService: (auth, examId) => !!auth && auth === w.authorization && examId === f.exam.id });
    const req = (headers: Record<string, string>) => ({ path: `/api/v1/exams/${f.exam.id}/worker/baselines`, method: "PUT", headers,
      get: (n: string) => headers[n.toLowerCase()], socket: {}, params: {}, body: put } as unknown as Request);
    assert.deepEqual(admit(req(w)), { lane: "normal" });
    assert.equal((admit(req(f.staffHeaders)) as { status: number }).status, 401);
  } finally { await close(); }
});

test("validation: template must be 128 normalised floats; pose angles bounded; reference must be a small PNG", async () => {
  const f = fixture();
  const [a] = f.sessions;
  submit(f.store, a, "id_face");
  submit(f.store, a, "gaze_calibration");
  const { call, close } = await serve(f.store);
  const w = worker(f.store, f.exam);
  const put = (body: Record<string, unknown>) => call("PUT", `/exams/${f.exam.id}/worker/baselines`, w, { session_id: a.id, detector_version: "v1", ...body });
  try {
    const unnormalised = Buffer.alloc(512);
    for (let i = 0; i < 128; i++) unnormalised.writeFloatLE(1, i * 4);
    const nan = Buffer.from(template(), "base64");
    nan.writeFloatLE(Number.NaN, 0);
    for (const data of [Buffer.alloc(508).toString("base64"), unnormalised.toString("base64"), nan.toString("base64"), "not base64!", 42]) {
      assert.equal((await put({ kind: "identity_template", data })).status, 400, `template ${String(data).slice(0, 12)}`);
    }
    for (const data of [{ ...pose, yaw: 400 }, { ...pose, yaw_std: 0 }, { ...pose, extra: 1 }, { yaw: 1 }]) {
      assert.equal((await put({ kind: "head_pose", data })).status, 400);
    }
    const jpegLike = Buffer.from("not a png at all").toString("base64");
    for (const data of [{ png_base64: jpegLike, frame_width: 640, ignore_box: null },
      { png_base64: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(70_000)]).toString("base64"), frame_width: 640, ignore_box: null },
      { png_base64: await png(), frame_width: 4, ignore_box: null }, { png_base64: await png(), frame_width: 640, ignore_box: [1, 2, 3] }]) {
      assert.equal((await put({ kind: "placement_reference", data, accepted_at: 0 })).status, 400);
    }
    assert.equal((await put({ kind: "face_print", data: "x" })).status, 400, "unknown kinds are refused");
    assert.equal(f.store.workerBaselines.size, 0);
    assert.equal((await put({ kind: "head_pose", data: pose })).status, 200);
    assert.equal((await put({ kind: "placement_reference", data: { png_base64: await png(), frame_width: 640, ignore_box: [500, 10, 630, 60] }, accepted_at: 0 })).status, 200);
  } finally { await close(); }
});

test("rules: a baseline needs its submitted check; fixed once the exam started; one placement reference per acceptance", () => {
  const f = fixture();
  const [a] = f.sessions;
  const id = (data = template()) => putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "identity_template", data, detector_version: "v" });
  const ref = async (acceptedAt: number) => putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "placement_reference",
    data: { png_base64: await png(), frame_width: 640, ignore_box: null }, accepted_at: acceptedAt, detector_version: "v" });
  assert.throws(() => id(), /id_face check has not been submitted/);
  assert.throws(() => putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "head_pose", data: pose, detector_version: "v" }), /gaze_calibration/);
  startCheck(f.store, a, "id_face", "laptop");
  assert.throws(() => id(), /has not been submitted/, "an open window is not enough");
  completeCheck(f.store, a, "id_face", "laptop", {}, undefined);
  id(template(1));
  id(template(2)); // before the exam a later template replaces the earlier one
  assert.equal(openBaseline(f.store, a.id, f.store.workerBaselines.get(a.id)!.identity_template!), template(2));
  a.desired = "IN_EXAM"; a.observed = "IN_EXAM";
  assert.throws(() => id(template(3)), /can no longer be replaced/);
  assert.equal(openBaseline(f.store, a.id, f.store.workerBaselines.get(a.id)!.identity_template!), template(2));
  assert.throws(() => putBaseline(f.store, randomUUID(), { session_id: a.id, kind: "head_pose", data: pose, detector_version: "v" }), /not found/);
  return (async () => {
    await ref(0);
    await assert.rejects(ref(0), /already stored/);
    await assert.rejects(ref(5), /earlier placement/);
    a.placementAcceptedAt = 5;
    await assert.rejects(ref(0), /earlier placement/);
    await ref(5);
    assert.equal(f.store.workerBaselines.get(a.id)!.placement_reference!.acceptedAt, 5);
    a.desired = "ENDED";
    assert.throws(() => id(), /session is closed/);
  })();
});

test("never in the console: staff views, the console stream and the checkpoint carry no baseline content", async () => {
  const f = fixture();
  const [a] = f.sessions;
  submit(f.store, a, "id_face");
  submit(f.store, a, "gaze_calibration");
  const data = template(7);
  const reference = await png(120);
  putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "identity_template", data, detector_version: "v" });
  putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "placement_reference", data: { png_base64: reference, frame_width: 640, ignore_box: null }, accepted_at: 0, detector_version: "v" });
  const { call, close } = await serve(f.store);
  try {
    const needles = [data.slice(0, 32), reference.slice(20, 52), "identity_template", "placement_reference", "wb1."];
    for (const url of [`/exams/${f.exam.id}/checks`, `/exams/${f.exam.id}/live-desk`, `/exams/${f.exam.id}/sessions`, `/sessions/${a.id}`, `/exams/${f.exam.id}/queue`]) {
      const got = await call("GET", url, f.staffHeaders);
      for (const needle of needles) assert.ok(!got.text.includes(needle), `${url} (${got.status}) must not include ${needle}`);
    }
    const stream = JSON.stringify(f.store.examStream);
    for (const needle of needles.slice(0, 2)) assert.ok(!stream.includes(needle), "console stream");
    const checkpoint = JSON.stringify(captureStore(f.store));
    assert.ok(checkpoint.includes("wb1."), "the checkpoint keeps the sealed form");
    assert.ok(!checkpoint.includes(data.slice(0, 32)) && !checkpoint.includes(reference.slice(20, 52)), "never the plaintext");
  } finally { await close(); }
});

// ---------------------------------------------------------------- lifetime

test("lifetime: a redo drops the step's baseline; ended sessions and closed exams are swept by the server tick", () => {
  const f = fixture();
  const [a, b] = f.sessions;
  for (const s of [a, b]) {
    submit(f.store, s, "id_face");
    submit(f.store, s, "gaze_calibration");
    putBaseline(f.store, f.exam.id, { session_id: s.id, kind: "identity_template", data: template(), detector_version: "v" });
    putBaseline(f.store, f.exam.id, { session_id: s.id, kind: "head_pose", data: pose, detector_version: "v" });
  }
  // gaze_calibration passed on submit; a redo of id_face (needs review after the worker never answered) drops the template only.
  f.store.sessions.get(a.id)!.checks!.id_face!.state = "needs_review";
  redoCheck(f.store, f.ctx, a, "id_face", "Hold the card closer.");
  assert.deepEqual(Object.keys(f.store.workerBaselines.get(a.id)!), ["head_pose"]);
  redoCheck(f.store, f.ctx, a, "gaze_calibration", "Again.");
  assert.equal(f.store.workerBaselines.has(a.id), false);

  assert.equal(baselinesDue(f.store), false);
  b.desired = "ENDED";
  assert.equal(baselinesDue(f.store), true);
  assert.equal(tickDue(f.store), true, "an ended session's baselines make the server tick due");
  assert.equal(sweepBaselines(f.store), 2);
  assert.equal(f.store.workerBaselines.size, 0);
  const audit = f.store.audit.filter((r) => r.action === "worker.baselines_deleted");
  assert.equal(audit.length, 1);
  assert.deepEqual((audit[0].payload as { session_ids: string[] }).session_ids, [b.id]);

  const g = fixture();
  const [c] = g.sessions;
  submit(g.store, c, "id_face");
  putBaseline(g.store, g.exam.id, { session_id: c.id, kind: "identity_template", data: template(), detector_version: "v" });
  g.store.closeExam(g.ctx, g.exam.id, true);
  assert.equal(baselinesDue(g.store), true);
  sweepBaselines(g.store);
  assert.equal(g.store.workerBaselines.size, 0, "a closed exam keeps no baselines");
});

test("retention job: deletes leftover baselines of closed exams and counts them in the run", async () => {
  const f = fixture();
  const [a] = f.sessions;
  submit(f.store, a, "id_face");
  putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "identity_template", data: template(), detector_version: "v" });
  const live = await runRetention(f.store);
  assert.equal(live.worker_baselines, 0, "an open exam's active session keeps its baseline");
  assert.equal(f.store.workerBaselines.size, 1);
  for (const s of f.sessions) { s.desired = "ENDED"; s.observed = "ENDED"; }
  f.store.closeExam(f.ctx, f.exam.id);
  const run = await runRetention(f.store);
  assert.equal(run.worker_baselines, 1);
  assert.equal(f.store.workerBaselines.size, 0);
});

test("data rights: the export lists the baselines with their content; erasure deletes them and says how many", async () => {
  const f = fixture();
  const [a, b] = f.sessions;
  submit(f.store, a, "id_face");
  submit(f.store, a, "gaze_calibration");
  submit(f.store, b, "id_face");
  const data = template(5);
  putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "identity_template", data, detector_version: "identity@1" });
  putBaseline(f.store, f.exam.id, { session_id: a.id, kind: "head_pose", data: pose, detector_version: "pose@1" });
  putBaseline(f.store, f.exam.id, { session_id: b.id, kind: "identity_template", data: template(6), detector_version: "identity@1" });
  const enrollment = f.store.enrollments.get(a.enrollmentId)!;
  const { base, close } = await serve(f.store);
  try {
    const zip = readZip(Buffer.from(await (await fetch(`${base}/enrollments/${enrollment.id}/export`, { method: "POST", headers: f.staffHeaders, body: "{}" })).arrayBuffer()));
    const rows = JSON.parse(zip.get("worker_baselines.json")!.toString());
    assert.deepEqual(rows.map((r: { kind: string }) => r.kind).sort(), ["head_pose", "identity_template"], "only this candidate's sessions");
    const id = rows.find((r: { kind: string }) => r.kind === "identity_template");
    assert.equal(id.content.float32_le_base64, data);
    assert.equal(id.detector_version, "identity@1");
    assert.match(id.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(rows.find((r: { kind: string }) => r.kind === "head_pose").content, pose);

    a.desired = "ENDED"; a.observed = "ENDED";
    const preview = await (await fetch(`${base}/enrollments/${enrollment.id}/erasure/preview`, { method: "POST", headers: f.staffHeaders,
      body: JSON.stringify({ reason: "verified_request", request_ref: "REQ-1" }) })).json() as { token: string; summary: { worker_baselines: number } };
    assert.equal(preview.summary.worker_baselines, 2);
    const confirm = await (await fetch(`${base}/enrollments/${enrollment.id}/erasure/confirm`, { method: "POST", headers: f.staffHeaders,
      body: JSON.stringify({ token: preview.token }) })).json() as { counts: { worker_baselines: number } };
    assert.equal(confirm.counts.worker_baselines, 2);
    assert.equal(f.store.workerBaselines.has(a.id), false);
    assert.equal(f.store.workerBaselines.has(b.id), true, "another candidate's baseline is untouched");
  } finally { await close(); }
});

// ---------------------------------------------------------------- PostgreSQL

test("PostgreSQL: baselines survive a control-plane restart (sealed inside the checkpoint) and a sweep is durable", async (t) => {
  if (!process.env.TEST_DATABASE_URL) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const { DurableStore } = await import("../src/db/checkpoint.js");
  const { runMigrations } = await import("../src/db/migrate.js");
  const { readBaselines } = await import("../src/worker-baselines.js");
  const { default: pg } = await import("pg");
  const url = process.env.TEST_DATABASE_URL;
  await runMigrations(url);
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  const open = async () => {
    for (let attempt = 0; ; attempt++) {
      const store = new Store("test-pepper");
      const durable = new DurableStore(store, url, "test-encryption-key");
      try { await durable.initialize(); return { store, durable }; } catch (error) {
        if (attempt > 150 || !/Another control-plane/.test(String(error))) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  };
  let { store, durable } = await open();
  const data = template(11);
  const desk = { png_base64: await png(70), frame_width: 640, ignore_box: [500, 10, 630, 60] as [number, number, number, number] };
  const roomView = { png_base64: await png(170), frame_width: 640, ignore_box: null };
  try {
    const { sessionId, examId } = await durable.run(async () => {
      const seeded = store.seedDev();
      const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
      const exam = store.createExam(ctx, `WBDB-${Date.now().toString(36)}`, "Baselines DB", { camera: true, prechecks: { required: ["id_face", "gaze_calibration"] } });
      store.importRoster(ctx, exam.id, [{ student_external_id: "wbdb-1", display_name: "Candidate" }]);
      store.openExam(ctx, exam.id);
      const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
      const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-wbdb");
      grantConsent(store, laptop.session_id, laptop.device_credential_id); // #123
      // #129: placement references come from the phone's video, which needs its own notice.
      grantConsent(store, laptop.session_id, store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token).device_credential_id);
      const session = store.sessions.get(laptop.session_id)!;
      submit(store, session, "id_face");
      submit(store, session, "gaze_calibration");
      putBaseline(store, exam.id, { session_id: session.id, kind: "identity_template", data, detector_version: "identity@1" });
      putBaseline(store, exam.id, { session_id: session.id, kind: "head_pose", data: pose, detector_version: "pose@1" });
      // #115: each phone camera keeps its own placement reference.
      putBaseline(store, exam.id, { session_id: session.id, kind: "placement_reference", data: desk, accepted_at: 0, detector_version: "placement@1" });
      putBaseline(store, exam.id, { session_id: session.id, kind: "placement_reference", camera: "front", data: roomView, accepted_at: 0, detector_version: "placement@1" });
      return { sessionId: session.id, examId: exam.id };
    });
    // The checkpoint row, once opened with the checkpoint key, still holds only the sealed form.
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      // The checkpoint is one sealed row per entity (#91): open the baseline rows.
      const { readRows } = await import("../src/db/incremental.js");
      const { Keyring } = await import("../src/keyring.js");
      const { rows } = await readRows(client, Keyring.fromSecret("test-encryption-key"));
      const opened = rows.filter((row) => row.collection === "workerBaselines").map((row) => row.json).join(" ");
      assert.ok(opened.length > 0, "the baselines are in the checkpoint");
      assert.ok(opened.includes("wb1.") && !opened.includes(data.slice(0, 32)), "a checkpoint key alone does not reveal the template");
    } finally { await client.end(); }

    // Restart: a new control-plane process serves the same baselines to the (re)joining worker.
    await durable.close();
    ({ store, durable } = await open());
    const restored = readBaselines(store, sessionId);
    assert.deepEqual(restored.unreadable, []);
    assert.deepEqual(restored.baselines.map((b) => [b.kind, b.camera, b.data]),
      [["identity_template", undefined, data], ["head_pose", undefined, pose], ["placement_reference", "back", desk], ["placement_reference", "front", roomView]]);

    // The session ends: the server tick deletes the baselines, and that survives another restart.
    await durable.run(() => {
      const session = store.sessions.get(sessionId)!;
      session.desired = "ENDED"; session.observed = "ENDED";
      assert.equal(sweepBaselines(store), 4);
    });
    await durable.close();
    ({ store, durable } = await open());
    assert.equal(store.workerBaselines.has(sessionId), false);
    assert.ok(store.exams.has(examId));
  } finally {
    await durable.close();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
  }
});
