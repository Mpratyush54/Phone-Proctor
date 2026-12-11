import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type RequestHandler } from "express";
import { mediaEnabled, type AppConfig } from "./config.js";
import { ApiError, sessionErased, type BeaconChirp, type SessionMedia, type StaffContext, type Store } from "./store.js";
import { managedFingerprint, requireDesktop } from "./desktop.js";
import { candidateAdmission } from "./admission.js";
import { noteParticipant, recordGrant, staffIdentity, tokenIdentity } from "./media-revoke.js";
import { applyEgressWebhook } from "./clips.js";
import { notePhoneCameraLive } from "./prechecks.js";
import { requireConsent, sourceCapability, streamConsented } from "./consent-gate.js";

/**
 * Live media over LiveKit (zero-trust plan, #94/#96/#97/#98).
 *
 * Student devices are untrusted cameras: they receive publish-only tokens restricted to
 * the track sources the exam policy allows, and never subscribe. Staff receive
 * subscribe-only, hidden tokens for exams within their scope. Stream health comes only
 * from LiveKit webhooks signed with the API secret; nothing a device says is trusted.
 */

export const MEDIA_TOKEN_TTL_S = 600;
/**
 * The AI worker connects with its token at once and asks for a new one on every reconnect, so its
 * hidden, room-wide token only needs to outlive the connect (#122): a leaked one is soon useless.
 */
export const WORKER_MEDIA_TOKEN_TTL_S = 120;
/**
 * Screen-code window (#118): a code is valid for its own 6 s window plus SCREEN_CODE_SKEW_MS after
 * it, which covers the display refresh (the desktop app and the candidate page fetch the next code
 * at `valid_until`) and the phone-to-worker latency. A relay of the screen to another room must
 * therefore get the code onto the phone within about 8 s at worst (previously 24 s). The worker
 * samples the phone camera about once a second, so a 6 s window still gives it several reads.
 */
export const SCREEN_CODE_WINDOW_MS = 6_000;
export const SCREEN_CODE_SKEW_MS = 2_000;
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
// `session:device:kind`, and since #129 a per-token suffix (`:<hex>`, media-revoke.ts tokenIdentity).
/** A device participant: `session:device:kind`, with the per-token suffix of #129 (`:hex`). Groups: session, device, kind. */
export const IDENTITY = new RegExp(`^(${UUID}):(${UUID}):(laptop|phone)(?::[0-9a-f]{8,32})?$`, "i");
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
  /** Token lifetime (default MEDIA_TOKEN_TTL_S). */
  ttlS?: number;
}

/** LiveKit access token (https://docs.livekit.io/home/get-started/authentication/). */
export function accessToken(cfg: Pick<AppConfig, "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">, grant: MediaGrant, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const exp = iat + (grant.ttlS ?? MEDIA_TOKEN_TTL_S);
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

/**
 * True when `code` is the session's code for the window containing `at`, or for the window before
 * it while `at` is within SCREEN_CODE_SKEW_MS of that window's end (never the whole previous window).
 */
export function verifyScreenCode(store: Store, sessionId: string, code: unknown, at = Date.now()): boolean {
  if (typeof code !== "string") return false;
  const normalized = Buffer.from(code.trim().toUpperCase());
  if (normalized.length !== SCREEN_CODE_LENGTH) return false;
  const window = Math.floor(at / SCREEN_CODE_WINDOW_MS);
  const windows = at - window * SCREEN_CODE_WINDOW_MS < SCREEN_CODE_SKEW_MS ? [window, window - 1] : [window];
  let match = false;
  for (const key of store.keyring.keys("screen-code")) {
    for (const w of windows) {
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
  // Audible fallback follows the exam policy (media routes); a device never chooses it.
  beacon.audibleFallback = audible;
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
  room?: { name?: string }; participant?: { identity?: string; sid?: string }; track?: { source?: string | number; sid?: string; name?: string };
};

/**
 * The phone's camera tracks are named by role (#115). The room view is `phone-room` (the back camera,
 * since the 2026-12-11 product decision put the main view on the front camera, facing the candidate)
 * or `phone-front` from older apps, whose cameras had the opposite roles. Every other camera track
 * (`phone-main`, `phone-back` from older apps, or unnamed) is the desk view, `phone:camera`.
 */
export const PHONE_ROOM_TRACK = "phone-room";
/** The room view's name from phone apps before the role swap (their front camera). */
export const PHONE_FRONT_TRACK = "phone-front";
export const PHONE_ROOM_TRACKS: ReadonlySet<string> = new Set([PHONE_ROOM_TRACK, PHONE_FRONT_TRACK]);
/**
 * Logical streams that are tracked but never reported lost or restored. The phone's room view is
 * muted between short glances on most phones and absent on some; the desk view (`phone:camera`)
 * alone says whether the phone's camera stream is lost.
 */
export const AUXILIARY_STREAMS = new Set(["phone:front"]);

const SID = /^[A-Za-z0-9_-]{1,64}$/;
const TRACKS_KEPT = 200;
const LEFT_KEPT = 50;
const STAFF_IDENTITY = new RegExp(`^staff:(${UUID}):(${UUID}|local)(?::[0-9a-f]{8,32})?$`, "i");

/** A staff participant joining or leaving an exam room (live desk coverage, #111). */
export function staffWebhook(event: WebhookEvent) {
  const type = String(event.event || "");
  if (type !== "participant_joined" && type !== "participant_left") return;
  const identity = String(event.participant?.identity || "");
  const room = ROOM.exec(String(event.room?.name || ""));
  if (!STAFF_IDENTITY.test(identity) || !room) return;
  return { identity, examId: room[1].toLowerCase(), joined: type === "participant_joined" };
}

/** A track's logical stream: `kind:source`, except the phone's room-view camera, which is `phone:front` (a legacy key name: the room view, whichever lens carries it). */
export function streamOf(track: { kind: string; source: string; view?: string }) {
  return track.view === "front" ? `${track.kind}:front` : `${track.kind}:${track.source}`;
}

/** Which logical streams have at least one live track. */
function liveStreams(media: SessionMedia) {
  const live = new Set<string>();
  for (const track of Object.values(media.tracks ?? {})) if (track.live) live.add(streamOf(track));
  return live;
}

/**
 * Apply one verified webhook event. Health is tracked per participant and track SID: a removed
 * track stays as a tombstone (LiveKit never reuses a SID), a participant that left stays recorded,
 * and events are ordered by createdAt. A logical stream (`laptop:camera`, `phone:camera`, ...) is
 * live while any of its tracks is live, so a replacement device's new track is never undone by
 * the old device's late leave. Replays and stale events change nothing. Events without a track
 * SID fall back to one track per identity and source; events with the same timestamp apply in
 * arrival order.
 *
 * The phone publishes two camera tracks (#115): `phone-main` (front camera; `phone-back` from older
 * apps), the desk view (`phone:camera`), and `phone-room` (back camera; `phone-front` from older apps),
 * the room view (`phone:front`, auxiliary: never reported lost). A camera track without a name
 * (older apps) is the desk view.
 *
 * Nothing is applied to an erased or purged session (#150 item 4).
 *
 * `synthetic`: an event the room reconciliation inferred from a listing (media-reconcile.ts), not one
 * LiveKit sent. It never tombstones (#133): a track or participant it marks gone is not recorded as
 * removed or departed, so a later listing (or webhook) that still shows it brings it back.
 */
export function applyWebhook(store: Store, event: WebhookEvent, now = Date.now(), options: { synthetic?: boolean } = {}) {
  const type = String(event.event || "");
  if (!["track_published", "track_unpublished", "participant_left"].includes(type)) return { applied: false, reason: "ignored" };
  const rawIdentity = String(event.participant?.identity || "");
  const identity = IDENTITY.exec(rawIdentity);
  const room = ROOM.exec(String(event.room?.name || ""));
  if (!identity || !room) return { applied: false, reason: "not a device" };
  const [, sessionId, deviceId, kindRaw] = identity;
  const kind = kindRaw.toLowerCase() as MediaKind;
  const session = store.sessions.get(sessionId.toLowerCase());
  const device = store.devices.get(deviceId.toLowerCase());
  if (!session || session.examId !== room[1].toLowerCase() || !device || device.kind !== kind || device.enrollmentId !== session.enrollmentId) {
    return { applied: false, reason: "unknown participant" };
  }
  // Erased or purged (#150 item 4): its media state was deleted and stays deleted, whatever LiveKit
  // still reports (the eviction's own participant_left, a late event, a room listing).
  if (sessionErased(store, session)) return { applied: false, reason: "erased" };
  const who = rawIdentity.toLowerCase();
  const media = session.media ??= { streams: {}, seen: [] };
  const tracks = media.tracks ??= {};
  const left = media.left ??= {};
  const eventId = typeof event.id === "string" && event.id ? event.id.slice(0, 100) : undefined;
  if (eventId && media.seen.includes(eventId)) return { applied: false, reason: "duplicate" };
  const created = Number(event.createdAt);
  const at = Number.isFinite(created) && created > 0 ? Math.min(created * 1000, now) : now;
  const participant = typeof event.participant?.sid === "string" && SID.test(event.participant.sid) ? event.participant.sid : undefined;
  const leftKey = participant ?? `id:${who}`;
  const before = liveStreams(media);
  const stale = (reason: string) => ({ applied: false, reason });

  const synthetic = options.synthetic === true;
  if (type === "participant_left") {
    if (!synthetic) left[leftKey] = Math.max(left[leftKey] ?? 0, at);
    for (const track of Object.values(tracks)) {
      if (track.identity !== who || !track.live || track.at > at) continue;
      if (participant && track.participant && track.participant !== participant) continue;
      track.live = false;
      track.at = at;
      if (!synthetic) track.removedAt = at;
    }
  } else {
    const source = trackSource(event.track?.source);
    const front = kind === "phone" && source === "camera" && PHONE_ROOM_TRACKS.has(String(event.track?.name ?? "")) ? { view: "front" as const } : {};
    const sid = typeof event.track?.sid === "string" && SID.test(event.track.sid) ? event.track.sid : undefined;
    const key = sid ?? `${who}|${source}${front.view ? "|front" : ""}`;
    const track = tracks[key];
    if (track && track.at > at) return stale("stale");
    if (type === "track_unpublished") {
      tracks[key] = { ...(track ?? { identity: who, participant, kind, source, real: !!sid, ...front }), live: false, at, ...(synthetic ? {} : { removedAt: at }) };
    } else {
      if (device.revoked) return stale("revoked device");
      if (track?.live) return stale("already live");
      // A removed track SID never comes back; a SID-less fallback track can, once the removal is older.
      if (track?.removedAt !== undefined && (track.real || track.removedAt > at)) return stale("stale");
      const goneAt = left[leftKey];
      if (goneAt !== undefined && (participant !== undefined || goneAt > at)) return stale("participant left");
      tracks[key] = { identity: who, participant, kind, source, live: true, at, real: !!sid, ...front };
    }
  }
  if (eventId) {
    media.seen.push(eventId);
    if (media.seen.length > WEBHOOK_SEEN) media.seen.splice(0, media.seen.length - WEBHOOK_SEEN);
  }
  // Bounded history: drop the oldest tombstones and departures.
  const keys = Object.keys(tracks);
  if (keys.length > TRACKS_KEPT) {
    for (const key of keys.filter((k) => !tracks[k].live).sort((a, b) => tracks[a].at - tracks[b].at).slice(0, keys.length - TRACKS_KEPT)) delete tracks[key];
  }
  const departed = Object.keys(left);
  if (departed.length > LEFT_KEPT) for (const key of departed.sort((a, b) => left[a] - left[b]).slice(0, departed.length - LEFT_KEPT)) delete left[key];

  const after = liveStreams(media);
  // Loss counts whenever the candidate is meant to be in the exam (#128): also while the laptop is
  // DEGRADED or reconnecting, or before staff recover it. A stream lost while paused is picked up
  // when the exam resumes (signals.ts `absentOnResume`).
  const inExam = session.desired === "IN_EXAM" && !CLOSED.has(session.observed);
  const recorded: string[] = [];
  for (const stream of new Set([...before, ...after])) {
    const was = before.has(stream), is = after.has(stream);
    if (was === is) continue;
    const [streamKind, streamSource] = stream.split(":");
    const row = media.streams[stream];
    if (was) {
      media.streams[stream] = { live: false, at };
      if (!inExam || AUXILIARY_STREAMS.has(stream)) continue;
      media.streams[stream].lostAt = at;
      store.recordServerEvent(session.id, "STREAM_LOST", { kind: streamKind, source: streamSource, stream,
        reason: type === "participant_left" ? "participant_left" : "track_unpublished" }, at);
      recorded.push("STREAM_LOST");
    } else {
      if (row?.lostAt !== undefined) {
        store.recordServerEvent(session.id, "STREAM_RESTORED", { kind: streamKind, source: streamSource, stream, lost_ms: Math.max(0, at - row.lostAt) }, at);
        recorded.push("STREAM_RESTORED");
      }
      media.streams[stream] = { live: true, at };
      // The phone camera is live: that is the media evidence pair_phone needs (#118).
      if (stream === "phone:camera") notePhoneCameraLive(store, session.id, now);
    }
  }
  return { applied: true, recorded };
}

// ---------------------------------------------------------------- routes

/** The managed-desktop binding (gateway key + client fingerprint), enforced wherever it is configured. */
function requireManagedBinding(cfg: AppConfig, req: Request, bound: string | undefined) {
  if (managedFingerprint(cfg, req)) return; // production: already checked against the device by deviceSession
  const key = cfg.DESKTOP_GATEWAY_KEY;
  if (!bound && !(key && key.length >= 32)) return;
  const presented = req.get("X-Desktop-Gateway-Key") || "";
  const fingerprint = (req.get("X-Desktop-Client-Fingerprint") || "").toLowerCase();
  const keyOk = !!key && key.length >= 32 && presented.length === key.length && timingSafeEqual(Buffer.from(presented), Buffer.from(key));
  if (!keyOk || !/^[a-f0-9]{40,64}$/.test(fingerprint) || (bound !== undefined && fingerprint !== bound) || (bound === undefined && !!key)) {
    throw new ApiError("DESKTOP_REQUIRED", "The screen code is only available to the institution-managed exam computer.", 403);
  }
}

/** Laptop-only routes. They live under /api/v1/desktop/ so the managed-desktop ingress (mTLS) carries them. */
export const LAPTOP_MEDIA_ROUTES = [
  ["POST", "/api/v1/desktop/:id/media/token"],
  ["GET", "/api/v1/desktop/:id/beacon-schedule"],
  ["GET", "/api/v1/desktop/:id/screen-code"],
] as const;
/** Phone route: phones are not managed computers and must not need a client certificate. */
export const PHONE_MEDIA_ROUTES = [["POST", "/api/v1/sessions/:id/media/token"]] as const;

export interface MediaHooks {
  /** A staff participant joined or left an exam room (signed webhook). */
  staffMedia?: (identity: string, examId: string, joined: boolean) => void;
}

export function installMedia(app: Express, store: Store, cfg: AppConfig, staffFrom: (req: Request) => StaffContext, hooks: MediaHooks = {}) {
  const handle = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    try { fn(req, res, next); } catch (error) { next(error); }
  };
  const configured = () => {
    if (!mediaEnabled(cfg)) throw new ApiError("UNAVAILABLE", "Live media is not configured.", 503);
    return cfg.LIVEKIT_URL!.trim();
  };

  /** A device of one kind, authenticated by its credential; a laptop must also come through the managed-desktop ingress. */
  const deviceSession = (req: Request, kind: MediaKind) => {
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
    return { session: store.sessions.get(sessionId)!, credential };
  };

  const mediaToken = (kind: MediaKind): RequestHandler => handle((req, res) => {
    const { session, credential } = deviceSession(req, kind);
    const url = configured();
    if (store.exams.get(session.examId)?.status !== "OPEN") throw new ApiError("CONFLICT", "This exam is not open.", 409);
    if (!mayPublish(session)) throw new ApiError("CONFLICT", "Live media is only available during the exam and its pre-exam checks.", 409);
    store.requireGuardianConsent(session.enrollmentId);
    const policySources = allowedSources(store, session.examId, kind);
    if (!policySources.length) throw new ApiError("CONFLICT", "The exam policy does not allow live media from this device.", 409);
    // Each source needs the candidate's latest answer to its notice to be a yes (#123).
    const sources = policySources.filter((source) => streamConsented(store, session.id, `${kind}:${source}`));
    if (!sources.length) requireConsent(store, session.id, kind, sourceCapability(kind, policySources[0])!);
    // One identity per token (#129): a withdrawn or revoked token cannot rejoin under a newer grant.
    const identity = tokenIdentity(`${session.id}:${credential}:${kind}`);
    const room = roomName(session.examId);
    const issued = accessToken(cfg, { identity, room, canPublish: true, canSubscribe: false, sources,
      metadata: JSON.stringify({ session_id: session.id, kind }) });
    recordGrant(store, { room, identity, examId: session.examId, orgId: session.orgId, kind: "device", sessionId: session.id, deviceId: credential, sources,
      expiresAt: Date.parse(issued.expires_at) });
    res.json({ url, room, identity, sources, ...issued });
  });
  // Device publish tokens: the laptop through the managed-desktop path, the paired phone on its own path.
  app.post("/api/v1/desktop/:id/media/token", mediaToken("laptop"));
  app.post("/api/v1/sessions/:id/media/token", mediaToken("phone"));

  /**
   * Beacon schedule (#97), the same rules for the desktop app and the candidate page: an open
   * exam whose policy uses the beacon, a session in the exam. Audible fallback is a server policy
   * (`audio_beacon_audible`), never something a student device can ask for.
   */
  const beacon = (session: { id: string; examId: string; desired: string; observed: string }, rawCount: unknown) => {
    const policy = mediaPolicy(store, session.examId);
    if (!policy.open || !policy.audioBeacon) throw new ApiError("CONFLICT", "The exam policy does not use the audio beacon.", 409);
    if (session.desired !== "IN_EXAM" || session.observed !== "IN_EXAM") throw new ApiError("CONFLICT", "The audio beacon only plays during the exam.", 409);
    const raw = rawCount === undefined ? 5 : Number(rawCount);
    if (!Number.isInteger(raw) || raw < 1 || raw > 20) throw new ApiError("VALIDATION", "count must be 1 to 20", 400);
    return beaconSchedule(store, session.id, raw, policy.audioBeaconAudible);
  };

  app.get("/api/v1/desktop/:id/beacon-schedule", handle((req, res) => {
    res.json(beacon(deviceSession(req, "laptop").session, req.query.count));
  }));

  // Laptop screen code: drawn by the desktop app in a small window that stays visible in the
  // screen stream while the exam window itself is excluded from capture.
  app.get("/api/v1/desktop/:id/screen-code", handle((req, res) => {
    const { session, credential } = deviceSession(req, "laptop");
    // The code proves which screen the phone sees, so it is handed only to the bound managed computer
    // (#118): wherever the desktop gateway is configured, even outside production, and whenever the
    // device was enrolled through it, the request must carry the gateway key and that device's fingerprint.
    requireManagedBinding(cfg, req, store.devices.get(credential)?.managedFingerprint);
    if (!mayPublish(session)) throw new ApiError("CONFLICT", "The screen code is only shown during the exam and its pre-exam checks.", 409);
    const now = Date.now();
    const current = screenCode(store, session.id, now);
    res.json({ code: current.code, valid_until: current.valid_until, server_time: now, window_ms: SCREEN_CODE_WINDOW_MS });
  }));

  // Staff subscribe token for one exam's room. The identity is fixed per staff sign-in so that
  // ending that access (unassignment, logout, expiry, exam close) can remove the participant.
  app.post("/api/v1/exams/:id/media/token", handle((req, res) => {
    const ctx = staffFrom(req);
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    store.requireOnExam(ctx, "session.live_view", exam.id);
    if (exam.status === "CLOSED") throw new ApiError("CONFLICT", "This exam is closed.", 409);
    const url = configured();
    const identity = tokenIdentity(staffIdentity(ctx.userId, ctx.staffSessionId));
    const room = roomName(exam.id);
    const issued = accessToken(cfg, { identity, room, canPublish: false, canSubscribe: true, hidden: true });
    recordGrant(store, { room, identity, examId: exam.id, orgId: exam.orgId, kind: "staff", userId: ctx.userId, staffSessionId: ctx.staffSessionId,
      expiresAt: Date.parse(issued.expires_at) });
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
    // Egress results for evidence clips (clips.ts).
    if ((event as { egressInfo?: unknown }).egressInfo) { res.json(applyEgressWebhook(store, event as { egressInfo?: unknown })); return; }
    // A participant joining (or publishing) without a live grant, or with a revoked token, is evicted (#129).
    noteParticipant(store, event);
    const staff = staffWebhook(event);
    if (staff) {
      hooks.staffMedia?.(staff.identity, staff.examId, staff.joined);
      res.json({ applied: true, recorded: [] });
      return;
    }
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
    res.json(beacon(candidateSession(req), req.query.count));
  }));
}
