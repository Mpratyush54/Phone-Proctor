import { createHash } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { enqueuePersist, upsertPrecheckStep } from "./db/persist.js";
import { managedFingerprint } from "./desktop.js";
import { evidenceServices, validateStill } from "./evidence.js";
import { ApiError, type StaffContext, type Store } from "./store.js";
import { workerCredentialFor } from "./triage.js";
import { dropBaselines } from "./worker-baselines.js";
import { CHECK_STEPS, parseBody, type CheckStep } from "./validation.js";
import { requireConsent, type ConsentCapability } from "./consent-gate.js";
import { discardCheckClips } from "./clips.js";

/**
 * Pre-exam checks (#101), implementing docs/prechecks-contract.md exactly.
 *
 * Devices are untrusted cameras: they only open and close a step's evidence window. The server
 * records that window with its own receive times, the AI worker (or the server itself) verifies
 * what it can, and a person approves or asks for a redo. The exam cannot start (or resume) until
 * every required step has passed: EXAM_START/EXAM_RESUME are refused with PRECHECK_INCOMPLETE.
 */

export { CHECK_STEPS, type CheckStep };
export type CheckState = "pending" | "in_progress" | "submitted" | "passed" | "needs_review" | "failed";
export type DeviceKind = "phone" | "laptop";
type Verifier = "server" | "worker" | "staff";

/** After this many attempts a step can only be approved by staff. */
export const MAX_ATTEMPTS = 3;
/** A step the worker has not answered within this time goes to staff review. */
export const WORKER_VERDICT_TIMEOUT_MS = 2 * 60_000;
const NOTE_MAX = 500;
/**
 * Shortest evidence window (server receive times) a device-timed step accepts: 9 calibration dots
 * at about 1 s each, a 4 s spoken sentence, less some network jitter. A shorter window goes to
 * staff review; a long enough one still needs the worker's verdict on the media in it (#118).
 */
export const MIN_WINDOW_MS: Partial<Record<CheckStep, number>> = { gaze_calibration: 8_000, voice_sample: 3_000 };
/**
 * Staff free text goes to the audit log only as a fingerprint (#114, #142); the text stays on the
 * record it belongs to (check record, queue item, timeline, withdrawal), which erasure deletes.
 */
export const textFingerprint = (name: string, text: string) => ({
  [`${name}_sha256`]: createHash("sha256").update(text, "utf8").digest("hex"), [`${name}_length`]: text.length,
});

export const STEP_INFO: Record<CheckStep, { on: DeviceKind; verifier: Verifier; still?: true; instructions: string }> = {
  // Passes on its own once the phone's camera track is live (notePhoneCameraLive); the phone may also complete it.
  pair_phone: { on: "phone", verifier: "server", instructions: "Pair your phone with the code on your laptop and keep its camera on." },
  id_face: { on: "laptop", verifier: "worker", still: true, instructions: "Hold your ID card up to the webcam, then look at the camera for 3 seconds." },
  room_scan: { on: "phone", verifier: "worker", instructions: "Turn slowly in a full circle with your phone so the camera sees the whole room." },
  desk_sweep: { on: "phone", verifier: "staff", instructions: "Show your whole desk and the floor around it with your phone camera." },
  ear_check: { on: "phone", verifier: "staff", instructions: "Turn your head left, then right, so the phone camera sees both ears." },
  placement: { on: "phone", verifier: "worker", still: true, instructions: "Place your phone so it sees you, your hands and your laptop screen." },
  // The worker confirms a face and real head movement (gaze) or speech on the laptop mic (voice) in the window (#118).
  gaze_calibration: { on: "laptop", verifier: "worker", instructions: "Look at each of the 9 dots on your laptop screen as they appear." },
  voice_sample: { on: "laptop", verifier: "worker", instructions: "Read the sentence on your laptop screen aloud." },
  beacon_sync: { on: "laptop", verifier: "server", instructions: "Nothing to do: your laptop plays a short sound when the exam starts." },
};

/**
 * What each step captures, and so which of the candidate's notices it needs (#123). The phone steps
 * stream (and the recorded ones are recorded on) the phone cameras: the live-video notice. The laptop
 * steps use the webcam, or the microphone for the voice sample. beacon_sync captures nothing.
 */
export const STEP_CONSENT: Record<CheckStep, ConsentCapability | undefined> = {
  pair_phone: "live_video", id_face: "camera", room_scan: "live_video", desk_sweep: "live_video", ear_check: "live_video",
  placement: "live_video", gaze_calibration: "camera", voice_sample: "microphone", beacon_sync: undefined,
};

/** The guardian rule and the step's notice: checked before a step opens and again before it closes (and stores a still). */
function assertMayCapture(store: Store, session: SessionRow, step: CheckStep) {
  store.requireGuardianConsent(session.enrollmentId);
  const capability = STEP_CONSENT[step];
  if (capability) requireConsent(store, session.id, STEP_INFO[step].on, capability);
}

/** Steps the AI worker verifies (it posts check-results for them). */
export const WORKER_STEPS = CHECK_STEPS.filter((step) => STEP_INFO[step].verifier === "worker");

export type CheckRecord = {
  state: CheckState;
  attempt: number;
  /** Evidence window, server receive times (ms). */
  startedAt?: number;
  endedAt?: number;
  /** Client-reported end time: a hint only, never evidence. */
  clientEndedAt?: number;
  stillAssetId?: string;
  /** Machine-readable reasons from the verifier. */
  reasons?: string[];
  /** Plain message for the candidate (a staff redo reason or why a step failed). */
  message?: string;
  /** Free text from the device; stored, never logged. */
  notes?: string;
  /** Free text from the approving staff member; stored with the check, never logged. */
  staffNote?: string;
  decidedVia?: "server" | "worker" | "staff" | "timeout";
  decidedBy?: string;
  decidedAt?: number;
  detectorVersion?: string;
  updatedAt: number;
};
export type SessionChecks = Partial<Record<CheckStep, CheckRecord>>;

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;
type WithChecks = SessionRow & { checks?: SessionChecks };

const CLOSED = new Set(["ENDED", "BLOCKED"]);
const closed = (s: SessionRow) => CLOSED.has(s.desired) || CLOSED.has(s.observed);
const inExam = (s: SessionRow) => s.desired === "IN_EXAM" || s.observed === "IN_EXAM";

// ---------------------------------------------------------------- policy

function policyBody(store: Store, examId: string) {
  const exam = store.exams.get(examId);
  return store.policies.get(exam?.policyId || "")?.body as Record<string, unknown> | undefined;
}

/**
 * Required steps for an exam. `prechecks: false` (or `{ enabled: false }`): none. Absent, `true`
 * or an object without `required`: the secure default (#118), every step except phone steps when
 * the exam does not use a phone and `voice_sample` when it has no microphone. `beacon_sync` is not
 * in the default: until a phone microphone hears the beacon, only the laptop itself reports that
 * it played, which proves nothing; it is required only when listed, and then goes to staff review.
 */
export function requiredSteps(store: Store, examId: string): CheckStep[] {
  const raw = policyBody(store, examId)?.prechecks;
  if (raw === false) return [];
  if (raw && typeof raw === "object" && (raw as { enabled?: unknown }).enabled === false) return [];
  const listed = raw && typeof raw === "object" ? (raw as { required?: unknown }).required : undefined;
  if (Array.isArray(listed)) return CHECK_STEPS.filter((step) => listed.includes(step));
  const policy = store.capturePolicy(examId);
  return CHECK_STEPS.filter((step) => {
    if (STEP_INFO[step].on === "phone") return policy.phoneEvidence;
    if (step === "voice_sample") return policy.microphone;
    if (step === "beacon_sync") return false;
    return true;
  });
}

/**
 * Steps that must pass before EXAM_START / EXAM_RESUME. `beacon_sync` never gates: the beacon
 * only plays once the exam is running, so it is recorded after the start.
 */
export function gatingSteps(store: Store, examId: string) {
  return requiredSteps(store, examId).filter((step) => step !== "beacon_sync");
}

export function checkRecord(session: SessionRow, step: CheckStep): CheckRecord {
  return (session as WithChecks).checks?.[step] ?? { state: "pending", attempt: 1, updatedAt: 0 };
}

/** Required steps not yet passed (empty when the session may start). */
export function incompleteSteps(store: Store, session: SessionRow): CheckStep[] {
  return gatingSteps(store, session.examId).filter((step) => checkRecord(session, step).state !== "passed");
}

/** Throws PRECHECK_INCOMPLETE when a required pre-exam check has not passed. */
export function assertPrechecksPassed(store: Store, sessionId: string) {
  const session = store.sessions.get(sessionId);
  if (!session) return;
  const missing = incompleteSteps(store, session);
  if (missing.length) {
    throw Object.assign(new ApiError("PRECHECK_INCOMPLETE", `Pre-exam checks not finished: ${missing.join(", ")}.`, 409), { steps: missing });
  }
}

/** Counts for the live desk tile. */
export function checksSummary(store: Store, session: SessionRow) {
  const required = requiredSteps(store, session.examId);
  let passed = 0, review = 0;
  for (const step of required) {
    const state = checkRecord(session, step).state;
    if (state === "passed") passed += 1;
    else if (state === "needs_review" || state === "failed") review += 1;
  }
  return { required: required.length, passed, review, ready: incompleteSteps(store, session).length === 0 };
}

// ---------------------------------------------------------------- views

const plainState: Record<CheckState, string> = {
  pending: "", in_progress: "", submitted: "Checking…", passed: "", needs_review: "An invigilator will look at this.", failed: "This did not work. Try again.",
};

/** The device view (contract: GET .../checks). */
export function deviceView(store: Store, session: SessionRow) {
  const required = new Set(requiredSteps(store, session.examId));
  const steps = CHECK_STEPS.map((step) => {
    const record = checkRecord(session, step);
    const message = record.message || plainState[record.state] || undefined;
    return { step, required: required.has(step), state: record.state, attempt: record.attempt, performed_on: STEP_INFO[step].on,
      instructions: STEP_INFO[step].instructions, ...(message ? { message } : {}) };
  });
  return { steps, ready: incompleteSteps(store, session).length === 0 };
}

/** The staff view of one session (exam checks list). Extra fields beyond the contract are additive. */
export function staffView(store: Store, session: SessionRow) {
  const required = new Set(requiredSteps(store, session.examId));
  const steps = CHECK_STEPS.filter((step) => required.has(step) || (session as WithChecks).checks?.[step]).map((step) => {
    const r = checkRecord(session, step);
    return {
      step, state: r.state, attempt: r.attempt, required: required.has(step), performed_on: STEP_INFO[step].on,
      started_at: r.startedAt ?? null, ended_at: r.endedAt ?? null, still_asset_id: r.stillAssetId ?? null,
      reasons: r.reasons ?? [], message: r.message ?? null, decided_via: r.decidedVia ?? null, decided_at: r.decidedAt ?? null,
    };
  });
  const enrollment = store.enrollments.get(session.enrollmentId);
  const ready = incompleteSteps(store, session).length === 0;
  return { session_id: session.id, candidate: enrollment?.displayName ?? null, ready, steps };
}

const REVIEW_RANK = (view: ReturnType<typeof staffView>) =>
  view.steps.some((s) => s.state === "needs_review") ? 0 : view.steps.some((s) => s.state === "failed") ? 1
    : view.steps.some((s) => s.state === "submitted") ? 2 : view.ready ? 4 : 3;

/** Sessions of an exam, those needing review first, paged by 100. */
export function examChecks(store: Store, examId: string, opts: { cursor?: number; sessionId?: string } = {}) {
  const all = [...store.sessions.values()].filter((s) => s.examId === examId && (!opts.sessionId || s.id === opts.sessionId))
    .map((s) => staffView(store, s));
  all.sort((a, b) => REVIEW_RANK(a) - REVIEW_RANK(b) || String(a.candidate).localeCompare(String(b.candidate)));
  const cursor = Math.max(0, opts.cursor || 0);
  const items = all.slice(cursor, cursor + 100);
  return { exam_id: examId, required: requiredSteps(store, examId), items, next_cursor: cursor + items.length < all.length ? cursor + items.length : null, total: all.length };
}

// ---------------------------------------------------------------- transitions

const EVENT: Partial<Record<CheckState, string>> = {
  in_progress: "CHECK_STARTED", submitted: "CHECK_SUBMITTED", passed: "CHECK_PASSED", needs_review: "CHECK_NEEDS_REVIEW", failed: "CHECK_FAILED",
};

function save(store: Store, session: SessionRow, step: CheckStep, record: CheckRecord, eventType: string | undefined, details: Record<string, unknown> = {}, now = Date.now()) {
  const target = session as WithChecks;
  record.updatedAt = now;
  (target.checks ??= {})[step] = record;
  if (eventType) store.recordServerEvent(session.id, eventType, { step, attempt: record.attempt, ...details }, now);
  store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { checks: checksSummary(store, session) } });
  if (process.env.DATABASE_URL) {
    const row = { ...record };
    enqueuePersist(() => upsertPrecheckStep({ orgId: session.orgId, examId: session.examId, sessionId: session.id, step,
      attempt: row.attempt, state: row.state, startedAt: row.startedAt, endedAt: row.endedAt, stillAssetId: row.stillAssetId,
      reasons: row.reasons ?? [], decidedVia: row.decidedVia, decidedBy: row.decidedBy, decidedAt: row.decidedAt,
      detectorVersion: row.detectorVersion, message: row.message, notes: row.notes, staffNote: row.staffNote, updatedAt: row.updatedAt }));
  }
}

function decide(store: Store, session: SessionRow, step: CheckStep, record: CheckRecord, state: CheckState,
  via: NonNullable<CheckRecord["decidedVia"]>, reasons: string[], now: number, extra: Partial<CheckRecord> = {}, eventType = EVENT[state]) {
  const next: CheckRecord = { ...record, ...extra, state, reasons, decidedVia: via, decidedAt: now };
  if (state === "failed" && !next.message) next.message = failMessage(step, reasons, record.attempt);
  if (state === "needs_review") next.message = "An invigilator will look at this.";
  if (state === "passed") delete next.message;
  save(store, session, step, next, eventType, { via, ...(reasons.length ? { reasons } : {}), ...(extra.decidedBy ? { by: extra.decidedBy } : {}) }, now);
  return next;
}

function assertOpen(store: Store, session: SessionRow) {
  if (store.exams.get(session.examId)?.status !== "OPEN") throw new ApiError("EXAM_CLOSED", "The exam is not open.", 409);
  if (closed(session)) throw new ApiError("SESSION_CLOSED", "This exam session is closed.", 409);
}

function stepParam(raw: unknown): CheckStep {
  const step = String(raw);
  if (!(CHECK_STEPS as readonly string[]).includes(step)) throw new ApiError("NOT_FOUND", "unknown check step", 404);
  return step as CheckStep;
}

/** A step the exam requires again in the middle of the exam (re-scan after a long outage, #118). */
function recheckOpen(store: Store, session: SessionRow, step: CheckStep) {
  const attempt = store.examAttempts.get(session.enrollmentId);
  return !!attempt && !attempt.receipt && attempt.sessionId === session.id && attempt.gates?.rescan_required !== undefined
    && rescanSteps(store, session.examId).includes(step);
}

/** A device opens a step's evidence window. */
export function startCheck(store: Store, session: SessionRow, step: CheckStep, kind: DeviceKind, now = Date.now()) {
  assertOpen(store, session);
  const info = STEP_INFO[step];
  if (info.on !== kind) throw new ApiError("WRONG_DEVICE", `This step is done on your ${info.on}.`, 403);
  if (step === "beacon_sync") throw new ApiError("CONFLICT", "This step is recorded automatically.", 409);
  if (inExam(session) && !recheckOpen(store, session, step)) throw new ApiError("CONFLICT", "The exam has already started.", 409);
  assertMayCapture(store, session, step);
  const record = checkRecord(session, step);
  if (record.state === "in_progress") return record; // a retried request: the window stays open
  if (record.state === "passed") throw new ApiError("CONFLICT", "This step has already passed.", 409);
  if (record.state === "submitted" || record.state === "needs_review") throw new ApiError("CONFLICT", "This step is waiting for a check.", 409);
  let attempt = record.attempt;
  if (record.state === "failed") {
    if (attempt >= MAX_ATTEMPTS) throw new ApiError("ATTEMPTS_EXHAUSTED", "No attempts left for this step. Your invigilator can approve it.", 409);
    attempt += 1;
  }
  const next: CheckRecord = { state: "in_progress", attempt, startedAt: now, updatedAt: now };
  save(store, session, step, next, "CHECK_STARTED", { performed_on: kind }, now);
  return next;
}

/**
 * A device abandons a step's open window (the candidate left the step or cancelled it): the step
 * goes back to `pending` with the same attempt number, so the next `start` opens a fresh window
 * with its own server start time instead of reusing the abandoned one (whose dead time would sit in
 * the worker's evidence). An abandoned window never counts as an attempt and never decides anything,
 * and its recordings (check clips) are discarded. Idempotent: cancelling a step that is already
 * `pending` returns it unchanged; any other state (submitted, decided) is a 409.
 */
export function cancelCheck(store: Store, session: SessionRow, step: CheckStep, kind: DeviceKind, now = Date.now(), reason?: string) {
  assertOpen(store, session);
  const info = STEP_INFO[step];
  if (info.on !== kind) throw new ApiError("WRONG_DEVICE", `This step is done on your ${info.on}.`, 403);
  const record = checkRecord(session, step);
  if (record.state === "pending") return record;
  if (record.state !== "in_progress") throw new ApiError("CONFLICT", "This step is not in progress.", 409);
  const next: CheckRecord = { state: "pending", attempt: record.attempt, updatedAt: now };
  const clips = store.clips ? discardCheckClips(store, session.id, step, record.attempt) : 0;
  save(store, session, step, next, "CHECK_CANCELLED", { performed_on: kind, started_at: record.startedAt, cancelled_at: now,
    ...(reason ? { reason } : {}), ...(clips ? { clips_discarded: clips } : {}) }, now);
  return next;
}

export const cancelSchema = z.strictObject({ reason: z.string().trim().max(200).optional() });

export const completeSchema = z.strictObject({
  ended_at: z.number().finite().optional(),
  still_base64: z.string().min(1).max(Math.ceil(300_000 / 3) * 4 + 4).optional(),
  notes: z.string().max(NOTE_MAX).optional(),
});

/** Server-side verification of pair_phone: the phone credential exists and, on LiveKit, its camera is live. */
const phonePaired = (store: Store, session: SessionRow) =>
  [...store.devices.values()].some((d) => d.kind === "phone" && !d.revoked && d.enrollmentId === session.enrollmentId);

function verifyPairPhone(store: Store, session: SessionRow): string[] {
  const reasons: string[] = [];
  if (!phonePaired(store, session)) reasons.push("phone_not_paired");
  const policy = store.capturePolicy(session.examId);
  if (policy.livekit && policy.phoneEvidence && !session.media?.streams["phone:camera"]?.live) reasons.push("phone_camera_not_live");
  return reasons;
}

/** A device closes a step's evidence window (and may attach a still). */
export function completeCheck(store: Store, session: SessionRow, step: CheckStep, kind: DeviceKind,
  body: z.infer<typeof completeSchema>, stillAssetId: string | undefined, now = Date.now()) {
  assertOpen(store, session);
  const info = STEP_INFO[step];
  if (info.on !== kind) throw new ApiError("WRONG_DEVICE", `This step is done on your ${info.on}.`, 403);
  const record = checkRecord(session, step);
  if (record.state !== "in_progress") throw new ApiError("CONFLICT", "Start this step first.", 409);
  assertMayCapture(store, session, step);
  const submitted: CheckRecord = { ...record, state: "submitted", endedAt: Math.max(now, record.startedAt ?? now), updatedAt: now,
    ...(body.ended_at !== undefined ? { clientEndedAt: body.ended_at } : {}),
    ...(stillAssetId ? { stillAssetId } : {}), ...(body.notes ? { notes: body.notes } : {}) };
  delete submitted.message;
  save(store, session, step, submitted, "CHECK_SUBMITTED", { started_at: submitted.startedAt, ended_at: submitted.endedAt, still: !!stillAssetId }, now);
  switch (info.verifier) {
    case "staff": return decide(store, session, step, submitted, "needs_review", "server", ["staff_review_required"], now);
    case "server": {
      const reasons = verifyPairPhone(store, session);
      if (reasons.length) return decide(store, session, step, submitted, "failed", "server", reasons, now);
      // Without LiveKit the server has no media state to see the phone camera: a person checks it (#118).
      if (!store.capturePolicy(session.examId).livekit) return decide(store, session, step, submitted, "needs_review", "server", ["phone_paired", "phone_media_unverified"], now);
      return decide(store, session, step, submitted, "passed", "server", ["phone_paired", "phone_camera_live"], now);
    }
    case "worker": {
      // Device-timed steps: a window too short for the task goes to a person; a long enough one waits
      // for the worker's verdict on the media inside it (a face and head movement, or speech).
      const length = submitted.endedAt! - (submitted.startedAt ?? submitted.endedAt!);
      if (length < (MIN_WINDOW_MS[step] ?? 0)) {
        return decide(store, session, step, submitted, "needs_review", "server", ["window_too_short", `window_ms:${length}`], now);
      }
      return submitted;
    }
  }
}

export const verdictSchema = z.strictObject({
  session_id: z.string().uuid(),
  step: z.enum(CHECK_STEPS),
  verdict: z.enum(["pass", "review", "fail"]),
  reasons: z.array(z.string().regex(/^[a-z0-9_.:-]{1,64}$/)).max(10),
  detector_version: z.string().regex(/^[A-Za-z0-9_.+@-]{1,60}$/),
  /** The attempt and window start (server time, from /worker/state) this verdict was computed for. */
  attempt: z.number().int().min(1).max(MAX_ATTEMPTS),
  started_at: z.number().int().nonnegative(),
});

/**
 * What the candidate reads when a step failed: what to do differently, from the verifier's reasons.
 * After the last attempt only staff can pass the step, so the message says so.
 */
export function failMessage(step: CheckStep, reasons: string[], attempt: number): string {
  if (attempt >= MAX_ATTEMPTS) return "This did not work. Your invigilator will help you.";
  if (step === "room_scan") {
    if (reasons.includes("multiple_people")) return "Someone else was seen in the room. Make sure you are alone, then scan the room again.";
    if (reasons.includes("camera_covered")) return "The camera saw almost nothing. Uncover the back camera, switch on a light, then turn slowly in a full circle.";
    return "The camera did not see the whole room. Turn slowly in a full circle, about 30 seconds for the whole turn. "
      + "Keep the phone upright at chest height with the back camera facing out, and stop where you started.";
  }
  return "This did not work. Try again.";
}

/**
 * room_scan: the phone's own report of its movement (its `complete` notes, a JSON object): the gyroscope
 * turn `gyro_deg` and how the turn went. A client hint for the worker, which compares it with the video;
 * only bounded numbers are passed on, anything else in the notes is ignored.
 */
const MOTION_FIELDS: Record<string, number> = { gyro_deg: 360, duration_ms: 600_000, max_dps: 10_000, fast_warnings: 1_000 };
export function reportedMotion(notes: string | undefined): Record<string, number> | undefined {
  if (!notes || notes[0] !== "{") return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(notes); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, max] of Object.entries(MOTION_FIELDS)) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = Math.min(value, max);
  }
  return Object.keys(out).length ? out : undefined;
}

/** The AI worker's verdict on a submitted step. */
export function workerVerdict(store: Store, examId: string, body: z.infer<typeof verdictSchema>, now = Date.now()) {
  const session = store.sessions.get(body.session_id);
  if (!session || session.examId !== examId) throw new ApiError("NOT_FOUND", "session not found in this exam", 404);
  if (STEP_INFO[body.step].verifier !== "worker") throw new ApiError("CONFLICT", "This step is not verified by the worker.", 409);
  const record = checkRecord(session, body.step);
  // A verdict computed for another attempt (a late retry) or another window must never decide this one.
  if (body.attempt !== record.attempt || body.started_at !== record.startedAt) {
    throw new ApiError("STALE_VERDICT", "This verdict is for another attempt of this step.", 409);
  }
  if (record.state !== "submitted") throw new ApiError("CONFLICT", "This step is not waiting for a verdict.", 409);
  let state: CheckState = body.verdict === "pass" ? "passed" : body.verdict === "review" ? "needs_review" : "failed";
  const reasons = [...body.reasons];
  // id_face never passes automatically: the worker counts faces, and the ID still is chosen by the
  // client, so nothing yet proves the person matches a real ID. A person approves it.
  if (state === "passed" && body.step === "id_face") {
    state = "needs_review";
    if (!record.stillAssetId) reasons.push("no_id_still");
    reasons.push("id_review_required");
  }
  return decide(store, session, body.step, record, state, "worker", reasons, now, { detectorVersion: body.detector_version });
}

/** Staff approve a step (any state but passed). Audited. */
export function approveCheck(store: Store, ctx: StaffContext, session: SessionRow, step: CheckStep, note: string | undefined, now = Date.now()) {
  if (closed(session)) throw new ApiError("SESSION_CLOSED", "This exam session is closed.", 409);
  const record = checkRecord(session, step);
  if (record.state === "passed") throw new ApiError("CONFLICT", "This step has already passed.", 409);
  const next = decide(store, session, step, record, "passed", "staff", ["staff_approved"], now,
    { decidedBy: ctx.userId, ...(note ? { staffNote: note } : {}) }, "CHECK_APPROVED");
  store.audit.push({ orgId: session.orgId, actorId: ctx.userId, action: "checks.approve",
    payload: { session_id: session.id, step, attempt: next.attempt, previous: record.state, ...(note ? textFingerprint("note", note) : {}) } });
  return next;
}

/** Staff ask for a redo: back to pending with the next attempt number. Audited. */
export function redoCheck(store: Store, ctx: StaffContext, session: SessionRow, step: CheckStep, reason: string, now = Date.now()) {
  if (closed(session)) throw new ApiError("SESSION_CLOSED", "This exam session is closed.", 409);
  if (step === "beacon_sync") throw new ApiError("CONFLICT", "This step is recorded automatically.", 409);
  const record = checkRecord(session, step);
  if (record.state === "pending") throw new ApiError("CONFLICT", "This step has not been done yet.", 409);
  if (record.attempt >= MAX_ATTEMPTS) throw new ApiError("ATTEMPTS_EXHAUSTED", `After ${MAX_ATTEMPTS} attempts this step can only be approved.`, 409);
  const next: CheckRecord = { state: "pending", attempt: record.attempt + 1, message: reason, decidedVia: "staff", decidedBy: ctx.userId, decidedAt: now, updatedAt: now };
  save(store, session, step, next, "CHECK_REDO", { by: ctx.userId, previous_attempt: record.attempt }, now);
  // The worker's baseline from the redone attempt no longer describes the candidate.
  if (step === "id_face") dropBaselines(store, session.id, ["identity_template"]);
  if (step === "gaze_calibration") dropBaselines(store, session.id, ["head_pose"]);
  store.audit.push({ orgId: session.orgId, actorId: ctx.userId, action: "checks.redo",
    payload: { session_id: session.id, step, attempt: next.attempt, previous: record.state, ...textFingerprint("reason", reason) } });
  return next;
}

/**
 * BEACON_PLAYED from the laptop is the laptop's own word that it played the beacon (#118): nothing
 * independent heard it until the phone microphone exists. When an exam lists beacon_sync, the first
 * report sends the step to staff review; otherwise it stays on the timeline only.
 */
export function noteBeaconPlayed(store: Store, sessionId: string, now = Date.now()) {
  const session = store.sessions.get(sessionId);
  if (!session || closed(session) || !requiredSteps(store, session.examId).includes("beacon_sync")) return;
  const record = checkRecord(session, "beacon_sync");
  if (record.state !== "pending") return;
  decide(store, session, "beacon_sync", { ...record, startedAt: now, endedAt: now }, "needs_review", "server", ["beacon_played", "laptop_report_only"], now);
}

/**
 * The phone's camera track went live (signed LiveKit webhook, media.ts): pair_phone passes without
 * the phone app completing it (#118). Only before the exam, and only while a phone is paired.
 */
export function notePhoneCameraLive(store: Store, sessionId: string, now = Date.now()) {
  const session = store.sessions.get(sessionId);
  if (!session || closed(session) || inExam(session) || store.exams.get(session.examId)?.status !== "OPEN") return;
  if (!requiredSteps(store, session.examId).includes("pair_phone") || !phonePaired(store, session)) return;
  const record = checkRecord(session, "pair_phone");
  if (record.state === "passed") return;
  decide(store, session, "pair_phone", { ...record, startedAt: record.startedAt ?? now, endedAt: now }, "passed", "server", ["phone_paired", "phone_camera_live"], now);
}

// ---------------------------------------------------------------- re-checks in the exam (#118)

/** A step passed at or after `since` (a re-check done in the exam). */
export function checkPassedSince(session: SessionRow, step: CheckStep, since: number) {
  const record = checkRecord(session, step);
  return record.state === "passed" && (record.decidedAt ?? 0) >= since;
}

/** Steps redone after a long outage: the room scan and the phone placement, when the exam requires them. */
export function rescanSteps(store: Store, examId: string): CheckStep[] {
  const required = requiredSteps(store, examId);
  return (["room_scan", "placement"] as CheckStep[]).filter((step) => required.includes(step));
}

const RESCAN_MESSAGE = "Your laptop was offline for a while. Scan your room and place your phone again to continue.";

/** Send the re-scan steps back to pending (next attempt) so the devices redo them. Returns the steps. */
export function requireRescan(store: Store, session: SessionRow, now = Date.now()) {
  const steps = rescanSteps(store, session.examId);
  for (const step of steps) {
    const record = checkRecord(session, step);
    // Attempts are numbered 1..3 on record; a re-check after the third reuses the last number.
    const attempt = Math.min(MAX_ATTEMPTS, record.state === "pending" ? record.attempt : record.attempt + 1);
    const next: CheckRecord = { state: "pending", attempt, message: RESCAN_MESSAGE, decidedVia: "server", decidedAt: now, updatedAt: now };
    save(store, session, step, next, "CHECK_REDO", { by: "server", reason: "rescan_after_offline", previous_attempt: record.attempt }, now);
  }
  return steps;
}

/** Staff overrode the re-scan gate: steps not yet passed again count as approved by them. */
export function waiveRecheck(store: Store, session: SessionRow, steps: CheckStep[], by: string, now = Date.now()) {
  for (const step of steps) {
    const record = checkRecord(session, step);
    if (record.state === "passed") continue;
    decide(store, session, step, record, "passed", "staff", ["staff_override"], now, { decidedBy: by }, "CHECK_APPROVED");
  }
}

// ---------------------------------------------------------------- worker timeouts

function* overdue(store: Store, now: number) {
  for (const session of store.sessions.values()) {
    const checks = (session as WithChecks).checks;
    if (!checks) continue;
    for (const step of WORKER_STEPS) {
      const r = checks[step];
      if (r?.state === "submitted" && now - r.updatedAt > WORKER_VERDICT_TIMEOUT_MS) yield { session, step, record: r };
    }
  }
}
export function checksDue(store: Store, now = Date.now()) {
  return !overdue(store, now).next().done;
}
/** Submitted steps the worker never answered go to staff review. */
export function checksTick(store: Store, now = Date.now()) {
  for (const { session, step, record } of [...overdue(store, now)]) {
    decide(store, session, step, record, "needs_review", "timeout", ["worker_timeout"], now);
  }
}

/**
 * What the worker needs per session: worker-verified steps with an open or closed window, and,
 * until the exam starts, the gaze_calibration window (its Tier 1 head-pose baseline, #100).
 */
export function workerChecks(session: SessionRow) {
  const out = [];
  for (const step of WORKER_STEPS) {
    const r = (session as WithChecks).checks?.[step];
    if (r && (r.state === "in_progress" || r.state === "submitted")) {
      const motion = step === "room_scan" ? reportedMotion(r.notes) : undefined;
      out.push({ step, state: r.state, attempt: r.attempt, started_at: r.startedAt ?? null, ended_at: r.endedAt ?? null,
        ...(motion ? { motion } : {}) });
    }
  }
  // A passed calibration stays listed until the exam starts (the head-pose baseline); at most one entry per step.
  const calibration = (session as WithChecks).checks?.gaze_calibration;
  if (calibration?.startedAt && !inExam(session) && calibration.state === "passed") {
    out.push({ step: "gaze_calibration" as CheckStep, state: calibration.state, attempt: calibration.attempt,
      started_at: calibration.startedAt, ended_at: calibration.endedAt ?? null });
  }
  return out;
}

// ---------------------------------------------------------------- routes

export function installPrechecks(app: Express, store: Store, cfg: AppConfig, staffFrom: (req: Request) => StaffContext) {
  const handle = (fn: (req: Request, res: Parameters<RequestHandler>[1]) => unknown): RequestHandler => async (req, res, next) => {
    try { await fn(req, res); } catch (error) { next(error); }
  };

  /** A device of one kind, by its credential; a laptop must also come through the managed-desktop ingress. */
  const device = (req: Request, kind: DeviceKind) => {
    const sessionId = String(req.params.id);
    const credential = req.get("X-Device-Credential-Id");
    const secret = /^Bearer ([^\s]{1,256})$/.exec(req.get("Authorization") || "")?.[1];
    if (!credential || !secret || !store.authenticateDevice(sessionId, credential, secret, kind)) {
      throw new ApiError("AUTH_DENIED", "invalid device credential", 401);
    }
    if (kind === "laptop") {
      const fingerprint = managedFingerprint(cfg, req);
      if (fingerprint && fingerprint !== store.devices.get(credential)?.managedFingerprint) {
        throw new ApiError("DESKTOP_REQUIRED", "This enrollment belongs to a different managed computer.", 403);
      }
    }
    return store.sessions.get(sessionId)!;
  };

  const storeStill = async (session: SessionRow, step: CheckStep, data: string | undefined) => {
    if (data === undefined) return undefined;
    if (!STEP_INFO[step].still) throw new ApiError("VALIDATION", "This step does not take a photo.", 400);
    const { storage, quotas } = evidenceServices(cfg, store);
    const { blob, hash } = await validateStill(data);
    if (!storage) {
      if (cfg.production) throw new ApiError("UNAVAILABLE", "private evidence storage is not configured", 503);
      return undefined; // development without EVIDENCE_DIR: the window is recorded, the photo is not kept
    }
    quotas.check(session.orgId, blob.length);
    const receipt = store.presignUpload(session.id, "image/jpeg", blob.length, hash, "precheck");
    try { await storage.put(receipt.asset_id, blob); }
    catch (error) {
      store.media.delete(receipt.asset_id);
      if (error instanceof ApiError) throw error;
      throw new ApiError("UNAVAILABLE", "photo storage is unavailable; retry later", 503);
    }
    const asset = store.verifyMedia(receipt.asset_id, true, hash, true);
    (asset as typeof asset & { purpose?: string }).purpose = "precheck";
    quotas.add(session.orgId, blob.length);
    store.audit.push({ orgId: session.orgId, action: "checks.still", payload: { session_id: session.id, step, asset_id: receipt.asset_id } });
    return receipt.asset_id as string;
  };

  const routes = (prefix: string, kind: DeviceKind) => {
    app.get(`${prefix}/:id/checks`, handle((req, res) => {
      res.json(deviceView(store, device(req, kind)));
    }));
    app.post(`${prefix}/:id/checks/:step/start`, handle((req, res) => {
      const session = device(req, kind);
      const step = stepParam(req.params.step);
      const record = startCheck(store, session, step, kind);
      res.json({ step, state: record.state, started_at: record.startedAt });
    }));
    app.post(`${prefix}/:id/checks/:step/cancel`, handle((req, res) => {
      const session = device(req, kind);
      const step = stepParam(req.params.step);
      const body = parseBody(cancelSchema, req.body ?? {}, "cancel");
      const record = cancelCheck(store, session, step, kind, Date.now(), body.reason || undefined);
      res.json({ step, state: record.state, attempt: record.attempt });
    }));
    app.post(`${prefix}/:id/checks/:step/complete`, handle(async (req, res) => {
      const session = device(req, kind);
      const step = stepParam(req.params.step);
      const body = parseBody(completeSchema, req.body ?? {}, "check result");
      // Check the transition before storing anything, so a refused request leaves no photo behind.
      assertOpen(store, session);
      if (STEP_INFO[step].on !== kind) throw new ApiError("WRONG_DEVICE", `This step is done on your ${STEP_INFO[step].on}.`, 403);
      if (checkRecord(session, step).state !== "in_progress") throw new ApiError("CONFLICT", "Start this step first.", 409);
      assertMayCapture(store, session, step);
      const stillAssetId = await storeStill(session, step, body.still_base64);
      const record = completeCheck(store, session, step, kind, body, stillAssetId);
      res.json({ step, state: record.state });
    }));
  };
  routes("/api/v1/sessions", "phone");
  routes("/api/v1/desktop", "laptop");

  // ---- staff
  const staffSession = (req: Request, permission: string) => {
    const ctx = staffFrom(req);
    const session = store.sessions.get(String(req.params.id));
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, session.orgId);
    return { ctx: store.requireOnExam(ctx, permission, session.examId), session };
  };
  app.get("/api/v1/exams/:id/checks", handle((req, res) => {
    const ctx = staffFrom(req);
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    store.requireOnExam(ctx, "session.read", exam.id);
    const cursor = req.query.cursor === undefined ? 0 : Number(req.query.cursor);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new ApiError("VALIDATION", "invalid cursor", 400);
    const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : undefined;
    res.json(examChecks(store, exam.id, { cursor, sessionId }));
  }));
  app.post("/api/v1/sessions/:id/checks/:step/approve", handle((req, res) => {
    const { ctx, session } = staffSession(req, "checks.review");
    const step = stepParam(req.params.step);
    const body = parseBody(z.strictObject({ note: z.string().trim().max(NOTE_MAX).optional() }), req.body ?? {}, "approval");
    const record = approveCheck(store, ctx, session, step, body.note || undefined);
    res.json({ step, state: record.state, attempt: record.attempt });
  }));
  app.post("/api/v1/sessions/:id/checks/:step/redo", handle((req, res) => {
    const { ctx, session } = staffSession(req, "checks.review");
    const step = stepParam(req.params.step);
    const body = parseBody(z.strictObject({ reason: z.string().trim().min(1).max(NOTE_MAX) }), req.body ?? {}, "redo request");
    const record = redoCheck(store, ctx, session, step, body.reason);
    res.json({ step, state: record.state, attempt: record.attempt });
  }));

  // ---- worker (exam-scoped credential, same verification as the other worker routes)
  app.post("/api/v1/exams/:id/worker/check-results", handle((req, res) => {
    const exam = store.exams.get(String(req.params.id));
    const claims = workerCredentialFor(store, req.get("authorization"), String(req.params.id));
    if (!claims || !exam) throw new ApiError("AUTH_DENIED", "invalid worker credential", 401);
    if (exam.status !== "OPEN") throw new ApiError("EXAM_CLOSED", "The exam is not open.", 409);
    const body = parseBody(verdictSchema, req.body, "check result");
    const record = workerVerdict(store, exam.id, body);
    store.audit.push({ orgId: exam.orgId, action: "checks.worker_verdict",
      payload: { session_id: body.session_id, step: body.step, verdict: body.verdict, state: record.state, credentialId: claims.id } });
    res.json({ session_id: body.session_id, step: body.step, state: record.state, attempt: record.attempt });
  }));

  // The still attached to a submitted id_face step, for the worker's ID-photo comparison (#100).
  // Only while the step waits for the worker's verdict; every read is audited.
  app.get("/api/v1/exams/:id/worker/check-still", handle(async (req, res) => {
    const exam = store.exams.get(String(req.params.id));
    const claims = workerCredentialFor(store, req.get("authorization"), String(req.params.id));
    if (!claims || !exam) throw new ApiError("AUTH_DENIED", "invalid worker credential", 401);
    if (exam.status !== "OPEN") throw new ApiError("EXAM_CLOSED", "The exam is not open.", 409);
    const query = parseBody(z.strictObject({ session_id: z.string().uuid(), step: z.literal("id_face") }), req.query, "still request");
    const session = store.sessions.get(query.session_id);
    if (!session || session.examId !== exam.id) throw new ApiError("NOT_FOUND", "session not found in this exam", 404);
    const record = checkRecord(session, query.step);
    if (record.state !== "submitted" || !record.stillAssetId) throw new ApiError("NOT_FOUND", "no still waiting for a verdict", 404);
    const { storage } = evidenceServices(cfg, store);
    if (!storage) throw new ApiError("NOT_FOUND", "no still stored", 404);
    let blob: Buffer;
    try { blob = await storage.get(record.stillAssetId); }
    catch { throw new ApiError("UNAVAILABLE", "the still could not be read", 503); }
    // A read route (no write transaction): the row waits in the deferred audit inbox (#122).
    store.auditAccess({ orgId: exam.orgId, action: "checks.worker_still_read",
      payload: { session_id: session.id, step: query.step, asset_id: record.stillAssetId, credentialId: claims.id } });
    res.set("Cache-Control", "no-store").type("image/jpeg").send(blob);
  }));
}
