import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { evidenceServices, validateSnapshot } from "./evidence.js";
import { ApiError, type Store } from "./store.js";
import { erasedError, sessionErased, workerCredentialFor, type FindingDetails, type TriageItem } from "./triage.js";
import { parseBody } from "./validation.js";
import { streamConsentedAt } from "./consent-gate.js";

/**
 * Flag stills (#107, gap 1 of #115). When the AI worker raises a finding (or reports a new
 * occurrence of one), it sends the frame that triggered it: one downscaled JPEG of at most 300 KB.
 * The still is checked like a phone snapshot (canonical base64, SHA-256, one decodable JPEG),
 * stored encrypted in the evidence storage under the exam's session, and linked to the episode
 * and to the open queue items that contain it. Staff see it through the authorized thumbnail and
 * evidence routes, which audit every view.
 *
 * Rate limits per session keep a misbehaving worker from filling the evidence volume:
 * at most one still every STILL_LIMITS.minGapMs, STILL_LIMITS.perWindow per window, and
 * STILL_LIMITS.perEpisode per episode.
 */

export const STILL_LIMITS = { minGapMs: 2_000, windowMs: 10 * 60_000, perWindow: 30, perEpisode: 3 } as const;
/** Stills listed on one queue item. */
export const ITEM_STILLS_KEPT = 12;

export const stillSchema = z.strictObject({
  session_id: z.string().uuid(),
  episode_id: z.string().regex(/^[A-Za-z0-9:_.-]{8,100}$/),
  finding_id: z.string().regex(/^[A-Za-z0-9:_.-]{8,100}$/).optional(),
  // Cameras only: the screen is never recorded (consent notices v2). phone:front is the room view (#115, #126).
  stream: z.enum(["laptop:camera", "phone:camera", "phone:front"]),
  track_sid: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  captured_at: z.number().int().positive(),
  content_type: z.literal("image/jpeg"),
  data_base64: z.string().min(4).max(Math.ceil(300_000 / 3) * 4),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type StillMeta = { episodeId: string; type: string; stream: string; trackSid: string; capturedAt: number; findingId?: string };
type MediaRow = NonNullable<ReturnType<Store["media"]["get"]>> & { purpose?: string; receivedAt?: string; still?: StillMeta };

/** Sliding-window rate limit per session, in memory (a restart only resets the window). */
export class StillLimiter {
  private sent = new Map<string, number[]>();
  constructor(private limits: { minGapMs: number; windowMs: number; perWindow: number } = STILL_LIMITS) {}
  /** Why a still for `sessionId` at `now` is refused, or undefined (does not record it). */
  refused(sessionId: string, now: number): string | undefined {
    const times = (this.sent.get(sessionId) ?? []).filter((at) => now - at < this.limits.windowMs);
    if (times.length && now - times[times.length - 1] < this.limits.minGapMs) return "send at most one still every two seconds per candidate";
    if (times.length >= this.limits.perWindow) return "too many stills for this candidate in the last ten minutes";
    return undefined;
  }
  record(sessionId: string, now: number) {
    const times = (this.sent.get(sessionId) ?? []).filter((at) => now - at < this.limits.windowMs);
    times.push(now);
    this.sent.set(sessionId, times);
    if (this.sent.size > 10_000) for (const [id, rows] of this.sent) if (!rows.some((at) => now - at < this.limits.windowMs)) this.sent.delete(id);
  }
}

/** Link a stored still to its episode and the open queue items containing that episode. */
export function linkStill(store: Store, sessionId: string, episodeId: string, assetId: string, now = Date.now()) {
  const session = store.sessions.get(sessionId);
  const episode = session?.ai?.episodes.find((e) => e.id === episodeId);
  if (!episode) return [];
  episode.stills = [...(episode.stills ?? []), assetId];
  const items: TriageItem[] = [];
  for (const item of store.triageItems.values()) {
    if (item.sessionId !== sessionId || item.status !== "open" || !item.episodeIds.includes(episodeId)) continue;
    item.stills = [...(item.stills ?? []), assetId].slice(-ITEM_STILLS_KEPT);
    // A newer updatedAt makes the console re-read the queue (push.ts queue signature).
    item.updatedAt = Math.max(item.updatedAt, now);
    items.push(item);
  }
  return items;
}

/** Stills of a queue item: the ones linked to it plus those of its episodes, oldest first. */
export function itemStills(store: Store, item: TriageItem) {
  const session = store.sessions.get(item.sessionId);
  const ids = new Set(item.stills ?? []);
  for (const episode of session?.ai?.episodes ?? []) if (item.episodeIds.includes(episode.id)) for (const id of episode.stills ?? []) ids.add(id);
  const rows: { asset_id: string; url: string; type: string | null; stream: string | null; captured_at: number | null; details: FindingDetails | null }[] = [];
  const episodes = new Map((session?.ai?.episodes ?? []).map((e) => [e.id, e]));
  for (const id of ids) {
    const asset = store.media.get(id) as MediaRow | undefined;
    if (!asset || asset.status !== "verified" || asset.purpose !== "flag_still") continue;
    // The finding's details (#136): the console words the caption like the flag (a slow or looped camera is not "frozen").
    rows.push({ asset_id: id, url: `/api/v1/media/${id}/thumbnail`, type: asset.still?.type ?? null, stream: asset.still?.stream ?? null,
      captured_at: asset.still?.capturedAt ?? null, details: episodes.get(asset.still?.episodeId ?? "")?.details ?? null });
  }
  return rows.sort((a, b) => (a.captured_at ?? 0) - (b.captured_at ?? 0)).slice(-ITEM_STILLS_KEPT);
}

export function installStills(app: Express, store: Store, cfg: AppConfig, limiter = new StillLimiter()) {
  const handle = (fn: (req: Request, res: Response) => unknown): RequestHandler => (req, res, next) => {
    try { Promise.resolve(fn(req, res)).catch(next); } catch (error) { next(error); }
  };

  /**
   * The frame that triggered a finding. The finding must already be stored (the worker sends the
   * still after the control plane accepted the finding). 201 with the asset id; 429 when the
   * candidate's still budget is used up (the worker drops the still; the finding stands).
   */
  app.post("/api/v1/exams/:id/worker/stills", handle(async (req, res) => {
    const exam = store.exams.get(String(req.params.id));
    const claims = workerCredentialFor(store, req.get("authorization"), String(req.params.id));
    if (!claims || !exam) throw new ApiError("AUTH_DENIED", "invalid worker credential", 401);
    if (exam.status !== "OPEN") throw new ApiError("EXAM_CLOSED", "The exam is not open.", 409);
    const body = parseBody(stillSchema, req.body, "still");
    const session = store.sessions.get(body.session_id);
    if (!session || session.examId !== exam.id) throw new ApiError("NOT_FOUND", "session not found in this exam", 404);
    // An erased or purged candidate gets no new evidence (#146 item 3).
    if (sessionErased(store, session)) throw erasedError();
    const episode = session.ai?.episodes.find((e) => e.id === body.episode_id);
    if (!episode) throw new ApiError("NOT_FOUND", "the finding for this still is not stored", 404);
    const now = Date.now();
    if (body.captured_at < now - 10 * 60_000 || body.captured_at > now + 60_000) throw new ApiError("VALIDATION", "captured_at is outside the accepted window", 400);
    // Consent (#123, #129): the camera's notice must be a yes now and must not have been withdrawn when
    // the frame was taken, so a late or outboxed still from after a withdrawal is never stored.
    if (!streamConsentedAt(store, session.id, body.stream, body.captured_at)) {
      throw new ApiError("CONSENT_REQUIRED", "The candidate has not agreed to recording from this camera, or withdrew it before this frame.", 403);
    }
    if ((episode.stills?.length ?? 0) >= STILL_LIMITS.perEpisode) throw new ApiError("QUOTA", "this finding already has its stills", 429);
    const refused = limiter.refused(session.id, now);
    if (refused) throw new ApiError("QUOTA", refused, 429);
    const { storage, quotas } = evidenceServices(cfg, store);
    if (!storage) throw new ApiError("UNAVAILABLE", "private evidence storage is not configured", 503);
    const { blob, hash } = await validateSnapshot(body);
    quotas.check(session.orgId, blob.length);
    const receipt = store.presignUpload(session.id, "image/jpeg", blob.length, hash, "flag_still");
    try { await storage.put(receipt.asset_id, blob); }
    catch (error) {
      store.media.delete(receipt.asset_id);
      if (error instanceof ApiError) throw error;
      throw new ApiError("UNAVAILABLE", "still storage is unavailable; retry later", 503);
    }
    const asset = store.verifyMedia(receipt.asset_id, true, hash, true) as MediaRow;
    asset.purpose = "flag_still";
    asset.receivedAt = new Date(now).toISOString();
    asset.still = { episodeId: episode.id, type: episode.type, stream: body.stream, trackSid: body.track_sid, capturedAt: body.captured_at,
      ...(body.finding_id ? { findingId: body.finding_id } : {}) };
    quotas.add(session.orgId, blob.length);
    limiter.record(session.id, now);
    const items = linkStill(store, session.id, episode.id, asset.id, now);
    store.audit.push({ orgId: session.orgId, action: "ai.still_stored", payload: { session_id: session.id, exam_id: exam.id, episode_id: episode.id,
      type: episode.type, asset_id: asset.id, item_ids: items.map((i) => i.id), credentialId: claims.id } });
    res.status(201).json({ asset_id: asset.id, episode_id: episode.id, queue_item_ids: items.map((i) => i.id) });
  }));
}
