import { createHash } from "node:crypto";
import type { Request } from "express";
import type { Store } from "./store.js";
import type { Admission } from "./db/checkpoint.js";
import { readDesktop } from "./desktop.js";

/**
 * Cheap credential gate that runs before a request may enter the serialized
 * checkpoint queue. It only establishes that the caller presents a currently
 * valid credential; route handlers still perform full authorization.
 */
const ENROLL = /^\/api\/v1\/enroll$/; // one-time enrollment token in the body
const PHONE_PAIR = /^\/api\/v1\/sessions\/[^/]+\/phone-pair$/; // one-time pairing token in the body
const DEV_LOGIN = /^\/api\/v1\/auth\/dev-login$/; // loopback-only development login
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Hash index of one-time tokens, rebuilt when the token map changes size or identity. */
const tokenIndexes = new WeakMap<object, { size: number; hashes: Set<string> }>();
function knownTokenHash(map: Map<string, { hash: string }>, hash: string) {
  let index = tokenIndexes.get(map);
  if (!index || index.size !== map.size) {
    index = { size: map.size, hashes: new Set([...map.values()].map((row) => row.hash)) };
    tokenIndexes.set(map, index);
  }
  return index.hashes.has(hash);
}
const DEVICE_BEARER = /^\/api\/v1\/(?:desktop\/([^/]+)\/open|sessions\/([^/]+)\/(?:phone-snapshots|phone-unpair|media\/uploads))$/;
const CANDIDATE = /^\/api\/v1\/candidate\//;

const denied = (status: number, code: string, error: string): Admission => ({ status, code, error });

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

export function admitMutation(store: Store) {
  return (req: Request): Admission => {
    const path = req.path;
    const pairing = PHONE_PAIR.test(path);
    if (ENROLL.test(path) || pairing) {
      // Unknown tokens are rejected here; known ones (even redeemed or expired) get
      // the precise answer from the route inside the queue.
      const token = (req.body as { token?: unknown } | undefined)?.token;
      const hash = typeof token === "string" && token ? createHash("sha256").update(store.pepper + ":" + token).digest("hex") : "";
      if (!hash || !knownTokenHash(pairing ? store.pairingTokens : store.tokens, hash)) {
        return denied(401, "AUTH_DENIED", pairing ? "bad pairing token" : "bad token");
      }
      return { lane: "normal" };
    }
    if (DEV_LOGIN.test(path)) {
      // Mirrors the route's rule: a dev-login secret header, or a direct loopback request with no proxy headers.
      const direct = LOOPBACK.has(req.socket.remoteAddress || "") && !req.headers["x-forwarded-for"] && !req.headers.forwarded;
      return direct || req.headers["x-dev-login-secret"] ? { lane: "public" } : denied(401, "AUTH_DENIED", "local development login disabled");
    }
    const device = DEVICE_BEARER.exec(path);
    if (device && req.headers.authorization) {
      const sessionId = device[1] || device[2];
      const credential = req.headers["x-device-credential-id"];
      const secret = /^Bearer ([^\s]{1,256})$/.exec(String(req.headers.authorization))?.[1];
      if (typeof credential !== "string" || !secret || !store.authenticateDevice(sessionId, credential, secret)) {
        return denied(401, "AUTH_DENIED", "invalid device credential");
      }
      return { lane: "normal" };
    }
    if (CANDIDATE.test(path)) {
      if (!readDesktop(store, req.get("X-Exam-Desktop"))) {
        return denied(403, "DESKTOP_REQUIRED", "Open the installed Phone-Proctor app to enter your exam.");
      }
      // Joining exchanges a one-time code; later candidate writes need the browser cookie.
      if (path !== "/api/v1/candidate/join" && !/^(?:[a-f0-9-]{36}\.)?[a-f0-9]{64}$/.test(readCookie(req, "pp_candidate") || "")) {
        return denied(401, "AUTH_DENIED", "Enter your candidate access code.");
      }
      return { lane: "normal" };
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
