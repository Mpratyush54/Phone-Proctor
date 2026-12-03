import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Express, Request } from "express";
import type { AppConfig } from "./config.js";
import { ApiError, type Store } from "./store.js";
import { KEY_ID } from "./keyring.js";

const UUID = /^[a-f0-9-]{36}$/;
/** Absolute lifetime of a signed proof. */
export const DESKTOP_PROOF_MAX_AGE_MS = 12 * 60 * 60_000;
/**
 * Idle lifetime: a proof not presented for this long stops working. The candidate page polls every
 * few seconds, so an open exam window keeps its proof alive (server-side sliding refresh); a copied
 * or abandoned proof dies after 30 minutes. Re-calling /desktop/:id/open issues a fresh proof.
 */
export const DESKTOP_PROOF_IDLE_MS = 30 * 60_000;
const MAX_TRACKED_PROOFS = 100_000;

export const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const equal = safeEqual;

/** Proofs signed before the keyring used TOKEN_PEPPER and carry no key id; accepted until they expire. */
const signLegacy = (store: Store, body: string) => createHmac("sha256", store.pepper).update("desktop.v1:" + body).digest("base64url");
const signWith = (key: Buffer, keyId: string, body: string) => createHmac("sha256", key).update(`desktop.v2:${keyId}:` + body).digest("base64url");
function sign(store: Store, body: string) {
  const { id, key } = store.keyring.current("desktop-proof");
  return `${id}.${signWith(key, id, body)}`;
}
function proofValid(store: Store, body: string, keyId: string | undefined, proof: string) {
  if (keyId === undefined) return equal(signLegacy(store, body), proof);
  const key = KEY_ID.test(keyId) ? store.keyring.find("desktop-proof", keyId) : undefined;
  return !!key && equal(signWith(key, keyId, body), proof);
}

// Last use per proof nonce, per store. Kept in memory: after a restart (or on another API
// instance) a proof is only re-seeded if it was issued within the idle window (see readDesktop).
const proofUse = new WeakMap<Store, Map<string, { seen: number; until: number }>>();
function usage(store: Store) {
  let map = proofUse.get(store);
  if (!map) proofUse.set(store, map = new Map());
  return map;
}
function touch(store: Store, nonce: string, until: number, now: number) {
  const map = usage(store);
  map.delete(nonce);
  map.set(nonce, { seen: now, until });
  if (map.size > MAX_TRACKED_PROOFS) {
    for (const [key, value] of map) {
      if (map.size <= MAX_TRACKED_PROOFS && value.until > now) break;
      map.delete(key);
    }
  }
}

const CLOSED_STATES = new Set(["ENDED", "BLOCKED"]);

/**
 * Verify a desktop proof. `allowClosed` admits a proof for an ended or blocked
 * session; callers use it only for the read-only receipt view.
 */
export function readDesktop(store: Store, raw: unknown, now = Date.now(), opts: { allowClosed?: boolean } = {}) {
  if (typeof raw !== "string" || raw.length > 200) return;
  const parts = raw.split(".");
  if (parts.length !== 5 && parts.length !== 6) return;
  const [sessionId, deviceId, until, nonce] = parts;
  const keyId = parts.length === 6 ? parts[4] : undefined;
  const proof = parts[parts.length - 1];
  if (!UUID.test(sessionId || "") || !UUID.test(deviceId || "") ||
      !/^\d{13}$/.test(until || "") || Number(until) <= now || !/^[a-f0-9]{24}$/.test(nonce || "") ||
      !proof || !proofValid(store, `${sessionId}.${deviceId}.${until}.${nonce}`, keyId, proof)) return;
  const session = store.sessions.get(sessionId);
  const device = store.devices.get(deviceId);
  if (!session || !device || device.revoked || device.kind !== "laptop" || session.enrollmentId !== device.enrollmentId) return;
  const closed = CLOSED_STATES.has(session.desired) || CLOSED_STATES.has(session.observed);
  if (closed && !opts.allowClosed) return;
  const last = usage(store).get(nonce);
  // Unknown nonce (restart, eviction, another instance): idle time is measured from the
  // signed issue time instead, so only a proof issued within the idle window is accepted
  // and re-seeded. An old proof is never revived; the agent renews every 17 minutes.
  const lastSeen = last ? last.seen : Number(until) - DESKTOP_PROOF_MAX_AGE_MS;
  if (now - lastSeen > DESKTOP_PROOF_IDLE_MS) return;
  touch(store, nonce, Number(until), now);
  return { session, deviceId, closed };
}

export function requireDesktop(store: Store, req: Request, cfg: AppConfig, opts: { allowClosed?: boolean } = {}) {
  const access = readDesktop(store, req.get("X-Exam-Desktop"), Date.now(), opts);
  if (!access) throw new ApiError("DESKTOP_REQUIRED", "Open the installed Phone-Proctor app to enter your exam.", 403);
  const fingerprint = managedFingerprint(cfg, req);
  if (fingerprint && fingerprint !== store.devices.get(access.deviceId)?.managedFingerprint) {
    throw new ApiError("DESKTOP_REQUIRED", "This exam belongs to another managed computer.", 403);
  }
  return access;
}

export function managedFingerprint(cfg: AppConfig, req: { get(name: string): string | undefined }): string | undefined {
  if (!cfg.production) return;
  const key = cfg.DESKTOP_GATEWAY_KEY;
  if (!key || key.length < 32) throw new ApiError("UNAVAILABLE", "Managed desktop access is not configured.", 503);
  const fingerprint = req.get("X-Desktop-Client-Fingerprint") || "";
  if (!equal(key, req.get("X-Desktop-Gateway-Key") || "") || !/^[a-fA-F0-9]{40,64}$/.test(fingerprint)) {
    throw new ApiError("DESKTOP_REQUIRED", "This computer needs an institution-issued desktop certificate.", 403);
  }
  return fingerprint.toLowerCase();
}

export function installDesktop(app: Express, store: Store, cfg: AppConfig) {
  app.post("/api/v1/desktop/:id/open", (req, res, next) => {
    try {
      const sessionId = String(req.params.id);
      const credential = req.get("X-Device-Credential-Id");
      const secret = /^Bearer ([^\s]{1,256})$/.exec(req.get("Authorization") || "")?.[1];
      if (!credential || !secret || !store.authenticateDevice(sessionId, credential, secret, "laptop")) {
        throw new ApiError("AUTH_DENIED", "This desktop enrollment could not be verified.", 401);
      }
      const fingerprint = managedFingerprint(cfg, req);
      if (fingerprint) {
        const device = store.devices.get(credential)!;
        if (device.managedFingerprint !== fingerprint) {
          throw new ApiError("DESKTOP_REQUIRED", "This enrollment belongs to a different managed computer.", 403);
        }
      }
      const session = store.sessions.get(sessionId)!;
      if (CLOSED_STATES.has(session.desired) || CLOSED_STATES.has(session.observed)) {
        throw new ApiError("DESKTOP_REQUIRED", "This exam session is closed. Contact your invigilator.", 403);
      }
      const now = Date.now();
      const until = now + DESKTOP_PROOF_MAX_AGE_MS, nonce = randomBytes(12).toString("hex");
      const body = `${sessionId}.${credential}.${until}.${nonce}`;
      touch(store, nonce, until, now);
      res.json({ desktop_proof: `${body}.${sign(store, body)}`, expires_at: new Date(until).toISOString(), idle_timeout_s: DESKTOP_PROOF_IDLE_MS / 1000 });
    } catch (error) { next(error); }
  });
}
