import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type RequestHandler } from "express";
import { mediaEnabled, type AppConfig } from "./config.js";
import { ApiError, type BeaconChirp, type StaffContext, type Store } from "./store.js";
import { managedFingerprint, requireDesktop } from "./desktop.js";
import { candidateAdmission } from "./admission.js";

/**
 * Live media over LiveKit (zero-trust plan, #94/#96/#97/#98).
 *
 * Student devices are untrusted cameras: they receive publish-only tokens restricted to
 * the track sources the exam policy allows, and never subscribe. Staff receive
 * subscribe-only, hidden tokens for exams within their scope. Stream health comes only
 * from LiveKit webhooks signed with the API secret; nothing a device says is trusted.
 */

export const MEDIA_TOKEN_TTL_S = 600;
export const SCREEN_CODE_WINDOW_MS = 12_000;
/** 32 symbols without 0/O and 1/I: base32 that a camera or a person cannot misread. */
export const SCREEN_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const SCREEN_CODE_LENGTH = 6;
export const BEACON_MIN_GAP_MS = 20_000;
export const BEACON_MAX_GAP_MS = 90_000;
const BEACON_KEEP = 2000;
const WEBHOOK_SEEN = 200;
const CLOCK_LEEWAY_S = 60;

export type MediaKind = "laptop" | "phone";
export type TrackSource = "camera" | "microphone" | "screen_share" | "screen_share_audio";

export const roomName = (examId: string) => `exam-${examId}`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const IDENTITY = new RegExp(`^(${UUID}):(${UUID}):(laptop|phone)$`, "i");
const ROOM = new RegExp(`^exam-(${UUID})$`, "i");

// ---------------------------------------------------------------- JWT (HS256), as LiveKit uses it

const b64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

export function signJwt(secret: string, claims: Record<string, unknown>): string {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
}

/** Verify an HS256 JWT (signature, nbf, exp with a small leeway). Returns its claims or undefined. */
export function verifyJwt(secret: string, token: unknown, now = Date.now()): Record<string, unknown> | undefined {
  if (typeof token !== "string" || token.length > 8192) return;
  const parts = token.split(".");
  if (parts.length !== 3) return;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (header?.alg !== "HS256") return;
    const expected = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
    const given = Buffer.from(parts[2], "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return;
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return;
    const seconds = now / 1000;
    if (typeof claims.exp === "number" && claims.exp + CLOCK_LEEWAY_S < seconds) return;
    if (typeof claims.nbf === "number" && claims.nbf - CLOCK_LEEWAY_S > seconds) return;
    return claims;
  } catch { return; }
}

export interface MediaGrant {
  identity: string; room: string; name?: string; metadata?: string;
  canPublish: boolean; canSubscribe: boolean; sources?: TrackSource[]; hidden?: boolean;
}

/** LiveKit access token (https://docs.livekit.io/home/get-started/authentication/). */
export function accessToken(cfg: Pick<AppConfig, "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">, grant: MediaGrant, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const exp = iat + MEDIA_TOKEN_TTL_S;
  const video: Record<string, unknown> = {
    room: grant.room, roomJoin: true, canPublish: grant.canPublish, canSubscribe: grant.canSubscribe,
    canPublishData: false, canUpdateOwnMetadata: false,
  };
  if (grant.canPublish) video.canPublishSources = grant.sources ?? [];
  if (grant.hidden) video.hidden = true;
  const token = signJwt(cfg.LIVEKIT_API_SECRET!, {
    iss: cfg.LIVEKIT_API_KEY, sub: grant.identity, jti: `${grant.identity}:${randomBytes(6).toString("hex")}`,
    nbf: iat - 5, iat, exp, video, ...(grant.name ? { name: grant.name } : {}), ...(grant.metadata ? { metadata: grant.metadata } : {}),
  });
  return { token, expires_at: new Date(exp * 1000).toISOString() };
}

/** A webhook Authorization header: signed by our API secret and issued by our API key. */
export function webhookClaims(cfg: Pick<AppConfig, "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">, authorization: string | undefined, now = Date.now()) {
  if (!cfg.LIVEKIT_API_KEY || !cfg.LIVEKIT_API_SECRET || !authorization) return;
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  const claims = verifyJwt(cfg.LIVEKIT_API_SECRET, token, now);
  if (!claims || claims.iss !== cfg.LIVEKIT_API_KEY || typeof claims.sha256 !== "string") return;
  return claims as Record<string, unknown> & { sha256: string };
}

// ---------------------------------------------------------------- policy

/** Media-relevant policy, read from the stored exam policy body. */
export function mediaPolicy(store: Store, examId: string) {
  const base = store.capturePolicy(examId);
  return { ...base, transport: base.livekit ? "livekit" as const : "preview" as const };
}

/** Track sources a device may publish under the current policy. */
export function allowedSources(store: Store, examId: string, kind: MediaKind): TrackSource[] {
  const policy = mediaPolicy(store, examId);
  if (!policy.open || policy.transport !== "livekit") return [];
  if (kind === "phone") return policy.camera && policy.phoneEvidence ? ["camera"] : [];
  const sources: TrackSource[] = [];
  if (policy.camera) sources.push("camera");
  if (policy.screen) sources.push("screen_share");
  if (policy.microphone) sources.push("microphone");
  return sources;
}

const CLOSED = new Set(["ENDED", "BLOCKED"]);
/** In the exam, or in the pre-exam checks before it starts. Paused and closed sessions do not publish. */
function mayPublish(session: { desired: string; observed: string }) {
  if (CLOSED.has(session.desired) || CLOSED.has(session.observed)) return false;
  if (session.desired === "PAUSED" || session.observed === "PAUSED") return false;
  return ["READY", "DEGRADED", "IN_EXAM"].includes(session.observed) && ["READY", "IN_EXAM"].includes(session.desired);
}

// ---------------------------------------------------------------- rotating screen code (#96)

function codeFor(key: Buffer, sessionId: string, window: number) {
  const mac = createHmac("sha256", key).update(`screen-code.v1:${sessionId}:${window}`).digest();
  let bits = mac.readUInt32BE(0);
  let out = "";
  for (let i = 0; i < SCREEN_CODE_LENGTH; i++) {
    out += SCREEN_CODE_ALPHABET[(bits >>> 27) & 31];
    bits = (bits << 5) >>> 0;
  }
  return out;
}

export function screenCode(store: Store, sessionId: string, at = Date.now()) {
  const window = Math.floor(at / SCREEN_CODE_WINDOW_MS);
  return { code: codeFor(store.keyring.current("screen-code").key, sessionId, window), window, valid_until: (window + 1) * SCREEN_CODE_WINDOW_MS };
}

/** True when `code` is the session's code for the window containing `at` or the one before it. */
export function verifyScreenCode(store: Store, sessionId: string, code: unknown, at = Date.now()): boolean {
  if (typeof code !== "string") return false;
  const normalized = Buffer.from(code.trim().toUpperCase());
  if (normalized.length !== SCREEN_CODE_LENGTH) return false;
  const window = Math.floor(at / SCREEN_CODE_WINDOW_MS);
  let match = false;
  for (const key of store.keyring.keys("screen-code")) {
    for (const w of [window, window - 1]) {
      const expected = Buffer.from(codeFor(key, sessionId, w));
      if (timingSafeEqual(expected, normalized)) match = true;
    }
  }
  return match;
}

// ---------------------------------------------------------------- audio beacon (#97)

export function signBeacon(store: Store, sessionId: string, chirps: BeaconChirp[], audibleFallback: boolean) {
  const { id, key } = store.keyring.current("beacon");
  const body = JSON.stringify({ v: 1, session_id: sessionId, audible_fallback: audibleFallback,
    chirps: chirps.map((c) => [c.seq, c.at, c.freq_hz, c.fallback_freq_hz, c.duration_ms]) });
  return { key_id: id, signature: createHmac("sha256", key).update(`beacon.v1:${id}:` + body).digest("base64url") };
}

export function verifyBeacon(store: Store, sessionId: string, chirps: BeaconChirp[], audibleFallback: boolean, keyId: string, signature: string) {
  const key = store.keyring.find("beacon", keyId);
  if (!key || typeof signature !== "string") return false;
  const body = JSON.stringify({ v: 1, session_id: sessionId, audible_fallback: audibleFallback,
    chirps: chirps.map((c) => [c.seq, c.at, c.freq_hz, c.fallback_freq_hz, c.duration_ms]) });
  const expected = Buffer.from(createHmac("sha256", key).update(`beacon.v1:${keyId}:` + body).digest("base64url"));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * The next `count` chirps for a session, extending its stored schedule with server-random
 * times (20–90 s apart) and near-ultrasonic frequencies. Issued chirps are kept so the
 * server can later match both devices' recordings against them.
 */
export function beaconSchedule(store: Store, sessionId: string, count: number, audible: boolean, now = Date.now()) {
  const session = store.sessions.get(sessionId);
  if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
  const beacon = session.beacon ??= { chirps: [], audibleFallback: false };
  if (audible) beacon.audibleFallback = true;
  // A chirp less than 2 s away may not be scheduled in time by the laptop; it still counts as issued.
  let upcoming = beacon.chirps.filter((c) => c.at > now + 2000);
  while (upcoming.length < count) {
    const last = beacon.chirps.at(-1);
    const from = Math.max(last?.at ?? 0, now);
    const chirp: BeaconChirp = {
      seq: (last?.seq ?? 0) + 1,
      at: from + randomInt(BEACON_MIN_GAP_MS, BEACON_MAX_GAP_MS + 1),
      freq_hz: randomInt(18_500, 19_501),
      fallback_freq_hz: randomInt(2_000, 4_001),
      duration_ms: 150,
    };
    beacon.chirps.push(chirp);
    upcoming = [...upcoming, chirp];
  }
  if (beacon.chirps.length > BEACON_KEEP) beacon.chirps.splice(0, beacon.chirps.length - BEACON_KEEP);
  const chirps = upcoming.slice(0, count);
  return { session_id: sessionId, server_time: now, audible_fallback: beacon.audibleFallback, chirps,
    ...signBeacon(store, sessionId, chirps, beacon.audibleFallback) };
}

// ---------------------------------------------------------------- webhook processing (#98)

const SOURCE_NAMES: Record<string, TrackSource> = {
  CAMERA: "camera", MICROPHONE: "microphone", SCREEN_SHARE: "screen_share", SCREEN_SHARE_AUDIO: "screen_share_audio",
  1: "camera", 2: "microphone", 3: "screen_share", 4: "screen_share_audio",
};
function trackSource(raw: unknown): string {
  return SOURCE_NAMES[String(raw).toUpperCase()] ?? "unknown";
}

export type WebhookEvent = {
  event?: string; id?: string; createdAt?: string | number;
  room?: { name?: string }; participant?: { identity?: string }; track?: { source?: string | number; sid?: string };
};

/** Apply one verified webhook event. Idempotent: replays and stale (out-of-order) events change nothing. */
export function applyWebhook(store: Store, event: WebhookEvent, now = Date.now()) {
  const type = String(event.event || "");
  if (!["track_published", "track_unpublished", "participant_left"].includes(type)) return { applied: false, reason: "ignored" };
  const identity = IDENTITY.exec(String(event.participant?.identity || ""));
  const room = ROOM.exec(String(event.room?.name || ""));
  if (!identity || !room) return { applied: false, reason: "not a device" };
  const [, sessionId, deviceId, kindRaw] = identity;
  const kind = kindRaw.toLowerCase() as MediaKind;
  const session = store.sessions.get(sessionId.toLowerCase());
  const device = store.devices.get(deviceId.toLowerCase());
  if (!session || session.examId !== room[1].toLowerCase() || !device || device.kind !== kind || device.enrollmentId !== session.enrollmentId) {
    return { applied: false, reason: "unknown participant" };
  }
  const media = session.media ??= { streams: {}, seen: [] };
  const eventId = typeof event.id === "string" && event.id ? event.id.slice(0, 100) : undefined;
  if (eventId && media.seen.includes(eventId)) return { applied: false, reason: "duplicate" };
  if (eventId) {
    media.seen.push(eventId);
    if (media.seen.length > WEBHOOK_SEEN) media.seen.splice(0, media.seen.length - WEBHOOK_SEEN);
  }
  const created = Number(event.createdAt);
  const at = Number.isFinite(created) && created > 0 ? Math.min(created * 1000, now) : now;
  const inExam = session.desired === "IN_EXAM" && session.observed === "IN_EXAM";
  const recorded: string[] = [];
  const lose = (key: string, source: string, reason: string) => {
    const stream = media.streams[key];
    if (!stream?.live || stream.at > at) return;
    stream.live = false;
    stream.at = at;
    delete stream.lostAt;
    if (!inExam) return;
    stream.lostAt = at;
    store.recordServerEvent(session.id, "STREAM_LOST", { kind, source, stream: key, reason }, at);
    recorded.push("STREAM_LOST");
  };
  if (type === "participant_left") {
    for (const key of Object.keys(media.streams)) if (key.startsWith(kind + ":")) lose(key, key.slice(kind.length + 1), "participant_left");
  } else {
    const source = trackSource(event.track?.source);
    const key = `${kind}:${source}`;
    if (type === "track_unpublished") lose(key, source, "track_unpublished");
    else {
      const stream = media.streams[key];
      if (stream && stream.at > at) return { applied: false, reason: "stale" };
      if (stream?.live) return { applied: false, reason: "already live" };
      if (stream?.lostAt !== undefined) {
        store.recordServerEvent(session.id, "STREAM_RESTORED", { kind, source, stream: key, lost_ms: Math.max(0, at - stream.lostAt) }, at);
        recorded.push("STREAM_RESTORED");
      }
      media.streams[key] = { live: true, at };
    }
  }
  return { applied: true, recorded };
}

// ---------------------------------------------------------------- routes

export function installMedia(app: Express, store: Store, cfg: AppConfig, staffFrom: (req: Request) => StaffContext) {
  const handle = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    try { fn(req, res, next); } catch (error) { next(error); }
  };
  const configured = () => {
    if (!mediaEnabled(cfg)) throw new ApiError("UNAVAILABLE", "Live media is not configured.", 503);
    return cfg.LIVEKIT_URL!.trim();
  };

  // Device (laptop or paired phone) publish token.
  app.post("/api/v1/sessions/:id/media/token", handle((req, res) => {
    const sessionId = String(req.params.id);
    const credential = req.get("X-Device-Credential-Id");
    const secret = /^Bearer ([^\s]{1,256})$/.exec(req.get("Authorization") || "")?.[1];
    if (!credential || !secret || !store.authenticateDevice(sessionId, credential, secret)) {
      throw new ApiError("AUTH_DENIED", "invalid device credential", 401);
    }
    const device = store.devices.get(credential)!;
    const kind = device.kind;
    if (kind === "laptop") {
      const fingerprint = managedFingerprint(cfg, req);
      if (fingerprint && fingerprint !== device.managedFingerprint) throw new ApiError("DESKTOP_REQUIRED", "This enrollment belongs to a different managed computer.", 403);
    }
    const url = configured();
    const session = store.sessions.get(sessionId)!;
    if (!mayPublish(session)) throw new ApiError("CONFLICT", "Live media is only available during the exam and its pre-exam checks.", 409);
    const sources = allowedSources(store, session.examId, kind);
    if (!sources.length) throw new ApiError("CONFLICT", "The exam policy does not allow live media from this device.", 409);
    const identity = `${session.id}:${credential}:${kind}`;
    const room = roomName(session.examId);
    const issued = accessToken(cfg, { identity, room, canPublish: true, canSubscribe: false, sources,
      metadata: JSON.stringify({ session_id: session.id, kind }) });
    res.json({ url, room, identity, sources, ...issued });
  }));

  /** A laptop's own session, authenticated by its device credential (not the candidate browser). */
  const laptopSession = (req: Request) => {
    const sessionId = String(req.params.id);
    const credential = req.get("X-Device-Credential-Id");
    const secret = /^Bearer ([^\s]{1,256})$/.exec(req.get("Authorization") || "")?.[1];
    if (!credential || !secret || !store.authenticateDevice(sessionId, credential, secret, "laptop")) {
      throw new ApiError("AUTH_DENIED", "invalid device credential", 401);
    }
    const fingerprint = managedFingerprint(cfg, req);
    if (fingerprint && fingerprint !== store.devices.get(credential)?.managedFingerprint) {
      throw new ApiError("DESKTOP_REQUIRED", "This enrollment belongs to a different managed computer.", 403);
    }
    return store.sessions.get(sessionId)!;
  };

  // Laptop beacon schedule (#97): the desktop app plays the chirps itself, only in an active exam whose policy asks for it.
  app.get("/api/v1/sessions/:id/beacon-schedule", handle((req, res) => {
    const session = laptopSession(req);
    const policy = mediaPolicy(store, session.examId);
    if (!policy.open || !policy.audioBeacon) throw new ApiError("CONFLICT", "The exam policy does not use the audio beacon.", 409);
    if (session.desired !== "IN_EXAM" || session.observed !== "IN_EXAM") throw new ApiError("CONFLICT", "The audio beacon only plays during the exam.", 409);
    const raw = req.query.count === undefined ? 5 : Number(req.query.count);
    if (!Number.isInteger(raw) || raw < 1 || raw > 20) throw new ApiError("VALIDATION", "count must be 1 to 20", 400);
    res.json(beaconSchedule(store, session.id, raw, req.query.fallback === "audible"));
  }));

  // Laptop screen code: drawn by the desktop app in a small window that stays visible in the
  // screen stream while the exam window itself is excluded from capture.
  app.get("/api/v1/sessions/:id/screen-code", handle((req, res) => {
    const session = laptopSession(req);
    if (!mayPublish(session)) throw new ApiError("CONFLICT", "The screen code is only shown during the exam and its pre-exam checks.", 409);
    const now = Date.now();
    const current = screenCode(store, session.id, now);
    res.json({ code: current.code, valid_until: current.valid_until, server_time: now, window_ms: SCREEN_CODE_WINDOW_MS });
  }));

  // Staff subscribe token for one exam's room.
  app.post("/api/v1/exams/:id/media/token", handle((req, res) => {
    const ctx = staffFrom(req);
    store.require(ctx, "session.live_view");
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    store.assertExamScope(ctx, exam.id);
    const url = configured();
    const identity = `staff:${ctx.userId}:${randomBytes(4).toString("hex")}`;
    const room = roomName(exam.id);
    const issued = accessToken(cfg, { identity, room, canPublish: false, canSubscribe: true, hidden: true });
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "media.subscribe_token", payload: { examId: exam.id } });
    res.json({ url, room, identity, ...issued });
  }));

  // LiveKit webhook: Authorization is a JWT signed with the API secret carrying the body's SHA-256.
  app.post("/api/v1/media/livekit-webhook", express.raw({ type: () => true, limit: "64kb" }), handle((req, res) => {
    if (!mediaEnabled(cfg)) throw new ApiError("NOT_FOUND", "route not found", 404);
    const claims = webhookClaims(cfg, req.get("authorization"));
    if (!claims) throw new ApiError("AUTH_DENIED", "invalid webhook signature", 401);
    if (!Buffer.isBuffer(req.body)) throw new ApiError("VALIDATION", "webhook body must be application/webhook+json", 415);
    const digest = createHash("sha256").update(req.body).digest();
    const presented = Buffer.from(claims.sha256, "base64");
    if (presented.length !== digest.length || !timingSafeEqual(presented, digest)) throw new ApiError("AUTH_DENIED", "invalid webhook signature", 401);
    let event: WebhookEvent;
    try { event = JSON.parse(req.body.toString("utf8")); } catch { throw new ApiError("VALIDATION", "invalid webhook body", 400); }
    if (!event || typeof event !== "object") throw new ApiError("VALIDATION", "invalid webhook body", 400);
    res.json(applyWebhook(store, event));
  }));

  const candidateSession = (req: Request) => {
    const desktop = requireDesktop(store, req, cfg);
    const denied = candidateAdmission(store, req, desktop);
    if (denied && "status" in denied) throw new ApiError(denied.code, denied.error, denied.status);
    return desktop.session;
  };

  app.get("/api/v1/candidate/screen-code", handle((req, res) => {
    const session = candidateSession(req);
    const now = Date.now();
    const current = screenCode(store, session.id, now);
    res.json({ code: current.code, valid_until: current.valid_until, server_time: now, window_ms: SCREEN_CODE_WINDOW_MS });
  }));

  app.get("/api/v1/candidate/beacon-schedule", handle((req, res) => {
    const session = candidateSession(req);
    const raw = req.query.count === undefined ? 5 : Number(req.query.count);
    if (!Number.isInteger(raw) || raw < 1 || raw > 20) throw new ApiError("VALIDATION", "count must be 1 to 20", 400);
    res.json(beaconSchedule(store, session.id, raw, req.query.fallback === "audible"));
  }));
}
