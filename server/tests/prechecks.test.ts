import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import type { Request } from "express";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import { admitMutation } from "../src/admission.js";
import { mintWorkerCredential } from "../src/triage.js";
import { checkRecord, checksDue, checksTick, MIN_WINDOW_MS, requiredSteps, WORKER_VERDICT_TIMEOUT_MS } from "../src/prechecks.js";
import { policySchema } from "../src/validation.js";
import { tickDue } from "../src/worker.js";
import { grantConsent } from "./helpers/consent.js";

const FULL = { camera: true, screen: true, microphone: true, phone_evidence: true, audio_beacon: true, prechecks: true };

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" } };
}

function fixture(policy: Record<string, unknown> = FULL, candidates = 2) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "PRE", "Prechecks", policy);
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: `c${i}`, display_name: `Candidate ${i + 1}` })));
  store.openExam(ctx, exam.id);
  const candidatesOut = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    // #123: the recorded checks need the candidate's answers to the device notices.
    grantConsent(store, session.id, laptop.device_credential_id);
    grantConsent(store, session.id, phone.device_credential_id);
    const device = (cred: { refresh_token: string; device_credential_id: string }) =>
      ({ authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id, "content-type": "application/json" });
    return { session, laptop: device(laptop), phone: device(phone) };
  });
  const invigilator = addStaff(store, orgId, "invig", ["invigilator"]);
  const unassigned = addStaff(store, orgId, "other", ["invigilator"]);
  const reviewer = addStaff(store, orgId, "rev", ["reviewer"]);
  store.assignStaff(ctx, exam.id, invigilator.id, "invigilator");
  store.assignStaff(ctx, exam.id, reviewer.id, "reviewer");
  const adminHeaders = { cookie: `pp_session=${admin.raw}`, "x-csrf-token": admin.csrf, "content-type": "application/json" };
  return { store, orgId, ctx, exam, candidates: candidatesOut, invigilator, unassigned, reviewer, adminHeaders };
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const call = async (method: string, url: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  return { base, call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const jpeg = async () => (await sharp({ create: { width: 32, height: 24, channels: 3, background: "white" } }).jpeg().toBuffer()).toString("base64");
const workerHeaders = (store: Store, exam: { id: string; orgId: string }) =>
  ({ authorization: `Bearer ${mintWorkerCredential(store, exam).credential}`, "content-type": "application/json" });
const types = (store: Store, sessionId: string) => (store.sessions.get(sessionId)!.timeline ?? []).map((e) => e.event_type).filter((t) => t.startsWith("CHECK_"));

// ---------------------------------------------------------------- policy

test("policy: absent or true uses the secure defaults for the exam's devices (#118); a list is taken as given; false turns them off", () => {
  const absent = fixture({ camera: true }, 1);
  assert.deepEqual(requiredSteps(absent.store, absent.exam.id), ["id_face", "gaze_calibration"], "no prechecks key: the secure default, not none");
  const full = fixture(FULL, 1);
  // beacon_sync is not a default step until a phone microphone hears the beacon (#118).
  assert.deepEqual(requiredSteps(full.store, full.exam.id), ["pair_phone", "id_face", "room_scan", "desk_sweep", "ear_check", "placement", "gaze_calibration", "voice_sample"]);
  const laptopOnly = fixture({ camera: true, prechecks: true }, 1);
  assert.deepEqual(requiredSteps(laptopOnly.store, laptopOnly.exam.id), ["id_face", "gaze_calibration"], "no phone, no microphone, no beacon");
  const listed = fixture({ camera: true, phone_evidence: true, prechecks: { required: ["placement", "id_face"] } }, 1);
  assert.deepEqual(requiredSteps(listed.store, listed.exam.id), ["id_face", "placement"]);
  const off = fixture({ camera: true, prechecks: { enabled: false } }, 1);
  assert.deepEqual(requiredSteps(off.store, off.exam.id), []);
  const disabled = fixture({ camera: true, prechecks: false }, 1);
  assert.deepEqual(requiredSteps(disabled.store, disabled.exam.id), []);
  assert.equal(policySchema.safeParse({ prechecks: { required: ["selfie"] } }).success, false);
  assert.equal(policySchema.safeParse({ prechecks: { required: ["id_face", "id_face"] } }).success, false);
  assert.equal(policySchema.safeParse({ prechecks: { required: ["id_face"], extra: 1 } }).success, false);
  assert.equal(policySchema.safeParse({ prechecks: { required: ["id_face"] } }).success, true);
});

// ---------------------------------------------------------------- device routes and auth

test("devices: contract shape; phone and laptop only start their own steps; other credentials are refused", async () => {
  const f = fixture();
  const [a, b] = f.candidates;
  const other = fixture();
  const { call, close } = await serve(f.store);
  try {
    const view = await call("GET", `/sessions/${a.session.id}/checks`, a.phone);
    assert.equal(view.status, 200);
    assert.equal(view.body.ready, false);
    assert.equal(view.body.steps.length, 9);
    assert.deepEqual(Object.keys(view.body.steps[0]).sort(), ["attempt", "instructions", "performed_on", "required", "state", "step"]);
    assert.deepEqual(view.body.steps.map((s: { performed_on: string }) => s.performed_on),
      ["phone", "laptop", "phone", "phone", "phone", "phone", "laptop", "laptop", "laptop"]);
    assert.deepEqual((await call("GET", `/desktop/${a.session.id}/checks`, a.laptop)).body, view.body);

    // Wrong device kind for the path: the credential itself is refused.
    assert.equal((await call("GET", `/sessions/${a.session.id}/checks`, a.laptop)).status, 401);
    assert.equal((await call("GET", `/desktop/${a.session.id}/checks`, a.phone)).status, 401);
    // Right kind, wrong step: phone cannot do laptop steps and vice versa.
    const wrong = await call("POST", `/sessions/${a.session.id}/checks/id_face/start`, a.phone);
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.code, "WRONG_DEVICE");
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/room_scan/start`, a.laptop)).body.code, "WRONG_DEVICE");
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/beacon_sync/start`, a.laptop)).status, 409);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/selfie/start`, a.phone)).status, 404);
    // Another candidate's or another tenant's credential.
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, b.phone)).status, 401);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, other.candidates[0].phone)).status, 401);
    assert.equal((await call("GET", `/sessions/${randomUUID()}/checks`, a.phone)).status, 401);
    // Staff cookies are not a device credential.
    assert.equal((await call("GET", `/sessions/${a.session.id}/checks`, f.adminHeaders)).status, 401);
    assert.equal(types(f.store, a.session.id).length, 0, "refused requests change nothing");

    // The write-queue gate admits only a valid device credential on the device check paths.
    const admit = admitMutation(f.store);
    const req = (p: string, headers: Record<string, string>) => ({ path: p, method: "POST", headers, get: (n: string) => headers[n.toLowerCase()], socket: {} } as unknown as Request);
    assert.deepEqual(admit(req(`/api/v1/sessions/${a.session.id}/checks/room_scan/start`, a.phone)), { lane: "normal" });
    assert.deepEqual(admit(req(`/api/v1/desktop/${a.session.id}/checks/id_face/complete`, a.laptop)), { lane: "normal" });
    assert.equal((admit(req(`/api/v1/sessions/${a.session.id}/checks/room_scan/start`, { ...a.phone, authorization: "Bearer forged" })) as { status: number }).status, 401);
  } finally { await close(); }
});

// ---------------------------------------------------------------- transitions

test("transitions: window steps wait for the worker, staff steps need review, server times are the evidence window", async () => {
  const f = fixture();
  const [a] = f.candidates;
  const { call, close } = await serve(f.store);
  try {
    const before = Date.now();
    const started = await call("POST", `/desktop/${a.session.id}/checks/gaze_calibration/start`, a.laptop);
    assert.equal(started.status, 200);
    assert.equal(started.body.state, "in_progress");
    assert.ok(started.body.started_at >= before);
    // Retried start keeps the same window.
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/gaze_calibration/start`, a.laptop)).body.started_at, started.body.started_at);
    // The dots take about 9 s: open the window long enough (#114 minimum window).
    checkRecord(a.session, "gaze_calibration").startedAt! -= MIN_WINDOW_MS.gaze_calibration!;
    const done = await call("POST", `/desktop/${a.session.id}/checks/gaze_calibration/complete`, a.laptop, { ended_at: 1 });
    // #118: a long enough window is not evidence by itself; the worker must see a face and head movement in it.
    assert.deepEqual(done.body, { step: "gaze_calibration", state: "submitted" });
    const record = (a.session as { checks?: Record<string, { endedAt?: number; clientEndedAt?: number }> }).checks!.gaze_calibration;
    assert.ok(record.endedAt! >= started.body.started_at, "the client time is only a hint");
    assert.equal(record.clientEndedAt, 1);
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/gaze_calibration/complete`, a.laptop)).status, 409);
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/gaze_calibration/start`, a.laptop)).status, 409, "a submitted step cannot restart");

    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/desk_sweep/complete`, a.phone)).status, 409, "complete needs start");
    await call("POST", `/sessions/${a.session.id}/checks/desk_sweep/start`, a.phone);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/desk_sweep/complete`, a.phone, { still_base64: await jpeg() })).status, 400, "no photo for this step");
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/desk_sweep/complete`, a.phone, { notes: "x".repeat(501) })).status, 400);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/desk_sweep/complete`, a.phone, { notes: "lamp on desk" })).body.state, "needs_review");
    assert.deepEqual(types(f.store, a.session.id), ["CHECK_STARTED", "CHECK_SUBMITTED", "CHECK_STARTED", "CHECK_SUBMITTED", "CHECK_NEEDS_REVIEW"]);
    const view = (await call("GET", `/sessions/${a.session.id}/checks`, a.phone)).body;
    assert.equal(view.steps.find((s: { step: string }) => s.step === "desk_sweep").message, "An invigilator will look at this.");
    // Notes are kept but never in the timeline or audit.
    assert.ok(!JSON.stringify(a.session.timeline).includes("lamp on desk"));
    assert.ok(!JSON.stringify(f.store.audit).includes("lamp on desk"));
  } finally { await close(); }
});

test("cancel: an abandoned window goes back to pending (same attempt) and the next start opens a fresh window", async () => {
  const f = fixture();
  const [a, b] = f.candidates;
  const { call, close } = await serve(f.store);
  try {
    const first = await call("POST", `/desktop/${a.session.id}/checks/voice_sample/start`, a.laptop);
    assert.equal(first.body.state, "in_progress");
    // The worker sees the open window; once cancelled it must not (no verdict for an abandoned window).
    const { workerChecks } = await import("../src/prechecks.js");
    assert.equal(workerChecks(a.session).length, 1);
    checkRecord(a.session, "voice_sample").startedAt! -= 60_000; // the candidate left the step a minute ago
    // A recording of the abandoned window (check clip) is discarded, and its planning mark cleared.
    const job = (id: string, status: string) => ({ id, sessionId: a.session.id, reason: "check", step: "voice_sample", attempt: 1, status, itemIds: [] as string[] });
    f.store.clips.jobs["c-running"] = { ...job("c-running", "recording"), egressId: "EG_1" } as never;
    f.store.clips.jobs["c-queued"] = job("c-queued", "requested") as never;
    f.store.clips.jobs["c-other"] = { ...job("c-other", "recording"), step: "id_face" } as never;
    f.store.clips.planned[`check:${a.session.id}:voice_sample:1:TR_1`] = Date.now();
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/voice_sample/cancel`, a.laptop, { reason: "x".repeat(201) })).status, 400, "reason at most 200 chars");
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/voice_sample/cancel`, a.laptop, { other: 1 })).status, 400, "unknown fields refused");
    const cancelled = await call("POST", `/desktop/${a.session.id}/checks/voice_sample/cancel`, a.laptop, { reason: "left the step" });
    assert.deepEqual(cancelled.body, { step: "voice_sample", state: "pending", attempt: 1 });
    assert.equal(workerChecks(a.session).length, 0);
    assert.equal((f.store.clips.jobs["c-running"] as { status: string; purge?: boolean }).status, "cancelled");
    assert.equal((f.store.clips.jobs["c-running"] as { purge?: boolean }).purge, true);
    assert.equal(f.store.clips.jobs["c-queued"], undefined, "a recording not started yet is dropped");
    assert.equal((f.store.clips.jobs["c-other"] as { status: string }).status, "recording", "other steps keep recording");
    assert.deepEqual(Object.keys(f.store.clips.planned).filter((k) => k.startsWith(`check:${a.session.id}:voice_sample:`)), []);
    delete f.store.clips.jobs["c-other"];
    const event = (f.store.sessions.get(a.session.id)!.timeline ?? []).find((e) => e.event_type === "CHECK_CANCELLED") as unknown as Record<string, unknown> | undefined;
    assert.match(JSON.stringify(event), /left the step/); assert.match(JSON.stringify(event), /"clips_discarded":2/);
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/voice_sample/complete`, a.laptop)).status, 409, "a cancelled window cannot be completed");
    // Idempotent: a second cancel (a retried request) changes nothing.
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/voice_sample/cancel`, a.laptop)).body.state, "pending");
    const before = Date.now();
    const second = await call("POST", `/desktop/${a.session.id}/checks/voice_sample/start`, a.laptop);
    assert.equal(second.body.state, "in_progress");
    assert.ok(second.body.started_at >= before, "a fresh window, not the abandoned one");
    assert.equal(checkRecord(a.session, "voice_sample").attempt, 1, "an abandoned window is not an attempt");
    assert.deepEqual(types(f.store, a.session.id), ["CHECK_STARTED", "CHECK_CANCELLED", "CHECK_STARTED"]);

    // The phone has the same route for its own steps (finding 5: Cancel/Back on the phone).
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, a.phone);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/room_scan/cancel`, a.phone)).body.state, "pending");
    // Only the device that does the step, only the session's own credential.
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/id_face/cancel`, a.phone)).status, 403);
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/room_scan/cancel`, a.laptop)).status, 403);
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/voice_sample/cancel`, b.laptop)).status, 401);
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/nonsense/cancel`, a.laptop)).status, 404);
    // A submitted step cannot be cancelled (it waits for its verdict): 409, the step is left as it is.
    checkRecord(a.session, "voice_sample").startedAt! -= MIN_WINDOW_MS.voice_sample!;
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/voice_sample/complete`, a.laptop)).body.state, "submitted");
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/voice_sample/cancel`, a.laptop)).status, 409);
    assert.equal(checkRecord(a.session, "voice_sample").state, "submitted");
  } finally { await close(); }
});

test("pair_phone: verified by the server (paired phone; on LiveKit its camera must be live)", async () => {
  const f = fixture({ ...FULL, media_transport: "livekit" }, 1);
  const [a] = f.candidates;
  const { call, close } = await serve(f.store);
  try {
    await call("POST", `/sessions/${a.session.id}/checks/pair_phone/start`, a.phone);
    const failed = await call("POST", `/sessions/${a.session.id}/checks/pair_phone/complete`, a.phone);
    assert.equal(failed.body.state, "failed");
    a.session.media = { streams: { "phone:camera": { live: true, at: Date.now() } }, seen: [] };
    const retry = await call("POST", `/sessions/${a.session.id}/checks/pair_phone/start`, a.phone);
    assert.equal(retry.body.state, "in_progress");
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/pair_phone/complete`, a.phone)).body.state, "passed");
    const view = (await call("GET", `/sessions/${a.session.id}/checks`, a.phone)).body;
    assert.equal(view.steps[0].attempt, 2);
  } finally { await close(); }
});

test("stills: stored encrypted with quota, never as a live thumbnail; worker verdicts move submitted steps; attempts cap at 3", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "phone-proctor-checks-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = directory;
  const f = fixture();
  const [a, b] = f.candidates;
  const { base, call, close } = await serve(f.store);
  // Bound to the step's current attempt and window unless the test says otherwise (#114).
  const bound = (step: unknown) => { const r = checkRecord(a.session, String(step) as never); return { attempt: r.attempt, started_at: r.startedAt ?? 0 }; };
  const verdict = (body: Record<string, unknown>, exam = f.exam) => call("POST", `/exams/${exam.id}/worker/check-results`, workerHeaders(f.store, exam),
    { session_id: a.session.id, reasons: [], detector_version: "prechecks@1", ...bound(body.step), ...body });
  try {
    await call("POST", `/desktop/${a.session.id}/checks/id_face/start`, a.laptop);
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/id_face/complete`, a.laptop, { still_base64: "bm90IGEganBlZw==" })).status, 400);
    assert.equal(f.store.media.size, 0, "a refused photo leaves nothing behind");
    const done = await call("POST", `/desktop/${a.session.id}/checks/id_face/complete`, a.laptop, { still_base64: await jpeg() });
    assert.deepEqual(done.body, { step: "id_face", state: "submitted" });
    const asset = [...f.store.media.values()][0];
    assert.equal(asset.status, "verified");
    assert.equal(f.store.signedThumbnail(f.ctx, a.session.id).available, false, "an ID photo is never the tile thumbnail");
    assert.equal(f.store.snapshot(f.exam.id).sessions.find((s) => s.session_id === a.session.id)!.thumbnail_available, false);

    // The worker sees the window, then answers.
    const state = await call("GET", `/exams/${f.exam.id}/worker/state`, workerHeaders(f.store, f.exam));
    const row = state.body.sessions.find((s: { session_id: string }) => s.session_id === a.session.id);
    assert.equal(row.checks[0].step, "id_face");
    assert.equal(row.checks[0].state, "submitted");
    assert.ok(row.checks[0].ended_at >= row.checks[0].started_at);

    // Worker auth: another exam's credential, no credential, staff cookies.
    const other = fixture();
    assert.equal((await call("POST", `/exams/${f.exam.id}/worker/check-results`, workerHeaders(other.store, other.exam), { session_id: a.session.id, step: "id_face", verdict: "pass", reasons: [], detector_version: "x" })).status, 401);
    assert.equal((await call("POST", `/exams/${f.exam.id}/worker/check-results`, f.adminHeaders, { session_id: a.session.id, step: "id_face", verdict: "pass", reasons: [], detector_version: "x" })).status, 401);
    assert.equal((await verdict({ step: "id_face", verdict: "maybe" })).status, 400);
    assert.equal((await verdict({ step: "desk_sweep", verdict: "pass" })).status, 409, "not a worker step");
    assert.equal((await verdict({ step: "placement", verdict: "pass" })).status, 409, "not submitted");
    assert.equal((await verdict({ step: "id_face", verdict: "pass", session_id: randomUUID() })).status, 404);
    // id_face never passes on the worker's say-so (#114): a person approves it.
    const passed = await verdict({ step: "id_face", verdict: "pass", reasons: ["one_face"] });
    assert.equal(passed.body.state, "needs_review");
    assert.deepEqual(checkRecord(a.session, "id_face").reasons, ["one_face", "id_review_required"]);
    assert.equal((await verdict({ step: "id_face", verdict: "pass" })).status, 409, "a decided step takes no second verdict");

    // A failing room scan: attempt 1 → 2 → 3, then only staff can approve.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const s = await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, a.phone);
      assert.equal(s.status, 200, `attempt ${attempt}`);
      await call("POST", `/sessions/${a.session.id}/checks/room_scan/complete`, a.phone);
      const v = await verdict({ step: "room_scan", verdict: "fail", reasons: ["coverage_low"] });
      assert.equal(v.body.state, "failed");
      assert.equal(v.body.attempt, attempt);
    }
    const exhausted = await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, a.phone);
    assert.equal(exhausted.status, 409);
    assert.equal(exhausted.body.code, "ATTEMPTS_EXHAUSTED");
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/room_scan/redo`, f.invigilator.headers, { reason: "again" })).body.code, "ATTEMPTS_EXHAUSTED");
    const approved = await call("POST", `/sessions/${a.session.id}/checks/room_scan/approve`, f.invigilator.headers, { note: "watched the scan live" });
    assert.deepEqual(approved.body, { step: "room_scan", state: "passed", attempt: 3 });
    assert.ok(types(f.store, a.session.id).includes("CHECK_APPROVED"));
    assert.ok(f.store.audit.some((r) => r.action === "checks.approve" && (r.payload as { step: string }).step === "room_scan"));

    // Staff thumbnail of the still through the authorized evidence path.
    const thumb = await fetch(`${base}/media/${asset.id}/thumbnail`, { headers: f.invigilator.headers });
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get("content-type"), "image/jpeg");

    // Placement without a photo still counts on a worker pass; id_face without one goes to review.
    await call("POST", `/desktop/${b.session.id}/checks/id_face/start`, b.laptop);
    await call("POST", `/desktop/${b.session.id}/checks/id_face/complete`, b.laptop);
    const noPhoto = await call("POST", `/exams/${f.exam.id}/worker/check-results`, workerHeaders(f.store, f.exam),
      { session_id: b.session.id, step: "id_face", verdict: "pass", reasons: [], detector_version: "prechecks@1",
        attempt: 1, started_at: checkRecord(b.session, "id_face").startedAt });
    assert.equal(noPhoto.body.state, "needs_review");
    assert.deepEqual(checkRecord(b.session, "id_face").reasons, ["no_id_still", "id_review_required"]);
  } finally {
    await close();
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("Tier 1 (#100): the worker reads a submitted id_face still once per verdict, sees the calibration window, posts identity reasons", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "phone-proctor-checks-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = directory;
  const f = fixture();
  const [a, b] = f.candidates;
  const { base, call, close } = await serve(f.store);
  const still = (sessionId: string, headers = workerHeaders(f.store, f.exam), step = "id_face") =>
    fetch(`${base}/exams/${f.exam.id}/worker/check-still?session_id=${sessionId}&step=${step}`, { headers });
  try {
    assert.equal((await still(a.session.id)).status, 404, "nothing submitted yet");
    await call("POST", `/desktop/${a.session.id}/checks/id_face/start`, a.laptop);
    const photo = await jpeg();
    await call("POST", `/desktop/${a.session.id}/checks/id_face/complete`, a.laptop, { still_base64: photo });
    // Only the worker credential of this exam, only id_face.
    assert.equal((await still(a.session.id, f.adminHeaders)).status, 401);
    const other = fixture();
    assert.equal((await still(a.session.id, workerHeaders(other.store, other.exam))).status, 401);
    assert.equal((await still(a.session.id, workerHeaders(f.store, f.exam), "placement")).status, 400);
    assert.equal((await still(b.session.id)).status, 404);
    const got = await still(a.session.id);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/jpeg");
    assert.equal(got.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), Buffer.from(photo, "base64"));
    assert.ok(f.store.audit.some((r) => r.action === "checks.worker_still_read"));

    // Identity reasons (similarity, embedding hash) are accepted; a low match is a review, never a fail from the worker.
    const verdict = await call("POST", `/exams/${f.exam.id}/worker/check-results`, workerHeaders(f.store, f.exam),
      { session_id: a.session.id, step: "id_face", verdict: "review", detector_version: "prechecks@0.1.0",
        attempt: 1, started_at: checkRecord(a.session, "id_face").startedAt,
        reasons: ["one_face", "id_match_low", "id_match:0.214", "id_emb:0123456789ab", "selfie_frames:6"] });
    assert.equal(verdict.body.state, "needs_review");
    assert.deepEqual(f.store.sessions.get(a.session.id)!.checks!.id_face!.reasons!.slice(1, 3), ["id_match_low", "id_match:0.214"]);
    assert.equal((await still(a.session.id)).status, 404, "decided: the still is no longer served to the worker");

    // The gaze calibration window (waiting for the worker's verdict, #118) is listed for the worker, once.
    await call("POST", `/desktop/${b.session.id}/checks/gaze_calibration/start`, b.laptop);
    checkRecord(b.session, "gaze_calibration").startedAt! -= MIN_WINDOW_MS.gaze_calibration!;
    await call("POST", `/desktop/${b.session.id}/checks/gaze_calibration/complete`, b.laptop);
    const state = await call("GET", `/exams/${f.exam.id}/worker/state`, workerHeaders(f.store, f.exam));
    const row = state.body.sessions.find((s: { session_id: string }) => s.session_id === b.session.id);
    const calibration = row.checks.find((c: { step: string }) => c.step === "gaze_calibration");
    assert.equal(calibration.state, "submitted");
    assert.equal(row.checks.filter((c: { step: string }) => c.step === "gaze_calibration").length, 1);
    assert.ok(calibration.ended_at >= calibration.started_at);
    assert.equal(typeof row.risk, "number");
  } finally {
    await close();
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- staff

test("staff: exam-scoped permissions; approve and ask to redo are audited and reach the device", async () => {
  const f = fixture();
  const [a] = f.candidates;
  const otherOrg = f.store.createOrg("Other University", "other");
  const otherAdmin = addStaff(f.store, otherOrg.id, "foreign", ["exam_admin"]).headers;
  const { call, close } = await serve(f.store);
  try {
    await call("POST", `/sessions/${a.session.id}/checks/ear_check/start`, a.phone);
    await call("POST", `/sessions/${a.session.id}/checks/ear_check/complete`, a.phone);

    const list = await call("GET", `/exams/${f.exam.id}/checks`, f.invigilator.headers);
    assert.equal(list.status, 200);
    assert.equal(list.body.items[0].session_id, a.session.id, "sessions needing review come first");
    assert.deepEqual(Object.keys(list.body.items[0]).sort(), ["candidate", "ready", "session_id", "steps"]);
    assert.equal(list.body.items[0].candidate, "Candidate 1");
    assert.ok(list.body.items[0].steps.every((s: Record<string, unknown>) => "step" in s && "state" in s && "attempt" in s));
    assert.equal((await call("GET", `/exams/${f.exam.id}/checks?session_id=${a.session.id}`, f.invigilator.headers)).body.items.length, 1);

    // Unassigned invigilator and another tenant: 404. Reviewer on this exam: may read, may not decide.
    assert.equal((await call("GET", `/exams/${f.exam.id}/checks`, f.unassigned.headers)).status, 404);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/ear_check/approve`, f.unassigned.headers, {})).status, 404);
    assert.equal((await call("GET", `/exams/${f.exam.id}/checks`, otherAdmin)).status, 404);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/ear_check/redo`, otherAdmin, { reason: "x" })).status, 404);
    assert.equal((await call("GET", `/exams/${f.exam.id}/checks`, f.reviewer.headers)).status, 200);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/ear_check/approve`, f.reviewer.headers, {})).status, 403);
    // CSRF is required on staff writes.
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/ear_check/approve`, { ...f.invigilator.headers, "x-csrf-token": "nope" }, {})).status, 403);

    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/ear_check/redo`, f.invigilator.headers, {})).status, 400, "a reason is required");
    const redo = await call("POST", `/sessions/${a.session.id}/checks/ear_check/redo`, f.invigilator.headers, { reason: "Turn further so we can see your right ear." });
    assert.deepEqual(redo.body, { step: "ear_check", state: "pending", attempt: 2 });
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/ear_check/redo`, f.invigilator.headers, { reason: "again" })).status, 409, "nothing to redo yet");
    const view = (await call("GET", `/sessions/${a.session.id}/checks`, a.phone)).body;
    const ear = view.steps.find((s: { step: string }) => s.step === "ear_check");
    assert.equal(ear.state, "pending");
    assert.equal(ear.attempt, 2);
    assert.equal(ear.message, "Turn further so we can see your right ear.");
    assert.ok(f.store.audit.some((r) => r.action === "checks.redo"));
    assert.ok(types(f.store, a.session.id).includes("CHECK_REDO"));
    // The live desk sees the counts.
    const tile = f.store.snapshot(f.exam.id).sessions.find((s) => s.session_id === a.session.id)!;
    assert.deepEqual(tile.checks, { required: 8, passed: 0, review: 0, ready: false });
  } finally { await close(); }
});

// ---------------------------------------------------------------- gating

function passAll(f: ReturnType<typeof fixture>, sessionId: string) {
  const session = f.store.sessions.get(sessionId)!;
  for (const step of requiredSteps(f.store, f.exam.id)) {
    ((session as { checks?: Record<string, unknown> }).checks ??= {})[step] = { state: "passed", attempt: 1, updatedAt: Date.now() };
  }
}

test("gating: EXAM_START and EXAM_RESUME refused with PRECHECK_INCOMPLETE; bulk start reports each session", async () => {
  const f = fixture({ camera: true, phone_evidence: true, prechecks: { required: ["id_face", "placement", "beacon_sync"] } });
  const [a, b] = f.candidates;
  const { call, close } = await serve(f.store);
  try {
    for (const c of f.candidates) {
      c.session.observed = "READY";
      f.store.agentCapabilities.set(c.session.id, { allowed: ["camera"], observationMode: "desktop-v1" });
      // The policy uses the phone: a paired, polling phone is required before the start (phone-pairing.ts).
      f.store.devices.set(`phone-${c.session.id}`, { id: `phone-${c.session.id}`, enrollmentId: c.session.enrollmentId, kind: "phone", familyId: `family-${c.session.id}` });
      c.session.phoneSeenAt = Date.now();
    }
    const refused = await call("POST", `/sessions/${a.session.id}/commands`, f.adminHeaders, { type: "EXAM_START", idempotency_key: "s1" });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "PRECHECK_INCOMPLETE");
    assert.match(refused.body.error, /id_face, placement/);
    assert.doesNotMatch(refused.body.error, /beacon_sync/, "the beacon plays only after the start");

    passAll(f, a.session.id);
    const bulk = await call("POST", `/exams/${f.exam.id}/commands/bulk`, f.adminHeaders, { type: "EXAM_START", session_ids: [a.session.id, b.session.id] });
    assert.equal(bulk.status, 200);
    const [ra, rb] = bulk.body.results;
    assert.equal(ra.ok, true);
    assert.equal(rb.ok, false);
    assert.equal(rb.error, "PRECHECK_INCOMPLETE");
    assert.deepEqual(rb.steps, ["id_face", "placement"]);

    // Started: devices can no longer open check windows.
    a.session.observed = "IN_EXAM";
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/id_face/start`, a.laptop)).status, 409);
    // Pause, then a redo during the pause blocks the resume until it passes again.
    a.session.desired = a.session.observed = "PAUSED";
    await call("POST", `/sessions/${a.session.id}/checks/placement/redo`, f.invigilator.headers, { reason: "Phone moved." });
    const resume = await call("POST", `/sessions/${a.session.id}/commands`, f.adminHeaders, { type: "EXAM_RESUME", idempotency_key: "r1" });
    assert.equal(resume.body.code, "PRECHECK_INCOMPLETE");
    await call("POST", `/sessions/${a.session.id}/checks/placement/approve`, f.invigilator.headers, {});
    assert.equal((await call("POST", `/sessions/${a.session.id}/commands`, f.adminHeaders, { type: "EXAM_RESUME", idempotency_key: "r2" })).status, 200);

    // The laptop's own BEACON_PLAYED never passes beacon_sync (#118): listed, it goes to staff review.
    delete (a.session as { checks?: Record<string, unknown> }).checks!.beacon_sync; // passAll set every step
    const payload = { event_type: "BEACON_PLAYED", beacon_id: 1 };
    f.store.ingestEvent(a.session.id, 1, "beacon-1", createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload);
    assert.equal((a.session as { checks?: Record<string, { state: string }> }).checks!.beacon_sync.state, "needs_review");
  } finally { await close(); }
});

test("an exam with prechecks turned off starts as before", async () => {
  const f = fixture({ camera: true, prechecks: false }, 1);
  const [a] = f.candidates;
  const { call, close } = await serve(f.store);
  try {
    assert.equal((await call("GET", `/sessions/${a.session.id}/checks`, a.phone)).body.ready, true);
    assert.equal((await call("POST", `/sessions/${a.session.id}/commands`, f.adminHeaders, { type: "EXAM_START", idempotency_key: "s1" })).status, 200);
  } finally { await close(); }
});

test("worker timeout: a submitted step nobody answered goes to staff review", async () => {
  const f = fixture();
  const [a] = f.candidates;
  const { call, close } = await serve(f.store);
  try {
    await call("POST", `/sessions/${a.session.id}/checks/placement/start`, a.phone);
    await call("POST", `/sessions/${a.session.id}/checks/placement/complete`, a.phone);
    assert.equal(checksDue(f.store), false);
    const later = Date.now() + WORKER_VERDICT_TIMEOUT_MS + 1000;
    assert.equal(checksDue(f.store, later), true);
    assert.equal(tickDue(f.store, later), true);
    checksTick(f.store, later);
    const record = (a.session as { checks?: Record<string, { state: string; reasons?: string[] }> }).checks!.placement;
    assert.equal(record.state, "needs_review");
    assert.deepEqual(record.reasons, ["worker_timeout"]);
    assert.equal(checksDue(f.store, later), false);
  } finally { await close(); }
});

test("closed sessions and closed exams accept no check changes", async () => {
  const f = fixture();
  const [a] = f.candidates;
  const { call, close } = await serve(f.store);
  try {
    a.session.desired = "ENDED";
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/id_face/start`, a.laptop)).body.code, "SESSION_CLOSED");
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/room_scan/approve`, f.invigilator.headers, {})).body.code, "SESSION_CLOSED");
    a.session.desired = "READY";
    f.store.exams.get(f.exam.id)!.status = "CLOSED";
    assert.equal((await call("POST", `/desktop/${a.session.id}/checks/id_face/start`, a.laptop)).body.code, "EXAM_CLOSED");
  } finally { await close(); }
});


// ---------------------------------------------------------------- PostgreSQL

test("PostgreSQL: every attempt is a precheck_step row and check state survives a checkpoint restore", async (t) => {
  if (!process.env.TEST_DATABASE_URL) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const { default: pg } = await import("pg");
  const { DurableStore } = await import("../src/db/checkpoint.js");
  const { runMigrations } = await import("../src/db/migrate.js");
  const { approveCheck, redoCheck, startCheck, completeCheck, workerVerdict } = await import("../src/prechecks.js");
  const url = process.env.TEST_DATABASE_URL;
  await runMigrations(url);
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  let store!: Store, durable!: InstanceType<typeof DurableStore>;
  for (let attempt = 0; ; attempt++) {
    store = new Store("test-pepper");
    durable = new DurableStore(store, url, "test-encryption-key");
    try { await durable.initialize(); break; } catch (error) {
      if (attempt > 150 || !/Another control-plane/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { sessionId, orgId, ctxId } = await durable.run(async () => {
      const seeded = store.seedDev();
      const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
      const exam = store.createExam(ctx, `PRE-${Date.now().toString(36)}`, "Prechecks DB", { camera: true, phone_evidence: true, prechecks: { required: ["room_scan", "desk_sweep"] } });
      store.importRoster(ctx, exam.id, [{ student_external_id: "db-1", display_name: "Candidate" }]);
      store.openExam(ctx, exam.id);
      const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
      const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-db");
      const session = store.sessions.get(laptop.session_id)!;
      const phone = store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
      grantConsent(store, session.id, phone.device_credential_id);
      startCheck(store, session, "room_scan", "phone");
      completeCheck(store, session, "room_scan", "phone", {}, undefined);
      workerVerdict(store, exam.id, { session_id: session.id, step: "room_scan", verdict: "fail", reasons: ["coverage_low"], detector_version: "prechecks@1",
        attempt: 1, started_at: (session as { checks?: Record<string, { startedAt?: number }> }).checks!.room_scan!.startedAt! });
      redoCheck(store, ctx, session, "room_scan", "Turn slowly.");
      startCheck(store, session, "desk_sweep", "phone");
      completeCheck(store, session, "desk_sweep", "phone", {}, undefined);
      approveCheck(store, ctx, session, "desk_sweep", "looked fine");
      await store.awaitDurable();
      return { sessionId: session.id, orgId: seeded.orgId, ctxId: ctx.userId };
    });
    const rows = (await client.query(`SELECT step, attempt, state, decided_via, decided_by, reasons, staff_note, started_at IS NOT NULL AS has_window
      FROM precheck_step WHERE session_id = $1 ORDER BY step, attempt`, [sessionId])).rows;
    assert.deepEqual(rows.map((r) => [r.step, r.attempt, r.state, r.decided_via]), [
      ["desk_sweep", 1, "passed", "staff"], ["room_scan", 1, "failed", "worker"], ["room_scan", 2, "pending", "staff"],
    ]);
    assert.equal(rows[0].decided_by, ctxId);
    assert.equal(rows[0].staff_note, "looked fine", "the approval note is kept on the check (#114), not in the audit log");
    assert.deepEqual(rows[1].reasons, ["coverage_low"]);
    assert.equal(rows[1].has_window, true);
    // Restart: the checkpoint brings the step states back.
    await durable.close();
    store = new Store("test-pepper");
    durable = new DurableStore(store, url, "test-encryption-key");
    await durable.initialize();
    const session = store.sessions.get(sessionId) as { checks?: Record<string, { state: string; attempt: number; message?: string }> } | undefined;
    assert.equal(session?.checks?.desk_sweep.state, "passed");
    assert.equal(session?.checks?.room_scan.attempt, 2);
    assert.equal(session?.checks?.room_scan.message, "Turn slowly.");
    assert.ok(orgId);
  } finally {
    await client.end();
    await durable.close();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
  }
});

test("room_scan: the phone's gyroscope notes reach the worker, and a failed scan tells the candidate what to do", async () => {
  const f = fixture();
  const [a] = f.candidates;
  const { call, close } = await serve(f.store);
  const verdict = (reasons: string[]) => {
    const r = checkRecord(a.session, "room_scan");
    return call("POST", `/exams/${f.exam.id}/worker/check-results`, workerHeaders(f.store, f.exam),
      { session_id: a.session.id, step: "room_scan", verdict: "fail", reasons, detector_version: "prechecks@1", attempt: r.attempt, started_at: r.startedAt ?? 0 });
  };
  const listed = async () => {
    const state = await call("GET", `/exams/${f.exam.id}/worker/state`, workerHeaders(f.store, f.exam));
    return state.body.sessions.find((s: { session_id: string }) => s.session_id === a.session.id).checks
      .find((c: { step: string }) => c.step === "room_scan");
  };
  const message = async () => (await call("GET", `/sessions/${a.session.id}/checks`, a.phone)).body.steps
    .find((s: { step: string }) => s.step === "room_scan").message;
  try {
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, a.phone);
    assert.equal((await listed()).motion, undefined, "nothing reported while the window is open");
    const notes = JSON.stringify({ duration_ms: 28996, gyro_deg: 360, max_dps: 106, fast_warnings: 2, voice: false, extra: "ignored" });
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/complete`, a.phone, { notes });
    assert.deepEqual((await listed()).motion, { gyro_deg: 360, duration_ms: 28996, max_dps: 106, fast_warnings: 2 });
    assert.equal((await verdict(["coverage_deg:120", "coverage_low"])).body.state, "failed");
    assert.match(await message(), /Turn slowly in a full circle.*upright/);

    // Notes that are not a JSON object give the worker nothing; a lens covered says so.
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, a.phone);
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/complete`, a.phone, { notes: "turned around" });
    assert.equal((await listed()).motion, undefined);
    assert.equal((await verdict(["coverage_deg:0", "camera_covered"])).body.state, "failed");
    assert.match(await message(), /Uncover the back camera/);
  } finally { await close(); }
});

test("room_scan failure messages follow the worker's reasons", async () => {
  const { failMessage, reportedMotion } = await import("../src/prechecks.js");
  assert.match(failMessage("room_scan", ["coverage_low"], 1), /Turn slowly in a full circle/);
  assert.match(failMessage("room_scan", ["camera_covered"], 2), /Uncover the back camera/);
  assert.match(failMessage("room_scan", ["multiple_people"], 1), /alone/);
  assert.equal(failMessage("room_scan", ["coverage_low"], 3), "This did not work. Your invigilator will help you.");
  assert.equal(failMessage("placement", ["screen_code_not_seen"], 1), "This did not work. Try again.");
  assert.deepEqual(reportedMotion(JSON.stringify({ gyro_deg: 9999, max_dps: 1e9 })), { gyro_deg: 360, max_dps: 10_000 });
  for (const bad of [undefined, "", "turned around", "{not json", JSON.stringify({ gyro_deg: "360", max_dps: -4 }), JSON.stringify([360]), "null"]) {
    assert.equal(reportedMotion(bad), undefined, String(bad));
  }
});
