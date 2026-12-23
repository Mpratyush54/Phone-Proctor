import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import type { Store } from "./store.js";
import { routeKey, type Admission } from "./db/checkpoint.js";
import { readDesktop } from "./desktop.js";
import { SIGN_IN_FAILED, SIGN_IN_PATH } from "./candidate-login.js";

/**
 * Credential gate that runs before a request may enter the serialized checkpoint
 * queue (after the failed-attempt limiter, see createAttemptGuard). It verifies the
 * credential the caller presents so that only requests that can succeed take a
 * queue slot; route handlers still perform full authorization inside the transaction.
 * Paths are matched the way Express routes them (case-insensitive, optional trailing slash).
 */
const ENROLL = /^\/api\/v1\/enroll$/; // one-time enrollment token in the body
const PHONE_PAIR = /^\/api\/v1\/sessions\/([^/]+)\/phone-pair$/; // one-time pairing token in the body
const DEV_LOGIN = /^\/api\/v1\/auth\/dev-login$/; // loopback-only development login
const CANDIDATE_JOIN = "/api/v1/candidate/join"; // one-time candidate code exchange
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Hash index of one-time tokens, rebuilt when the token map changes size or identity. */
const tokenIndexes = new WeakMap<object, { size: number; byHash: Map<string, unknown> }>();
function tokenByHash<T extends { hash: string }>(map: Map<string, T>, hash: string): T | undefined {
  let index = tokenIndexes.get(map);
  if (!index || index.size !== map.size) {
    index = { size: map.size, byHash: new Map([...map.values()].map((row) => [row.hash, row])) };
    tokenIndexes.set(map, index);
  }
  return index.byHash.get(hash) as T | undefined;
}
const DEVICE_BEARER = /^\/api\/v1\/(?:desktop\/([^/]+)\/(?:open|candidate-handoff|phone-pairing|media\/token|beacon-schedule|checks\/[^/]+\/(?:start|complete))|sessions\/([^/]+)\/(?:phone-snapshots|answer-sheets|phone-sensors|phone-unpair|phone-network|media\/uploads|media\/token|consent|checks\/[^/]+\/(?:start|complete)))$/;
const MEDIA_WEBHOOK = "/api/v1/media/livekit-webhook"; // LiveKit server, signed with the API secret
const CANDIDATE = /^\/api\/v1\/candidate\//;
/** Server-side AI worker (service credential): its media token and finding reports. */
const WORKER_SERVICE = /^\/api\/v1\/exams\/[^/]+\/(?:media\/worker-token|worker\/[^/]+)$/;
const WORKER_MINT = /^\/api\/v1\/exams\/[^/]+\/worker\/credential$/;

/** A path segment as the route parameter sees it (original case). */
const rawSegment = (req: Request, index: number) => req.path.split("/")[index] ?? "";
const denied = (status: number, code: string, error: string): Admission => ({ status, code, error });
const same = (a: string, b: unknown) => typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string") return undefined;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    const value = part.slice(at + 1).trim();
    try { return decodeURIComponent(value); } catch { return value; }
  }
  return undefined;
}

/**
 * The candidate browser cookie check performed by the candidate routes (assessment.ts),
 * repeated here so a well-shaped but unknown cookie never takes a queue slot. It must use
 * the same digest as assessment.ts; a drift fails closed and is caught by tests.
 */
export function candidateAdmission(store: Store, req: Request, desktop: { session: { enrollmentId: string }; deviceId: string }): Admission | undefined {
  const raw = readCookie(req, "pp_candidate") || "";
  if (!/^(?:[a-f0-9-]{36}\.)?[a-f0-9]{64}$/.test(raw)) return denied(401, "AUTH_DENIED", "Enter your candidate access code.");
  const digest = createHmac("sha256", store.pepper).update("candidate-browser:" + raw).digest("hex");
  const enrollmentId = raw.length === 64
    ? [...store.candidateAccess.entries()].find(([, row]) => row.browserHash === digest)?.[0]
    : raw.slice(0, 36);
  const access = enrollmentId ? store.candidateAccess.get(enrollmentId) : undefined;
  if (!enrollmentId || !access || desktop.session.enrollmentId !== enrollmentId || access.deviceId !== desktop.deviceId
      || !same(access.browserHash || "", digest) || (access.browserExpires || 0) <= Date.now()) {
    return denied(401, "AUTH_DENIED", "Your candidate access expired. Ask your invigilator for a new code.");
  }
  if (!["GET", "HEAD"].includes(req.method) && (!access.csrf || !same(access.csrf, req.headers["x-candidate-csrf"]))) {
    return denied(403, "CSRF_DENIED", "Reload the candidate page and try again.");
  }
  return undefined;
}

export function admitMutation(store: Store, opts: {
  mediaWebhook?: (authorization: string | undefined) => boolean;
  /** The AI worker's exam-scoped credential for `examId`; `mint` also admits the bootstrap secret (triage.ts). */
  workerService?: (authorization: string | undefined, examId: string, mint: boolean) => boolean;
} = {}) {
  return (req: Request): Admission => {
    const path = routeKey(req.path);
    // An exam admin mints worker credentials with a staff sign-in (handled below like any staff write).
    const staffMint = WORKER_MINT.test(path) && !req.get("authorization");
    if (WORKER_SERVICE.test(path) && !staffMint) {
      return opts.workerService?.(req.get("authorization"), rawSegment(req, 4), WORKER_MINT.test(path)) ? { lane: "normal" } : denied(401, "AUTH_DENIED", "invalid worker credential");
    }
    if (path === MEDIA_WEBHOOK) {
      // The body digest is checked by the route; here only a validly signed, unexpired header is admitted.
      return opts.mediaWebhook?.(req.get("authorization")) ? { lane: "normal" } : denied(401, "AUTH_DENIED", "invalid webhook signature");
    }
    const pairing = PHONE_PAIR.exec(path);
    if (ENROLL.test(path) || pairing) {
      // One-time credential exchanges: answer invalid, expired and used tokens here
      // (same codes as the routes) and use the small reserved credential lane.
      const token = (req.body as { token?: unknown } | undefined)?.token;
      const hash = typeof token === "string" && token && token.length <= 256 ? createHash("sha256").update(store.pepper + ":" + token).digest("hex") : "";
      const now = Date.now();
      if (pairing) {
        const tok = hash ? tokenByHash(store.pairingTokens, hash) : undefined;
        if (!tok || now > tok.expires || tok.sessionId !== rawSegment(req, 4)) return denied(401, "AUTH_DENIED", "The pairing code is invalid or expired.");
        if (tok.redeemed) return denied(409, "CONFLICT", "The pairing code was already used.");
      } else {
        const tok = hash ? tokenByHash(store.tokens, hash) : undefined;
        if (!tok || tok.revoked || now > tok.expires) return denied(401, "AUTH_DENIED", "The enrollment code is invalid or expired.");
        if (tok.redeemed) return denied(409, "CONFLICT", "The enrollment code was already used.");
      }
      return { lane: "credential" };
    }
    if (path === SIGN_IN_PATH) {
      // The password was verified before admission (candidate-login.ts signInGuard); only a verified sign-in queues.
      return req.candidateSignIn ? { lane: "credential" } : denied(401, "AUTH_DENIED", SIGN_IN_FAILED);
    }
    if (DEV_LOGIN.test(path)) {
      // Mirrors the route's rule: a dev-login secret header, or a direct loopback request with no proxy headers.
      const direct = LOOPBACK.has(req.socket.remoteAddress || "") && !req.headers["x-forwarded-for"] && !req.headers.forwarded;
      return direct || req.headers["x-dev-login-secret"] ? { lane: "public" } : denied(401, "AUTH_DENIED", "local development login disabled");
    }
    const device = DEVICE_BEARER.exec(path);
    if (device && req.headers.authorization) {
      const sessionId = rawSegment(req, 4);
      const credential = req.headers["x-device-credential-id"];
      const secret = /^Bearer ([^\s]{1,256})$/.exec(String(req.headers.authorization))?.[1];
      if (typeof credential !== "string" || !secret || !store.authenticateDevice(sessionId, credential, secret)) {
        return denied(401, "AUTH_DENIED", "invalid device credential");
      }
      return { lane: "normal" };
    }
    if (CANDIDATE.test(path)) {
      // A retried submit on an ended session may replay its stored receipt (the route enforces read-only).
      const desktop = readDesktop(store, req.get("X-Exam-Desktop"), Date.now(), { allowClosed: path === "/api/v1/candidate/submit" });
      if (!desktop) {
        return denied(403, "DESKTOP_REQUIRED", "Open the installed Phone-Proctor app to enter your exam.");
      }
      // Joining exchanges a one-time code; later candidate writes need a valid browser cookie and CSRF token.
      if (path === CANDIDATE_JOIN) return { lane: "credential" };
      return candidateAdmission(store, req, desktop) ?? { lane: "normal" };
    }
    const raw = readCookie(req, "pp_session");
    const ctx = raw ? store.lookupStaff(raw) : null;
    if (!ctx) return denied(401, "AUTH_DENIED", raw ? "invalid session" : "no session");
    if (!["GET", "HEAD"].includes(req.method) && req.headers["x-csrf-token"] !== ctx.csrf) {
      return denied(403, "CSRF_DENIED", "csrf");
    }
    return { lane: "normal" };
  };
}
