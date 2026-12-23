import type { Express, Request } from "express";
import type { AppConfig } from "./config.js";
import { isLoopbackHost } from "./config.js";
import { managedFingerprint } from "./desktop.js";
import { AttemptLimiter } from "./rate-limit.js";
import { ApiError, PHONE_LOST_AFTER_MS, type Store } from "./store.js";

/**
 * Phone pairing from the candidate's own laptop.
 *
 * The signed-in desktop app asks for a pairing code for its own session (device credential, like the
 * other /desktop routes) and shows it as the same QR code / deep link the staff console shows:
 *   phoneproctor://pair?v=1&o=<urlencoded origin>&s=<session uuid>&c=<code>
 * It polls the phone's state, and the exam cannot start while a phone the policy requires is not
 * paired and talking to the server (assertPhoneReady, called by Store.acceptCommand on EXAM_START).
 * Losing the phone during the exam is handled by the existing phone gate (assessment.ts); this
 * module only reports it so the laptop can offer to pair again.
 */

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;
export type PhoneState = "not_required" | "not_paired" | "paired" | "connected" | "lost";

/** Pairing codes one laptop may get per session in RATE_WINDOW_MS (a code lives 5 minutes; the app renews about every 4.5). */
export const PAIRING_CODES_PER_WINDOW = 10;
export const RATE_WINDOW_MS = 10 * 60_000;

const CLOSED = new Set(["ENDED", "BLOCKED"]);
const IN_EXAM = new Set(["IN_EXAM", "PAUSED"]);

/** The exam policy asks for the phone camera (the same rule the staff pairing route applies). */
export function phoneRequired(store: Store, examId: string) {
  const policy = store.capturePolicy(examId);
  return policy.camera && policy.phoneEvidence;
}

const pairedPhone = (store: Store, session: SessionRow) =>
  [...store.devices.values()].some((d) => d.kind === "phone" && !d.revoked && d.enrollmentId === session.enrollmentId);

/**
 * The phone as the laptop and the console see it. `connected`: a paired phone polled within the
 * phone-lost window (and, on LiveKit, its camera track is live). `paired`: paired, not heard from yet
 * (or, on LiveKit, camera not live yet). `lost`: paired but silent past the window, or flagged lost.
 */
export function phoneReadiness(store: Store, session: SessionRow, now = Date.now()) {
  const required = phoneRequired(store, session.examId);
  const policy = store.capturePolicy(session.examId);
  const streaming = session.media?.streams["phone:camera"]?.live === true;
  const seen = session.phoneSeenAt;
  const fresh = seen !== undefined && now - seen < PHONE_LOST_AFTER_MS;
  let state: PhoneState;
  if (!pairedPhone(store, session)) state = "not_paired";
  else if (session.phoneLost || (seen !== undefined && !fresh)) state = "lost";
  else if (fresh && (!policy.livekit || streaming)) state = "connected";
  else state = "paired";
  return {
    required,
    state: required || state !== "not_paired" ? state : "not_required" as PhoneState,
    ready: !required || state === "connected",
    streaming,
    last_seen_s: seen === undefined ? null : Math.max(0, Math.round((now - seen) / 1000)),
  };
}

// Last phone_ready each console saw, per store (process-local; a full snapshot recomputes it).
const shownReady = new WeakMap<Store, Map<string, boolean>>();

/**
 * Push phone_ready to the live desk when it changed (the phone polled, was paired or unpaired, or went
 * quiet before the exam), so the console's start list follows the phone without a reload.
 */
export function publishPhoneReady(store: Store, session: SessionRow, now = Date.now()) {
  let shown = shownReady.get(store);
  if (!shown) shownReady.set(store, shown = new Map());
  const ready = phoneReadiness(store, session, now).ready;
  if (shown.get(session.id) === ready) return;
  shown.set(session.id, ready);
  store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { phone_ready: ready } });
}

// Sessions whose phone polled phone-status (a read): published by the next worker tick, which is a
// durable write, never from the read path itself.
const polled = new WeakMap<Store, Set<string>>();

/** The phone polled (phone-status, a GET): remember it for the next tick (process-local, not store state). */
export function notePhonePolled(store: Store, sessionId: string) {
  let set = polled.get(store);
  if (!set) polled.set(store, set = new Set());
  set.add(sessionId);
}

/**
 * Worker tick: publish the phones that polled since the last tick, and show a phone shown ready that
 * has since gone quiet as not ready (cheap: only those polled or shown ready).
 */
export function sweepPhoneReady(store: Store, now = Date.now()) {
  const recent = polled.get(store);
  if (recent?.size) {
    for (const sessionId of recent) {
      const session = store.sessions.get(sessionId);
      if (session) publishPhoneReady(store, session, now);
    }
    recent.clear();
  }
  const shown = shownReady.get(store);
  if (!shown) return;
  for (const [sessionId, ready] of shown) {
    const session = store.sessions.get(sessionId);
    if (!session) { shown.delete(sessionId); continue; }
    if (ready && (session.phoneSeenAt === undefined || now - session.phoneSeenAt >= PHONE_LOST_AFTER_MS)) publishPhoneReady(store, session, now);
  }
}

/** Refuses EXAM_START while the policy requires a phone that is not paired and connected. */
export function assertPhoneReady(store: Store, session: SessionRow, now = Date.now()) {
  const phone = phoneReadiness(store, session, now);
  if (phone.ready) return;
  if (phone.state === "not_paired") {
    throw new ApiError("PHONE_NOT_PAIRED", "Phone not paired. The candidate pairs their phone by scanning the code shown in the desktop app, then start again.", 409);
  }
  throw new ApiError("PHONE_NOT_PAIRED", "Phone not paired: the candidate's phone is not connected. Ask them to open Phone Proctor on the phone (or scan the code on the laptop again), then start again.", 409);
}

/** Where phones reach this API: PUBLIC_API_ORIGIN when configured, else the address the laptop used (like the console's page origin). */
export function pairingOrigin(cfg: Pick<AppConfig, "PUBLIC_API_ORIGIN">, req: Request) {
  const configured = (cfg.PUBLIC_API_ORIGIN || "").trim();
  if (configured) {
    try { return new URL(configured).origin; } catch { /* fall back to the request */ }
  }
  return new URL(`${req.protocol}://${req.get("host") || "127.0.0.1"}`).origin;
}

/** The deep link the phone app scans (admin/src/pairing.ts, exam-protector-mobile pairingUri.js). */
export function pairingUri(origin: string, sessionId: string, code: string) {
  const o = new URL(origin).origin;
  return `phoneproctor://pair?v=1&o=${encodeURIComponent(o)}&s=${encodeURIComponent(sessionId.trim().toLowerCase())}&c=${encodeURIComponent(code.trim())}`;
}

function phase(store: Store, session: SessionRow) {
  if (CLOSED.has(session.desired) || CLOSED.has(session.observed)) return "closed";
  if (IN_EXAM.has(session.desired) || IN_EXAM.has(session.observed) || store.examAttempts.has(session.enrollmentId)) return "in_exam";
  return "before_exam";
}

export function installPhonePairing(app: Express, store: Store, cfg: AppConfig) {
  // Per session, never per address: a whole college shares one address. Only an authenticated laptop counts.
  const issued = new AttemptLimiter(RATE_WINDOW_MS);

  const laptop = (req: Request) => {
    const sessionId = String(req.params.id);
    const credential = req.get("X-Device-Credential-Id");
    const secret = /^Bearer ([^\s]{1,256})$/.exec(req.get("Authorization") || "")?.[1];
    if (!credential || !secret || !store.authenticateDevice(sessionId, credential, secret, "laptop")) {
      throw new ApiError("AUTH_DENIED", "This desktop enrollment could not be verified.", 401);
    }
    const fingerprint = managedFingerprint(cfg, req);
    if (fingerprint && store.devices.get(credential)?.managedFingerprint !== fingerprint) {
      throw new ApiError("DESKTOP_REQUIRED", "This enrollment belongs to a different managed computer.", 403);
    }
    return store.sessions.get(sessionId)!;
  };

  app.get("/api/v1/desktop/:id/phone", (req, res) => {
    const session = laptop(req);
    const attempt = store.examAttempts.get(session.enrollmentId);
    res.json({ ...phoneReadiness(store, session), phase: phase(store, session),
      exam_paused_for_phone: !!attempt && !attempt.receipt && attempt.gates?.phone_lost !== undefined });
  });

  app.post("/api/v1/desktop/:id/phone-pairing", (req, res) => {
    const session = laptop(req);
    if (!phoneRequired(store, session.examId) || !store.capturePolicy(session.examId).open) {
      throw new ApiError("CONFLICT", "phone evidence is disabled by the exam policy", 409);
    }
    const key = `pairing:${session.id}`;
    if (issued.blocked(key, PAIRING_CODES_PER_WINDOW)) {
      throw new ApiError("QUOTA", "Too many pairing codes for this exam. Wait a few minutes and try again.", 429);
    }
    const token = store.issueSessionPairingToken(session.id);
    issued.hit(key);
    const origin = pairingOrigin(cfg, req);
    const expires = Date.now() + token.expires_s * 1000;
    res.status(201).json({
      session_id: session.id, code: token.token, expires_s: token.expires_s, expires_at: new Date(expires).toISOString(),
      origin, pairing_uri: pairingUri(origin, session.id, token.token),
      // A phone cannot reach a loopback address: the app tells the candidate to ask staff.
      origin_reachable: !isLoopbackHost(new URL(origin).hostname),
    });
  });
}
