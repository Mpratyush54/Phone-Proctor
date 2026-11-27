import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Express, Request } from "express";
import type { AppConfig } from "./config.js";
import { ApiError, type Store } from "./store.js";

const UUID = /^[a-f0-9-]{36}$/;
const MAX_AGE = 12 * 60 * 60_000;
const equal = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

const sign = (store: Store, body: string) => createHmac("sha256", store.pepper).update("desktop.v1:" + body).digest("base64url");

export function readDesktop(store: Store, raw: unknown) {
  if (typeof raw !== "string" || raw.length > 180) return;
  const [sessionId, deviceId, until, nonce, proof, extra] = raw.split(".");
  if (extra !== undefined || !UUID.test(sessionId || "") || !UUID.test(deviceId || "") ||
      !/^\d{13}$/.test(until || "") || Number(until) <= Date.now() || !/^[a-f0-9]{24}$/.test(nonce || "") ||
      !proof || !equal(sign(store, `${sessionId}.${deviceId}.${until}.${nonce}`), proof)) return;
  const session = store.sessions.get(sessionId);
  const device = store.devices.get(deviceId);
  if (!session || !device || device.revoked || device.kind !== "laptop" || session.enrollmentId !== device.enrollmentId) return;
  return { session, deviceId };
}

export function requireDesktop(store: Store, req: Request, cfg: AppConfig) {
  const access = readDesktop(store, req.get("X-Exam-Desktop"));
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
      const body = `${sessionId}.${credential}.${Date.now() + MAX_AGE}.${randomBytes(12).toString("hex")}`;
      res.json({ desktop_proof: `${body}.${sign(store, body)}` });
    } catch (error) { next(error); }
  });
}
