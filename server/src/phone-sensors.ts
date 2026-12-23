import type { Express, Request } from "express";
import { z } from "zod";
import { ApiError, type Store } from "./store.js";
import { requireConsent } from "./consent-gate.js";
import { mediaPolicy } from "./media.js";
import { PHONE_SENSORS, notePhoneSensors, type SensorBatchBody } from "./signals.js";

/**
 * Phone lockdown mode (SDD §12.6, restored 2026-11-29): POST /api/v1/sessions/{id}/phone-sensors.
 *
 * The paired phone sends compact per-second sensor features (never raw readings, never location) in
 * batches with sequence numbers, a few seconds apart, and queues them while offline (bounded). Only
 * that session's own phone credential is accepted, with the candidate's yes to the sensor notice
 * (phone.sensors.v1), in a phone-evidence exam the candidate has started and not ended. The server
 * validates and keeps them per session and decides every review signal itself (signals.ts).
 *
 * 200 { accepted, duplicates, last_seq, interval_s }: batches already taken are acknowledged again
 * (the phone drops them from its queue). 400 malformed, 401 not this session's phone, 403
 * CONSENT_REQUIRED, 409 not in a phone-evidence exam (the phone drops the batch), 429 too often.
 */

const MAX_BATCHES = 12;
const MAX_SAMPLES = 15;
const finite = (min: number, max: number) => z.number().finite().min(min).max(max);
const sample = z.strictObject({
  /** The phone's clock (ms) when the second ended. */
  t: z.number().int().nonnegative().max(8.64e15),
  motion: finite(0, 200).nullable(),
  motion_var: finite(0, 40_000).nullable(),
  rotation: finite(0, 10_000).nullable(),
  tilt: finite(0, 180).nullable(),
  proximity: z.enum(["near", "far"]).nullable(),
  light: z.number().int().min(0).max(4).nullable(),
  magnetic: finite(0, 5_000).nullable(),
});
const bodySchema = z.strictObject({
  sent_at: z.number().int().positive().max(8.64e15),
  sensors: z.strictObject({ accelerometer: z.boolean(), gyroscope: z.boolean(), proximity: z.boolean(), light: z.boolean(), magnetometer: z.boolean() }),
  batches: z.array(z.strictObject({
    seq: z.number().int().min(1).max(2 ** 31),
    samples: z.array(sample).max(MAX_SAMPLES),
    /** Batches the phone dropped from its offline queue (its cap) since the previous one. */
    dropped: z.number().int().min(0).max(1_000_000).optional(),
  })).min(1).max(MAX_BATCHES),
});

/** Validate a telemetry request: bounded, batches in sequence order, samples in time order, features only. */
export function parseSensorBody(body: unknown): SensorBatchBody {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) throw new ApiError("VALIDATION", "invalid sensor telemetry: " + parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).slice(0, 3).join("; "), 400);
  const value = parsed.data as SensorBatchBody;
  for (let i = 1; i < value.batches.length; i++) {
    if (value.batches[i].seq <= value.batches[i - 1].seq) throw new ApiError("VALIDATION", "sensor batches must be in sequence order", 400);
  }
  for (const batch of value.batches) {
    for (let i = 1; i < batch.samples.length; i++) {
      if (batch.samples[i].t < batch.samples[i - 1].t) throw new ApiError("VALIDATION", "sensor samples must be in time order", 400);
    }
  }
  return value;
}

export function installPhoneSensors(app: Express, store: Store): void {
  const lastRequest = new Map<string, number>();
  function phone(req: Request) {
    const secret = /^Bearer (\S+)$/.exec(String(req.headers.authorization))?.[1];
    const id = req.headers["x-device-credential-id"];
    if (!secret || typeof id !== "string") throw new ApiError("AUTH_DENIED", "phone authentication required", 401);
    const sessionId = req.params.id;
    if (typeof sessionId !== "string") throw new ApiError("VALIDATION", "invalid session identifier", 400);
    // The credential must be this session's own phone: another session's phone, or a laptop, is refused.
    if (!store.authenticateDevice(sessionId, id, secret, "phone")) throw new ApiError("AUTH_DENIED", "invalid phone credential", 401);
    return { id, session: store.sessions.get(sessionId)! };
  }
  app.post("/api/v1/sessions/:id/phone-sensors", (req, res, next) => {
    try {
      const { id, session } = phone(req);
      const policy = mediaPolicy(store, session.examId);
      const started = session.desired === "IN_EXAM" || session.desired === "PAUSED";
      const ended = session.desired === "ENDED" || session.observed === "ENDED";
      if (!policy.open || !policy.camera || !policy.phoneEvidence || !started || ended) {
        throw new ApiError("CONFLICT", "sensor telemetry is taken only during a phone-evidence exam the candidate has started", 409);
      }
      store.requireGuardianConsent(session.enrollmentId);
      requireConsent(store, session.id, "phone", "sensors");
      const now = Date.now();
      for (const [device, at] of lastRequest) if (now - at > 60_000) lastRequest.delete(device);
      if (now - (lastRequest.get(id) ?? 0) < PHONE_SENSORS.minRequestGapMs) throw new ApiError("QUOTA", "send sensor telemetry at most every two seconds", 429);
      const body = parseSensorBody(req.body);
      const result = notePhoneSensors(store, session.id, id, body, now);
      lastRequest.set(id, now);
      res.json({ accepted: result.accepted, duplicates: result.duplicates, last_seq: result.lastSeq, interval_s: PHONE_SENSORS.intervalMs / 1000 });
    } catch (error) { next(error); }
  });
}
