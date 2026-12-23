import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import express from "express";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { checkpointMiddleware, isCheckpointedRequest } from "../src/db/checkpoint.js";
import { checkRecord, completeCheck, MIN_WINDOW_MS, startCheck } from "../src/prechecks.js";
import { Store } from "../src/store.js";
import { mintWorkerCredential } from "../src/triage.js";
import { readZip } from "../src/zip.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * Third independent review (#114): erasure and export of pre-check data, worker verdicts bound to
 * an attempt, id_face never auto-passes, export outside the write queue, minimum windows for
 * device-timed steps, and no staff free text in audit payloads.
 */

const FULL = { camera: true, screen: true, microphone: true, phone_evidence: true, audio_beacon: true, prechecks: true };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function fixture(candidates = 2) {
  const store = new Store("review-114-pepper");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "R114", "Review 114", FULL);
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: `r${i}`, display_name: `Candidate ${i + 1}` })));
  store.openExam(ctx, exam.id);
  const list = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
    const session = store.sessions.get(laptop.session_id)!;
    grantConsent(store, session.id, laptop.device_credential_id); // #123
    grantConsent(store, session.id, phone.device_credential_id);
    const device = (cred: { refresh_token: string; device_credential_id: string }) =>
      ({ authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id, "content-type": "application/json" });
    return { enrollment, session, laptop: device(laptop), phone: device(phone) };
  });
  const headers = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  return { store, orgId, userId, ctx, exam, candidates: list, headers };
}

async function serve(handler: http.RequestListener) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const call = async (method: string, url: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const buffer = Buffer.from(await response.arrayBuffer());
    const json = response.headers.get("content-type")?.includes("json") && buffer.length ? JSON.parse(buffer.toString()) : undefined;
    return { status: response.status, body: json, raw: buffer };
  };
  return { call, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

const workerHeaders = (store: Store, exam: { id: string; orgId: string }) =>
  ({ authorization: `Bearer ${mintWorkerCredential(store, exam).credential}`, "content-type": "application/json" });

/** Open and close a step's window with explicit server times (no waiting in tests). */
function window(store: Store, session: ReturnType<typeof fixture>["candidates"][0]["session"], step: Parameters<typeof startCheck>[2],
  kind: "phone" | "laptop", lengthMs: number, notes?: string) {
  const start = Date.now() - lengthMs;
  startCheck(store, session, step, kind, start);
  return completeCheck(store, session, step, kind, notes ? { notes } : {}, undefined, start + lengthMs);
}

// ---------------------------------------------------------------- finding 1

test("#114.1 erasure removes pre-check records from the session; the export lists them", async () => {
  const f = fixture(2);
  const [target, other] = f.candidates;
  window(f.store, target.session, "desk_sweep", "phone", 5_000, "lamp on desk");
  window(f.store, target.session, "gaze_calibration", "laptop", 9_000);
  window(f.store, other.session, "desk_sweep", "phone", 5_000, "other notes");
  const { call, close } = await serve(createApp(loadConfig({ NODE_ENV: "test" }), f.store));
  try {
    const exported = await call("POST", `/enrollments/${target.enrollment.id}/export`, f.headers, {});
    assert.equal(exported.status, 200);
    const files = readZip(exported.raw);
    assert.ok(files.has("prechecks.json"), [...files.keys()].join(","));
    const checks = JSON.parse(files.get("prechecks.json")!.toString());
    const desk = checks.find((c: { step: string }) => c.step === "desk_sweep");
    assert.equal(desk.session_id, target.session.id);
    assert.equal(desk.state, "needs_review");
    assert.equal(desk.notes, "lamp on desk", "the candidate's own notes are part of their data");
    assert.ok(checks.some((c: { step: string; state: string }) => c.step === "gaze_calibration" && c.state === "submitted"));
    assert.ok(!files.get("prechecks.json")!.toString().includes("other notes"), "only this candidate");

    const started = await call("POST", `/enrollments/${target.enrollment.id}/erasure/preview`, f.headers, { reason: "verified_request", request_ref: "DPR-114" });
    assert.equal(started.status, 200);
    assert.equal(started.body.summary.prechecks, 2);
    const erased = await call("POST", `/enrollments/${target.enrollment.id}/erasure/confirm`, f.headers, { token: started.body.token });
    assert.equal(erased.status, 200, JSON.stringify(erased.body));
    assert.equal((target.session as { checks?: unknown }).checks, undefined, "session.checks is erased");
    assert.ok(!JSON.stringify(f.store.sessions.get(target.session.id)).includes("lamp on desk"));
    assert.ok((other.session as { checks?: Record<string, unknown> }).checks?.desk_sweep, "other candidates keep theirs");
  } finally { await close(); }
});

// ---------------------------------------------------------------- finding 2

test("#114.2 worker verdicts name the attempt and window; a late verdict for an earlier attempt is refused with 409", async () => {
  const f = fixture(1);
  const [a] = f.candidates;
  const { call, close } = await serve(createApp(loadConfig({ NODE_ENV: "test" }), f.store));
  const verdict = (body: Record<string, unknown>) => call("POST", `/exams/${f.exam.id}/worker/check-results`, workerHeaders(f.store, f.exam),
    { session_id: a.session.id, step: "room_scan", reasons: [], detector_version: "prechecks@1", ...body });
  try {
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, a.phone);
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/complete`, a.phone);
    const first = checkRecord(a.session, "room_scan");
    assert.equal((await verdict({ verdict: "fail" })).status, 400, "attempt and started_at are required");
    const failed = await verdict({ verdict: "fail", attempt: 1, started_at: first.startedAt });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.state, "failed");

    await new Promise((resolve) => setTimeout(resolve, 5));
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/start`, a.phone);
    await call("POST", `/sessions/${a.session.id}/checks/room_scan/complete`, a.phone);
    const second = checkRecord(a.session, "room_scan");
    assert.equal(second.attempt, 2);
    // A retried POST for attempt 1 (or one naming another window) must not decide attempt 2.
    const late = await verdict({ verdict: "pass", attempt: 1, started_at: first.startedAt });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, "STALE_VERDICT");
    const otherWindow = await verdict({ verdict: "pass", attempt: 2, started_at: second.startedAt! - 1 });
    assert.equal(otherWindow.status, 409);
    assert.equal(checkRecord(a.session, "room_scan").state, "submitted");
    const ok = await verdict({ verdict: "pass", attempt: 2, started_at: second.startedAt });
    assert.equal(ok.body.state, "passed");
  } finally { await close(); }
});

// ---------------------------------------------------------------- finding 3

test("#114.3 id_face never auto-passes: a worker pass goes to staff review with the face-count reasons", async () => {
  const f = fixture(1);
  const [a] = f.candidates;
  window(f.store, a.session, "id_face", "laptop", 4_000);
  const record = checkRecord(a.session, "id_face");
  record.stillAssetId = "00000000-0000-4000-8000-000000000001"; // a photo was attached
  const { call, close } = await serve(createApp(loadConfig({ NODE_ENV: "test" }), f.store));
  try {
    const result = await call("POST", `/exams/${f.exam.id}/worker/check-results`, workerHeaders(f.store, f.exam),
      { session_id: a.session.id, step: "id_face", verdict: "pass", reasons: ["one_face", "id_match_ok"], detector_version: "prechecks@1",
        attempt: record.attempt, started_at: record.startedAt });
    assert.equal(result.status, 200);
    assert.equal(result.body.state, "needs_review");
    const reasons = checkRecord(a.session, "id_face").reasons!;
    assert.deepEqual(reasons.slice(0, 2), ["one_face", "id_match_ok"]);
    assert.ok(reasons.includes("id_review_required"));
  } finally { await close(); }
});

// ---------------------------------------------------------------- finding 4

test("#114.4 candidate export runs outside the serialized write queue; only the audit entry is a short write", async () => {
  assert.equal(isCheckpointedRequest("POST", "/api/v1/enrollments/abc/export"), false);
  assert.equal(isCheckpointedRequest("POST", "/api/v1/enrollments/abc/export/"), false);
  assert.equal(isCheckpointedRequest("POST", "/api/v1/enrollments/abc/erasure/confirm"), true);
  const f = fixture(1);
  const [a] = f.candidates;
  const calls = { run: 0, read: 0, mutate: 0, inspect: 0 };
  const gate = {
    run: async <T>(work: () => T | Promise<T>) => { calls.run += 1; return work(); },
    read: async <T>(work: () => T) => { calls.read += 1; return work(); },
  };
  const app = express();
  app.use(express.json());
  app.use(checkpointMiddleware(gate as never));
  app.use(createApp(loadConfig({ NODE_ENV: "test" }), f.store, undefined, {
    mutate: async (work) => { calls.mutate += 1; return work(); },
    inspect: async (work) => { calls.inspect += 1; return work(); },
  }));
  const { call, close } = await serve(app);
  try {
    const exported = await call("POST", `/enrollments/${a.enrollment.id}/export`, f.headers, {});
    assert.equal(exported.status, 200);
    assert.equal(calls.run, 0, "the ZIP is never built inside the write transaction");
    assert.ok(calls.inspect >= 1, "state is snapshotted on the consistent read path");
    assert.equal(calls.mutate, 1, "one short write records the audit entry");
    const entry = f.store.audit.find((row) => row.action === "privacy.export");
    assert.ok(entry);
    assert.equal((entry!.payload as { zip_sha256: string }).zip_sha256, sha256(exported.raw));
    // Still authenticated and authorized.
    assert.equal((await call("POST", `/enrollments/${a.enrollment.id}/export`, { "content-type": "application/json" }, {})).status, 401);
  } finally { await close(); }
});

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// ---------------------------------------------------------------- finding 5

test("#114.5 gaze_calibration and voice_sample need a minimum window; shorter windows go to staff review", () => {
  assert.ok(MIN_WINDOW_MS.gaze_calibration! >= 5_000);
  assert.ok(MIN_WINDOW_MS.voice_sample! >= 2_000);
  const f = fixture(1);
  const [a] = f.candidates;
  const short = window(f.store, a.session, "gaze_calibration", "laptop", 200);
  assert.equal(short.state, "needs_review");
  assert.ok(short.reasons!.includes("window_too_short"));
  const voice = window(f.store, a.session, "voice_sample", "laptop", MIN_WINDOW_MS.voice_sample! - 1);
  assert.equal(voice.state, "needs_review");

  const g = fixture(1);
  const [b] = g.candidates;
  // A long enough window then waits for the worker's verdict on its media (#118), never passes on its own.
  assert.equal(window(g.store, b.session, "gaze_calibration", "laptop", MIN_WINDOW_MS.gaze_calibration!).state, "submitted");
  assert.equal(window(g.store, b.session, "voice_sample", "laptop", MIN_WINDOW_MS.voice_sample!).state, "submitted");
});

// ---------------------------------------------------------------- finding 7

test("#114.7 staff notes and redo reasons stay out of audit payloads (hash and length only); the text stays on the check", async () => {
  const f = fixture(1);
  const [a] = f.candidates;
  window(f.store, a.session, "desk_sweep", "phone", 5_000);
  window(f.store, a.session, "ear_check", "phone", 5_000);
  const { call, close } = await serve(createApp(loadConfig({ NODE_ENV: "test" }), f.store));
  try {
    const note = "Candidate Asha showed the desk on video call";
    const reason = "Turn further so we can see your right ear, Asha.";
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/desk_sweep/approve`, f.headers, { note })).status, 200);
    assert.equal((await call("POST", `/sessions/${a.session.id}/checks/ear_check/redo`, f.headers, { reason })).status, 200);
    const audit = JSON.stringify(f.store.audit);
    assert.ok(!audit.includes(note), "approve note not in audit");
    assert.ok(!audit.includes(reason), "redo reason not in audit");
    const approve = f.store.audit.find((row) => row.action === "checks.approve")!.payload as Record<string, unknown>;
    assert.equal(approve.note_sha256, sha(note));
    assert.equal(approve.note_length, note.length);
    const redo = f.store.audit.find((row) => row.action === "checks.redo")!.payload as Record<string, unknown>;
    assert.equal(redo.reason_sha256, sha(reason));
    assert.equal(redo.reason_length, reason.length);
    assert.equal(checkRecord(a.session, "desk_sweep").staffNote, note, "kept on the check record (erased with it)");
    assert.equal(checkRecord(a.session, "ear_check").message, reason);
    assert.ok(!JSON.stringify(a.session.timeline).includes("Asha"));
  } finally { await close(); }
});
