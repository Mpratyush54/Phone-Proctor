import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { z } from "zod";
import type { SessionChecks } from "./prechecks.js";
import { ApiError, type Store } from "./store.js";
import { workerCredentialFor } from "./triage.js";
import { parseBody } from "./validation.js";
import { streamConsented } from "./consent-gate.js";

/**
 * AI worker baselines (#113): what the worker derives from a session's pre-exam checks and needs
 * again after it restarts.
 *
 * | kind                  | derived from                         | content                                    |
 * | --------------------- | ------------------------------------ | ------------------------------------------ |
 * | `identity_template`   | id_face selfie window (SFace)        | 128 float32, L2-normalised (biometric)     |
 * | `head_pose`           | gaze_calibration window (YuNet+PnP)  | median yaw/pitch and their spread, and of the gaze angles (head + eyes) when read |
 * | `placement_reference` | first in-exam phone frame, and again | 160 px wide grayscale PNG of the phone's   |
 * |                       | after staff accept a new placement   | view, plus the screen-code badge box       |
 * |                       | (one per phone view, `camera`)       | (desk view only)                           |
 *
 * The phone's two cameras (#115) are two views: `back` (desk view, screen code) and `front` (room view).
 * Each keeps its own placement reference, in its own slot (`placement_reference`, `placement_reference:front`).
 * The `camera` values name the slot, not the lens: since 2026-12-11 the desk view is the phone's front
 * camera and the room view its back camera, and the values stay so stored references keep matching.
 *
 * The control plane is the source of truth: the worker PUTs a baseline once it derives it and GETs
 * a session's baselines on (re)join, with its exam-scoped credential. Content is sealed with the
 * keyring purpose `worker-baseline` (AES-256-GCM, AAD bound to the session and kind), so neither
 * the checkpoint key nor a copied ciphertext opens it for another session. Baselines live in their
 * own store map, never on the session row, so no console view or stream can carry them.
 *
 * Lifetime: deleted when the session ends or is blocked and when the exam closes (server tick and
 * retention job), with the candidate's data on erasure, and listed in the candidate's data export.
 * A baseline needs the candidate's yes to the notice of the camera it comes from (SLOT_STREAM): it is
 * refused without it and dropped when that notice is withdrawn (#129).
 */

export const BASELINE_KINDS = ["identity_template", "head_pose", "placement_reference"] as const;
export type BaselineKind = (typeof BASELINE_KINDS)[number];
/** The phone's two views (#115): `back` is the desk view, `front` the room view (slot names, not lenses). Each has its own placement reference. */
export type PhoneCamera = "back" | "front";
/**
 * Where a session's baselines are kept: one per kind, and one placement reference per phone camera.
 * The back camera's slot keeps the plain kind name, so references stored before #115 stay valid.
 * The worker state lists slots, so a restarted worker knows which camera's reference it lacks.
 */
export const BASELINE_SLOTS = ["identity_template", "head_pose", "placement_reference", "placement_reference:front"] as const;
export type BaselineSlot = (typeof BASELINE_SLOTS)[number];
export const slotOf = (kind: BaselineKind, camera?: PhoneCamera): BaselineSlot =>
  kind === "placement_reference" && camera === "front" ? "placement_reference:front" : kind;
/** The camera stream each slot is derived from; its consent notice governs the baseline (#129). */
export const SLOT_STREAM: Record<BaselineSlot, string> = {
  identity_template: "laptop:camera", head_pose: "laptop:camera", placement_reference: "phone:camera", "placement_reference:front": "phone:front",
};

export type SealedBaseline = {
  kind: BaselineKind;
  /** placement_reference of the phone's room view; absent for the desk view (the default) and other kinds. */
  camera?: "front";
  orgId: string;
  examId: string;
  /** `wb1.<key id>.<iv>.<tag>.<data>` (base64 parts). */
  sealed: string;
  detectorVersion: string;
  /** Pre-exam check attempt the baseline came from (identity_template, head_pose). */
  attempt?: number;
  /** placement_reference: the placement acceptance it belongs to (0 = the initial view). */
  acceptedAt?: number;
  /** SHA-256 of the plaintext: lets an export or audit name what is held without revealing it. */
  sha256: string;
  storedAt: number;
};
export type SessionBaselines = Partial<Record<BaselineSlot, SealedBaseline>>;
const slotOfRow = (row: SealedBaseline) => slotOf(row.kind, row.camera);

const IDENTITY_BYTES = 128 * 4;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_MAX_BYTES = 64 * 1024;
const base64 = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);

const identityData = base64.max(Math.ceil(IDENTITY_BYTES / 3) * 4).superRefine((value, ctx) => {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== IDENTITY_BYTES) { ctx.addIssue({ code: "custom", message: "must be 128 float32 values" }); return; }
  let norm = 0;
  for (let i = 0; i < 128; i++) {
    const v = bytes.readFloatLE(i * 4);
    if (!Number.isFinite(v)) { ctx.addIssue({ code: "custom", message: "must be finite" }); return; }
    norm += v * v;
  }
  if (Math.abs(Math.sqrt(norm) - 1) > 0.05) ctx.addIssue({ code: "custom", message: "must be L2-normalised" });
});
const angle = z.number().finite().min(-180).max(180);
const spread = z.number().finite().positive().max(90);
const headPoseData = z.strictObject({ yaw: angle, pitch: angle, yaw_std: spread, pitch_std: spread, samples: z.number().int().min(1).max(100_000),
  // Gaze angles (head pose plus the eyes, ai_worker/facemesh.py) over the same window, when the worker read the eyes.
  gaze_yaw: angle.optional(), gaze_pitch: angle.optional(), gaze_yaw_std: spread.optional(), gaze_pitch_std: spread.optional(),
  gaze_samples: z.number().int().min(0).max(100_000).optional() });
const coordinate = z.number().int().min(0).max(16_384);
const placementData = z.strictObject({
  png_base64: base64.max(Math.ceil(PNG_MAX_BYTES / 3) * 4).refine((value) => Buffer.from(value, "base64").subarray(0, 8).equals(PNG_MAGIC), "must be a PNG"),
  frame_width: z.number().int().min(16).max(16_384),
  ignore_box: z.tuple([coordinate, coordinate, coordinate, coordinate]).nullable(),
});

export const putSchema = z.discriminatedUnion("kind", [
  z.strictObject({ session_id: z.string().uuid(), kind: z.literal("identity_template"), data: identityData, detector_version: z.string().regex(/^[A-Za-z0-9_.+@-]{1,60}$/) }),
  z.strictObject({ session_id: z.string().uuid(), kind: z.literal("head_pose"), data: headPoseData, detector_version: z.string().regex(/^[A-Za-z0-9_.+@-]{1,60}$/) }),
  z.strictObject({ session_id: z.string().uuid(), kind: z.literal("placement_reference"), data: placementData, accepted_at: z.number().int().min(0),
    /** Which phone camera the reference is for (#115); back when absent (workers before #115). */
    camera: z.enum(["back", "front"]).optional(),
    detector_version: z.string().regex(/^[A-Za-z0-9_.+@-]{1,60}$/) }),
]);
export type BaselinePut = z.infer<typeof putSchema>;

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;

const aad = (keyId: string, sessionId: string, slot: BaselineSlot) => Buffer.from(`worker-baseline:${keyId}:${sessionId}:${slot}`);

/** Seal plaintext JSON with the current `worker-baseline` key, bound to the session and slot (kind, and camera for a front reference). */
export function sealBaseline(store: Store, sessionId: string, slot: BaselineSlot, data: unknown): { sealed: string; sha256: string } {
  const { id, key } = store.keyring.current("worker-baseline");
  const plain = Buffer.from(JSON.stringify(data), "utf8");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(id, sessionId, slot));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { sealed: ["wb1", id, iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join("."),
    sha256: createHash("sha256").update(plain).digest("hex") };
}

/** Open a sealed baseline; undefined when its key is not configured or it was moved or altered. */
export function openBaseline(store: Store, sessionId: string, row: SealedBaseline): unknown {
  const parts = row.sealed.split(".");
  if (parts.length !== 5 || parts[0] !== "wb1") return undefined;
  const [, keyId, iv, tag, body] = parts;
  const key = store.keyring.find("worker-baseline", keyId);
  if (!key) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    decipher.setAAD(aad(keyId, sessionId, slotOfRow(row)));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8"));
  } catch { return undefined; }
}

const checksOf = (session: SessionRow) => (session as SessionRow & { checks?: SessionChecks }).checks ?? {};
const closedSession = (s: SessionRow) => ["ENDED", "BLOCKED"].includes(s.desired) || ["ENDED", "BLOCKED"].includes(s.observed);
/** The exam has started for this session (running or paused): its identity and pose baselines are fixed. */
const started = (s: SessionRow) => ["IN_EXAM", "PAUSED"].includes(s.desired) || ["IN_EXAM", "PAUSED"].includes(s.observed);
/** Pre-exam check each baseline kind comes from, and the step states it may be stored in. */
const SOURCE: Partial<Record<BaselineKind, { step: "id_face" | "gaze_calibration"; states: string[] }>> = {
  identity_template: { step: "id_face", states: ["submitted", "passed", "needs_review"] },
  head_pose: { step: "gaze_calibration", states: ["submitted", "passed"] },
};

/** Slots stored for a session (the worker state lists them so a restarted worker knows what to fetch). */
export function baselineKinds(store: Store, sessionId: string): BaselineSlot[] {
  const rows = store.workerBaselines.get(sessionId);
  return rows ? BASELINE_SLOTS.filter((slot) => rows[slot]) : [];
}

/**
 * Store (or replace) a baseline from the worker. Rules, so a leaked worker credential cannot
 * quietly swap who the candidate is: a template or pose baseline needs its pre-exam step to have
 * been submitted, and once the exam started for the session an existing one is never replaced; a
 * placement reference belongs to the session's current placement acceptance, one per acceptance
 * and phone camera.
 */
export function putBaseline(store: Store, examId: string, body: BaselinePut, now = Date.now()): SealedBaseline {
  const session = store.sessions.get(body.session_id);
  if (!session || session.examId !== examId) throw new ApiError("NOT_FOUND", "session not found in this exam", 404);
  if (closedSession(session)) throw new ApiError("SESSION_CLOSED", "This exam session is closed.", 409);
  const front = body.kind === "placement_reference" && body.camera === "front";
  const slot = slotOf(body.kind, front ? "front" : undefined);
  // #129: a baseline is derived from a camera stream; the candidate's answer to its notice must be a yes.
  if (!streamConsented(store, session.id, SLOT_STREAM[slot])) {
    throw new ApiError("CONSENT_REQUIRED", "The candidate has not agreed to (or withdrew) the camera this baseline comes from.", 403);
  }
  const existing = store.workerBaselines.get(session.id)?.[slot];
  let attempt: number | undefined, acceptedAt: number | undefined;
  if (body.kind === "placement_reference") {
    acceptedAt = body.accepted_at;
    if (acceptedAt !== (session.placementAcceptedAt ?? 0)) throw new ApiError("STALE", "This reference is for an earlier placement.", 409);
    if (existing && existing.acceptedAt === acceptedAt) throw new ApiError("CONFLICT", "A reference for this placement is already stored.", 409);
  } else {
    const source = SOURCE[body.kind]!;
    const record = checksOf(session)[source.step];
    if (!record || !source.states.includes(record.state)) throw new ApiError("CONFLICT", `The ${source.step} check has not been submitted.`, 409);
    if (existing && started(session)) throw new ApiError("CONFLICT", "The exam has started: this baseline can no longer be replaced.", 409);
    attempt = record.attempt;
  }
  const { sealed, sha256 } = sealBaseline(store, session.id, slot, body.data);
  const row: SealedBaseline = { kind: body.kind, ...(front ? { camera: "front" as const } : {}), orgId: session.orgId, examId, sealed, sha256,
    detectorVersion: body.detector_version, ...(attempt !== undefined ? { attempt } : {}), ...(acceptedAt !== undefined ? { acceptedAt } : {}), storedAt: now };
  const rows = store.workerBaselines.get(session.id) ?? {};
  rows[slot] = row;
  store.workerBaselines.set(session.id, rows);
  return row;
}

/** The view slot a placement reference row names (`back`, the desk view, unless stored for the room view); undefined for other kinds. */
const cameraOf = (row: SealedBaseline): PhoneCamera | undefined => row.kind === "placement_reference" ? row.camera ?? "back" : undefined;

/**
 * Decrypted baselines of one session for the worker (rows that no longer open are left out and
 * their slots listed as unreadable). Placement references carry their `camera`.
 */
export function readBaselines(store: Store, sessionId: string) {
  const rows = store.workerBaselines.get(sessionId) ?? {};
  const out: Array<Record<string, unknown>> = [];
  const unreadable: BaselineSlot[] = [];
  for (const slot of BASELINE_SLOTS) {
    const row = rows[slot];
    if (!row) continue;
    const data = openBaseline(store, sessionId, row);
    if (data === undefined) { unreadable.push(slot); continue; }
    const camera = cameraOf(row);
    out.push({ kind: row.kind, ...(camera ? { camera } : {}), data, detector_version: row.detectorVersion, stored_at: row.storedAt,
      ...(row.attempt !== undefined ? { attempt: row.attempt } : {}), ...(row.acceptedAt !== undefined ? { accepted_at: row.acceptedAt } : {}) });
  }
  return { baselines: out, unreadable };
}

/** Delete some (default: all) baselines of a session. Returns how many were deleted. */
export function dropBaselines(store: Store, sessionId: string, slots: readonly BaselineSlot[] = BASELINE_SLOTS): number {
  const rows = store.workerBaselines.get(sessionId);
  if (!rows) return 0;
  let dropped = 0;
  for (const slot of slots) if (rows[slot]) { delete rows[slot]; dropped += 1; }
  if (!BASELINE_SLOTS.some((slot) => rows[slot])) store.workerBaselines.delete(sessionId);
  return dropped;
}

/** Sessions whose baselines must go now: the session ended or was blocked, the exam is not open, or the rows are orphaned. */
function* expired(store: Store) {
  for (const sessionId of store.workerBaselines.keys()) {
    const session = store.sessions.get(sessionId);
    if (!session || closedSession(session) || store.exams.get(session.examId)?.status !== "OPEN") yield sessionId;
  }
}

/** Stored slots of a session whose camera notice is no longer a yes (#129: withdrawn consent drops them). */
function withdrawnSlots(store: Store, sessionId: string): BaselineSlot[] {
  const rows = store.workerBaselines.get(sessionId);
  return rows ? BASELINE_SLOTS.filter((slot) => rows[slot] && !streamConsented(store, sessionId, SLOT_STREAM[slot])) : [];
}

export function baselinesDue(store: Store): boolean {
  if (!expired(store).next().done) return true;
  for (const sessionId of store.workerBaselines.keys()) if (withdrawnSlots(store, sessionId).length) return true;
  return false;
}

/**
 * The candidate withdrew a camera notice (consent.ts, #129): drop the baselines derived from that
 * camera now (the face template and head pose with the laptop camera, a placement reference with the
 * phone's video). One audit row, kinds and ids only. Returns how many were dropped.
 */
export function dropWithdrawnBaselines(store: Store, sessionId: string, now = Date.now()): number {
  const slots = withdrawnSlots(store, sessionId);
  if (!slots.length) return 0;
  const orgId = Object.values(store.workerBaselines.get(sessionId) ?? {})[0]?.orgId ?? store.sessions.get(sessionId)?.orgId ?? "";
  const count = dropBaselines(store, sessionId, slots);
  store.audit.push({ orgId, action: "worker.baselines_deleted", payload: { reason: "consent_withdrawn", session_ids: [sessionId], slots, at: new Date(now).toISOString() } });
  return count;
}

/** Delete expired baselines (one audit row per organisation, ids and counts only). Returns the count. */
export function sweepBaselines(store: Store, now = Date.now()): number {
  const byOrg = new Map<string, string[]>();
  let count = 0;
  for (const sessionId of [...expired(store)]) {
    const orgId = Object.values(store.workerBaselines.get(sessionId) ?? {})[0]?.orgId ?? store.sessions.get(sessionId)?.orgId ?? "";
    count += dropBaselines(store, sessionId);
    byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), sessionId]);
  }
  for (const [orgId, sessionIds] of byOrg) {
    store.audit.push({ orgId, action: "worker.baselines_deleted", payload: { reason: "session_or_exam_closed", session_ids: sessionIds, at: new Date(now).toISOString() } });
  }
  // A withdrawal the consent route did not see through (for example one restored from an older checkpoint).
  for (const sessionId of [...store.workerBaselines.keys()]) count += dropWithdrawnBaselines(store, sessionId, now);
  return count;
}

/** Export rows for the candidate's data export: what is held, when and by which detector, with its content. */
export function exportBaselines(store: Store, sessionIds: Iterable<string>) {
  const out: Array<Record<string, unknown>> = [];
  for (const sessionId of sessionIds) {
    const rows = store.workerBaselines.get(sessionId) ?? {};
    for (const row of BASELINE_SLOTS.flatMap((slot) => rows[slot] ? [rows[slot]!] : [])) {
      const kind = row.kind;
      const data = openBaseline(store, sessionId, row) as Record<string, unknown> | string | undefined;
      out.push({ session_id: sessionId, kind, camera: cameraOf(row) ?? null, stored_at: new Date(row.storedAt).toISOString(), detector_version: row.detectorVersion,
        attempt: row.attempt ?? null, placement_accepted_at: row.acceptedAt ?? null, sha256: row.sha256,
        content: kind === "identity_template" && typeof data === "string" ? { float32_le_base64: data, dimensions: 128 } : data ?? null });
    }
  }
  return out;
}

// ---------------------------------------------------------------- routes

export function installWorkerBaselines(app: Express, store: Store) {
  const handle = (fn: (req: Request, res: Parameters<RequestHandler>[1]) => unknown): RequestHandler => (req, res, next) => {
    try { fn(req, res); } catch (error) { next(error); }
  };
  const worker = (req: Request) => {
    const exam = store.exams.get(String(req.params.id));
    const claims = workerCredentialFor(store, req.get("authorization"), String(req.params.id));
    if (!claims || !exam) throw new ApiError("AUTH_DENIED", "invalid worker credential", 401);
    if (exam.status !== "OPEN") throw new ApiError("EXAM_CLOSED", "The exam is not open.", 409);
    return { exam, claims };
  };

  /** Store a baseline the worker derived. Audited without its content. */
  app.put("/api/v1/exams/:id/worker/baselines", handle((req, res) => {
    const { exam, claims } = worker(req);
    const body = parseBody(putSchema, req.body, "baseline");
    const row = putBaseline(store, exam.id, body);
    const camera = cameraOf(row);
    store.audit.push({ orgId: exam.orgId, action: "worker.baseline_stored", payload: { session_id: body.session_id, kind: body.kind,
      ...(camera ? { camera } : {}), attempt: row.attempt ?? null, accepted_at: row.acceptedAt ?? null, sha256: row.sha256, credentialId: claims.id } });
    res.set("Cache-Control", "no-store").json({ session_id: body.session_id, kind: body.kind, ...(camera ? { camera } : {}), stored_at: row.storedAt });
  }));

  /** A session's baselines for a (re)joining worker. Every read is audited. */
  app.get("/api/v1/exams/:id/worker/baselines", handle((req, res) => {
    const { exam, claims } = worker(req);
    const query = parseBody(z.strictObject({ session_id: z.string().uuid() }), req.query, "baseline request");
    const session = store.sessions.get(query.session_id);
    if (!session || session.examId !== exam.id) throw new ApiError("NOT_FOUND", "session not found in this exam", 404);
    if (closedSession(session)) throw new ApiError("SESSION_CLOSED", "This exam session is closed.", 409);
    const result = readBaselines(store, session.id);
    store.auditAccess({ orgId: exam.orgId, action: "worker.baselines_read", payload: { session_id: session.id,
      kinds: baselineKinds(store, session.id).filter((slot) => !result.unreadable.includes(slot)), unreadable: result.unreadable, credentialId: claims.id } });
    res.set("Cache-Control", "no-store").json({ session_id: session.id, ...result });
  }));
}
