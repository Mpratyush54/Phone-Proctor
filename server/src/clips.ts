import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { Express, Request, RequestHandler, Response } from "express";
import { mediaEnabled, type AppConfig } from "./config.js";
import type { EvidenceQuota, EvidenceStorage } from "./evidence.js";
import { roomName, signJwt } from "./media.js";
import { roomServiceUrl } from "./media-revoke.js";
import type { SessionChecks } from "./prechecks.js";
import { ApiError, type StaffContext, type Store } from "./store.js";
import type { CheckStep } from "./validation.js";
import { isReviewItem } from "./triage.js";
import { consentWithdrawn, sourceCapability, streamConsented, type ConsentDevice } from "./consent-gate.js";

/**
 * Evidence clips (#107) recorded with LiveKit Track Egress.
 *
 * Two triggers:
 * - a flag: when an alert opens in the invigilator queue, each relevant live track of the
 *   candidate (webcam, every phone camera, and the laptop microphone when the flag is about
 *   speech) is recorded for CLIP_SECONDS. A later flag for a track that is still recording
 *   extends that clip (up to CLIP_MAX_SECONDS) instead of starting another.
 * - a pre-exam check that is recorded (room scan, desk sweep, ear check, phone placement, ID and
 *   face): the device's camera tracks are recorded from the moment the track is seen during the
 *   check window until the window closes (plus a short tail), at most CHECK_CLIP_MAX_SECONDS.
 *
 * Consent (#123): a track is recorded only while the candidate's latest answer to its notice is a
 * yes (laptop camera / microphone, phone live video; consent-gate.ts). A withdrawal stops the
 * running recordings of that track at once (`stopWithdrawnClips`, also re-checked every tick).
 *
 * LiveKit egress cannot record the past, and this module never keeps a rolling recording of
 * every candidate (that would record everyone all the time, contrary to the consent notices, and
 * would cost one running egress per track for the whole exam). A flag clip therefore starts at
 * the flag (within about two seconds of the queue item opening) and shows what follows it.
 *
 * Flow. Planning (`planClips`) runs in the server tick, inside the durable mutation, and only
 * creates job rows. The LiveKit calls and the file handling (`processClips`) run beside the tick,
 * outside any transaction, and write their results back with `mutate`, like LiveKit evictions
 * (media-revoke.ts). Egress writes the file to a volume shared with the control plane
 * (EGRESS_OUTPUT_DIR); the control plane checks it (size, container signature), encrypts it into
 * the evidence storage (EvidenceStorage, AES-256-GCM with the evidence key), links it to the
 * queue items or the check, and deletes the plaintext file. Egress results come from the signed
 * LiveKit webhook (`egress_updated` / `egress_ended`) and, as a fallback, from polling ListEgress.
 *
 * Retention: a clip is an evidence file of its session (store.media, purpose "clip"), so it
 * follows the session's retention class (retention.ts) and is removed by erasure (privacy.ts) and
 * the retention job; `cancelClips` stops recordings of purged sessions and discards their output.
 */

export const CLIP_STEPS = ["room_scan", "desk_sweep", "ear_check", "placement", "id_face"] as const satisfies readonly CheckStep[];
export type ClipStep = typeof CLIP_STEPS[number];
/** Device whose camera a recorded check uses. */
const CHECK_DEVICE: Record<ClipStep, "phone" | "laptop"> = { room_scan: "phone", desk_sweep: "phone", ear_check: "phone", placement: "phone", id_face: "laptop" };

export type ClipReason = "flag" | "check";
export type ClipStatus = "requested" | "recording" | "stopping" | "ingesting" | "stored" | "failed" | "cancelled";
export type EgressStatus = "starting" | "active" | "ending" | "complete" | "failed" | "aborted" | "limit_reached" | "unknown";
export type EgressInfo = { egressId: string; status: EgressStatus; filename?: string; size?: number; error?: string };

export type ClipJob = {
  id: string; orgId: string; examId: string; sessionId: string; reason: ClipReason;
  /** Queue items this clip is evidence for (flag clips). */
  itemIds: string[];
  step?: ClipStep; attempt?: number;
  trackSid: string; stream: string;
  requestedAt: number;
  /** When the recording is stopped; a later flag can move it up to maxStopAt. */
  stopAt: number; maxStopAt: number;
  status: ClipStatus;
  egressId?: string; startedAt?: number; endedAt?: number;
  attempts: number; nextAt: number; polls?: number; lastError?: string;
  /** Latest egress state, from the webhook or a poll. */
  egress?: EgressInfo & { at: number };
  assetId?: string; contentType?: string; bytes?: number; storedAt?: number;
  /** Cancelled by erasure or retention: no file may be kept. */
  purge?: boolean;
};

export type ClipState = {
  jobs: Record<string, ClipJob>;
  /** Planning marks (`item:<id>:<track>`, `check:<session>:<step>:<attempt>:<track>`, `skip:item:<id>`) → when. */
  planned: Record<string, number>;
};
export const emptyClipState = (): ClipState => ({ jobs: {}, planned: {} });

export type ClipSettings = {
  enabled: boolean;
  clipMs: number;
  maxClipMs: number;
  checkMaxMs: number;
  /** Flag clips (one per track) a session may start per hour. */
  perSessionHour: number;
};

export const CLIP_DEFAULTS = { clipSeconds: 30, maxClipSeconds: 120, checkMaxSeconds: 180, perSessionHour: 30 } as const;
/** A queue item older than this when first seen gets no clip (a clip of "now" would not show the flag). */
export const FLAG_FRESH_MS = 60_000;
/** Recording continues this long after a check window closes. */
export const CHECK_TAIL_MS = 2_000;
/** Largest clip file accepted from egress. */
export const CLIP_MAX_BYTES = 64 * 1024 * 1024;
const START_BACKOFF_MAX_MS = 8_000;
const POLL_MS = 3_000;
const MAX_POLLS = 60;
const PLANNED_KEEP_MS = 6 * 3600_000;
const FAILED_KEEP_MS = 30 * 86_400_000;
const PROCESS_BATCH = 50;
const INGEST_LEASE_MS = 60_000;

export function clipSettings(cfg: Pick<AppConfig, "CLIPS_ENABLED" | "EGRESS_OUTPUT_DIR" | "CLIP_SECONDS" | "CHECK_CLIP_MAX_SECONDS" | "CLIPS_PER_SESSION_HOUR"
  | "LIVEKIT_URL" | "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">): ClipSettings {
  const clipMs = (cfg.CLIP_SECONDS ?? CLIP_DEFAULTS.clipSeconds) * 1000;
  return {
    enabled: cfg.CLIPS_ENABLED === "true" && mediaEnabled(cfg) && !!cfg.EGRESS_OUTPUT_DIR?.trim() && !!process.env.EVIDENCE_DIR,
    clipMs,
    maxClipMs: Math.max(clipMs, CLIP_DEFAULTS.maxClipSeconds * 1000),
    checkMaxMs: (cfg.CHECK_CLIP_MAX_SECONDS ?? CLIP_DEFAULTS.checkMaxSeconds) * 1000,
    perSessionHour: cfg.CLIPS_PER_SESSION_HOUR ?? CLIP_DEFAULTS.perSessionHour,
  };
}

// ---------------------------------------------------------------- planning (inside the durable tick)

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;
const ACTIVE: ClipStatus[] = ["requested", "recording"];
const TERMINAL: ClipStatus[] = ["stored", "failed"];
const jobs = (store: Store) => Object.values(store.clips.jobs);

/** Live device tracks of a session (from signed LiveKit webhooks), as `{ sid, stream }`. */
export function liveTracks(session: SessionRow) {
  return Object.entries(session.media?.tracks ?? {})
    .filter(([, track]) => track.live && track.real)
    .map(([sid, track]) => ({ sid, stream: `${track.kind}:${track.source}`, kind: track.kind, source: track.source }));
}

/** Tracks recorded for a flag: cameras always, the laptop microphone only for a speech flag. Never the screen. */
export function flagTracks(session: SessionRow, types: readonly string[]) {
  const speech = types.includes("SPEECH_DETECTED");
  return liveTracks(session).filter((t) => t.source === "camera" || (speech && t.kind === "laptop" && t.source === "microphone"));
}

function newJob(session: SessionRow, track: { sid: string; stream: string }, reason: ClipReason, now: number, stopAt: number, maxStopAt: number,
  extra: Partial<ClipJob> = {}): ClipJob {
  return { id: randomUUID(), orgId: session.orgId, examId: session.examId, sessionId: session.id, reason, itemIds: [], trackSid: track.sid,
    stream: track.stream, requestedAt: now, stopAt, maxStopAt, status: "requested", attempts: 0, nextAt: now, ...extra };
}

/**
 * Create the clip jobs that are due: flag clips for fresh open alerts and check clips for
 * recorded checks in progress. With `dryRun`, only counts what would change (tickDue).
 */
export function planClips(store: Store, settings: ClipSettings, now = Date.now(), dryRun = false): number {
  if (!settings.enabled) return 0;
  let changes = 0;
  const planned = store.clips.planned;
  const mark = (key: string) => { if (!dryRun) planned[key] = now; changes += 1; };

  // Flag clips.
  for (const item of store.triageItems.values()) {
    // Control-plane review items (#118, e.g. CLOCK_HOLD_REVIEW) are not about anything on camera.
    if (item.kind !== "alert" || item.status !== "open" || now - item.createdAt > FLAG_FRESH_MS || isReviewItem(item)) continue;
    if (planned[`skip:item:${item.id}`] !== undefined) continue;
    const session = store.sessions.get(item.sessionId);
    if (!session || store.exams.get(session.examId)?.status !== "OPEN") continue;
    const wanted = flagTracks(session, item.types).filter((t) => planned[`item:${item.id}:${t.sid}`] === undefined
      && streamConsented(store, session.id, t.stream));
    if (!wanted.length) continue;
    if (dryRun) return 1;
    const recent = jobs(store).filter((j) => j.sessionId === session.id && j.reason === "flag" && now - j.requestedAt < 3600_000).length;
    let budget = settings.perSessionHour - recent;
    for (const track of wanted) {
      const running = jobs(store).find((j) => j.sessionId === session.id && j.reason === "flag" && j.trackSid === track.sid && ACTIVE.includes(j.status));
      if (running) {
        running.stopAt = Math.min(running.maxStopAt, Math.max(running.stopAt, now + settings.clipMs));
        if (!running.itemIds.includes(item.id)) running.itemIds.push(item.id);
      } else if (budget > 0) {
        const job = newJob(session, track, "flag", now, now + settings.clipMs, now + settings.maxClipMs, { itemIds: [item.id] });
        store.clips.jobs[job.id] = job;
        budget -= 1;
      } else {
        mark(`skip:item:${item.id}`);
        store.audit.push({ orgId: session.orgId, action: "clips.skipped", payload: { session_id: session.id, exam_id: session.examId, item_id: item.id,
          reason: "session_hourly_limit", limit: settings.perSessionHour } });
        break;
      }
      mark(`item:${item.id}:${track.sid}`);
    }
  }

  // Check clips.
  for (const session of store.sessions.values()) {
    const checks = (session as { checks?: SessionChecks }).checks;
    if (!checks || store.exams.get(session.examId)?.status !== "OPEN") continue;
    for (const step of CLIP_STEPS) {
      const record = checks[step];
      if (!record || record.state !== "in_progress" || record.startedAt === undefined) continue;
      if (now - record.startedAt >= settings.checkMaxMs) continue;
      const device = CHECK_DEVICE[step];
      for (const track of liveTracks(session).filter((t) => t.kind === device && t.source === "camera" && streamConsented(store, session.id, t.stream))) {
        const key = `check:${session.id}:${step}:${record.attempt}:${track.sid}`;
        if (planned[key] !== undefined) continue;
        if (dryRun) return 1;
        const stopAt = record.startedAt + settings.checkMaxMs;
        const job = newJob(session, track, "check", now, stopAt, stopAt, { step, attempt: record.attempt });
        store.clips.jobs[job.id] = job;
        mark(key);
      }
    }
  }

  // Consent withdrawn while recording (#123): stop now. consent.ts also does this at the withdrawal.
  for (const job of jobs(store)) {
    if (!ACTIVE.includes(job.status) || streamConsented(store, job.sessionId, job.stream)) continue;
    if (job.stopAt <= now && job.status === "recording") continue;
    if (dryRun) return 1;
    stopJob(job, now);
    changes += 1;
  }

  // A check window that closed ends its recordings shortly after.
  for (const job of jobs(store)) {
    if (job.reason !== "check" || !ACTIVE.includes(job.status) || !job.step) continue;
    const record = (store.sessions.get(job.sessionId) as { checks?: SessionChecks } | undefined)?.checks?.[job.step];
    const open = record && record.state === "in_progress" && record.attempt === job.attempt;
    if (open) continue;
    const end = Math.min(job.stopAt, Math.max(job.requestedAt, (record?.attempt === job.attempt && record?.endedAt) || now) + CHECK_TAIL_MS);
    if (end < job.stopAt) {
      if (dryRun) return 1;
      job.stopAt = end;
      job.maxStopAt = Math.min(job.maxStopAt, end);
      changes += 1;
    }
  }

  // Housekeeping: old planning marks and old failed jobs.
  for (const [key, at] of Object.entries(planned)) {
    if (now - at > PLANNED_KEEP_MS) { if (dryRun) return 1; delete planned[key]; changes += 1; }
  }
  for (const job of jobs(store)) {
    if (job.status === "failed" && now - (job.endedAt ?? job.requestedAt) > FAILED_KEEP_MS) { if (dryRun) return 1; delete store.clips.jobs[job.id]; changes += 1; }
  }
  return changes;
}

export const clipsDue = (store: Store, settings: ClipSettings, now = Date.now()) => planClips(store, settings, now, true) > 0;

/** End a recording now: a running egress is stopped by the processor; one not started yet is dropped. */
function stopJob(job: ClipJob, now: number) {
  if (job.status === "requested") {
    job.status = "cancelled"; job.purge = true; job.itemIds = []; job.nextAt = 0;
    return;
  }
  job.stopAt = Math.min(job.stopAt, now);
  job.maxStopAt = job.stopAt;
}

/**
 * The candidate withdrew a notice (consent.ts, #123): stop the session's recordings of every track
 * that notice covered, at once. What was recorded before the withdrawal stays evidence of the
 * session (it was recorded with consent) and follows its retention. Returns how many jobs changed.
 */
export function stopWithdrawnClips(store: Store, sessionId: string, now = Date.now()) {
  let count = 0;
  for (const job of jobs(store)) {
    if (job.sessionId !== sessionId || !ACTIVE.includes(job.status) || streamConsented(store, sessionId, job.stream)) continue;
    stopJob(job, now);
    count += 1;
  }
  return count;
}

/**
 * Erasure and retention: stop and discard the clips of these sessions. Finished jobs are removed
 * (their files are store.media rows, deleted by the caller); unfinished ones are cancelled so the
 * processor stops the egress and deletes its output. Returns how many jobs were affected.
 */
export function cancelClips(store: Store, sessionIds: Set<string>) {
  let count = 0;
  for (const job of jobs(store)) {
    if (!sessionIds.has(job.sessionId)) continue;
    count += 1;
    if (TERMINAL.includes(job.status) || (job.status === "cancelled" && !job.egressId)) { delete store.clips.jobs[job.id]; continue; }
    job.status = "cancelled";
    job.purge = true;
    job.itemIds = [];
    job.nextAt = 0;
  }
  for (const key of Object.keys(store.clips.planned)) {
    if ([...sessionIds].some((id) => key.startsWith(`check:${id}:`))) delete store.clips.planned[key];
  }
  return count;
}

/**
 * A check window was abandoned (prechecks.ts `cancelCheck`): discard its recordings. Jobs not started
 * are dropped, running ones are cancelled so the processor stops the egress and deletes its output
 * (an abandoned window is not evidence), and the planning marks of that window are cleared so the
 * fresh window the next start opens (same attempt number) is recorded again. Returns how many jobs changed.
 */
export function discardCheckClips(store: Store, sessionId: string, step: CheckStep, attempt: number) {
  let count = 0;
  for (const job of jobs(store)) {
    if (job.sessionId !== sessionId || job.reason !== "check" || job.step !== step || job.attempt !== attempt) continue;
    if (TERMINAL.includes(job.status) || job.status === "cancelled") continue;
    count += 1;
    if (job.status === "requested" && !job.egressId) { delete store.clips.jobs[job.id]; continue; }
    job.status = "cancelled"; job.purge = true; job.itemIds = []; job.nextAt = 0;
  }
  const prefix = `check:${sessionId}:${step}:${attempt}:`;
  for (const key of Object.keys(store.clips.planned)) if (key.startsWith(prefix)) delete store.clips.planned[key];
  return count;
}

// ---------------------------------------------------------------- LiveKit egress (Twirp over HTTP)

export type EgressResult = { ok: true; info: EgressInfo } | { ok: false; error: string; gone?: boolean };

/** What the clip processor needs from LiveKit egress. A test double implements the same interface. */
export interface EgressService {
  /** Start a Track Egress of one track to a file at `filepath` (as the egress service sees it, without extension). */
  startTrack(request: { room: string; trackSid: string; filepath: string }): Promise<EgressResult>;
  stop(egressId: string, room: string): Promise<EgressResult>;
  info(egressId: string, room: string): Promise<EgressResult>;
}

const EGRESS_STATUS: Record<string, EgressStatus> = {
  EGRESS_STARTING: "starting", EGRESS_ACTIVE: "active", EGRESS_ENDING: "ending", EGRESS_COMPLETE: "complete",
  EGRESS_FAILED: "failed", EGRESS_ABORTED: "aborted", EGRESS_LIMIT_REACHED: "limit_reached",
  0: "starting", 1: "active", 2: "ending", 3: "complete", 4: "failed", 5: "aborted", 6: "limit_reached",
};

/** An EgressInfo as LiveKit sends it (protojson: snake_case or lowerCamelCase, int64 as strings). */
export function parseEgressInfo(raw: unknown): EgressInfo | undefined {
  if (!raw || typeof raw !== "object") return;
  const value = raw as Record<string, unknown>;
  const pick = (...keys: string[]) => keys.map((key) => value[key]).find((v) => v !== undefined && v !== null);
  const egressId = pick("egress_id", "egressId");
  if (typeof egressId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(egressId)) return;
  const results = pick("file_results", "fileResults");
  const file = (Array.isArray(results) ? results[0] : undefined) ?? pick("file") ?? (pick("track") as Record<string, unknown> | undefined);
  const fileRow = file && typeof file === "object" ? file as Record<string, unknown> : {};
  const filename = [fileRow.filename, fileRow.location].find((v): v is string => typeof v === "string" && v.length > 0 && v.length < 1024);
  const size = Number(fileRow.size);
  const error = pick("error");
  return { egressId, status: EGRESS_STATUS[String(pick("status") ?? "")] ?? "unknown",
    ...(filename ? { filename } : {}), ...(Number.isFinite(size) && size > 0 ? { size } : {}),
    ...(typeof error === "string" && error ? { error: error.slice(0, 200) } : {}) };
}

export function liveKitEgress(cfg: Pick<AppConfig, "LIVEKIT_URL" | "LIVEKIT_API_URL" | "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">,
  fetcher: typeof fetch = fetch, timeoutMs = 5_000): EgressService {
  const base = roomServiceUrl(cfg);
  const call = async (method: string, room: string, body: Record<string, unknown>): Promise<EgressResult> => {
    if (!base || !cfg.LIVEKIT_API_KEY || !cfg.LIVEKIT_API_SECRET) return { ok: false, error: "unconfigured" };
    const iat = Math.floor(Date.now() / 1000);
    // A short-lived token that may record this one room (LiveKit server API authentication).
    const token = signJwt(cfg.LIVEKIT_API_SECRET, { iss: cfg.LIVEKIT_API_KEY, sub: "phone-proctor-clips", nbf: iat - 5, iat, exp: iat + 60,
      video: { room, roomRecord: true } });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(`${base}/twirp/livekit.Egress/${method}`, { method: "POST", signal: controller.signal,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      const text = await response.text();
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { parsed = undefined; }
      if (!response.ok) {
        const code = String((parsed as { code?: unknown } | undefined)?.code ?? "");
        return { ok: false, error: `${response.status}${code ? " " + code : ""}`, gone: response.status === 404 || code === "not_found" };
      }
      const row = method === "ListEgress" ? ((parsed as { items?: unknown[] } | undefined)?.items ?? [])[0] : parsed;
      const info = parseEgressInfo(row);
      return info ? { ok: true, info } : { ok: false, error: method === "ListEgress" ? "not_found" : "bad_response", gone: method === "ListEgress" };
    } catch (error) {
      return { ok: false, error: (error as Error).name === "AbortError" ? "timeout" : "unreachable" };
    } finally { clearTimeout(timer); }
  };
  return {
    startTrack: ({ room, trackSid, filepath }) => call("StartTrackEgress", room, { room_name: room, track_id: trackSid, file: { filepath, disable_manifest: true } }),
    stop: (egressId, room) => call("StopEgress", room, { egress_id: egressId }),
    info: (egressId, room) => call("ListEgress", room, { room_name: room, egress_id: egressId }),
  };
}

/** Egress webhooks (`egress_started`, `egress_updated`, `egress_ended`) carry `egressInfo`. */
export function applyEgressWebhook(store: Store, event: { event?: unknown; egressInfo?: unknown; egress_info?: unknown }, now = Date.now()) {
  const info = parseEgressInfo(event.egressInfo ?? event.egress_info);
  if (!info) return { applied: false, reason: "not an egress event" };
  const job = jobs(store).find((j) => j.egressId === info.egressId);
  if (!job) return adoptOrphanEgress(store, event.egressInfo ?? event.egress_info, info, now);
  job.egress = { ...info, at: now };
  return { applied: true };
}

const CLIP_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[^/\\]*$/i;
const EXAM_ROOM = /^exam-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * A running egress of ours that no clip job knows (#129): its start was answered after the job was
 * gone and the answer was lost (a restart between the call and its result, or a start that timed
 * out here but succeeded in LiveKit). It is adopted as a cancelled job, so the processor stops it
 * and discards its output. Only egress into an exam room, writing to a clip path, is adopted.
 */
function adoptOrphanEgress(store: Store, raw: unknown, info: EgressInfo, now: number) {
  if (ENDED.includes(info.status)) return { applied: false, reason: "unknown egress" };
  const value = (raw ?? {}) as Record<string, unknown>;
  const room = EXAM_ROOM.exec(String(value.room_name ?? value.roomName ?? ""));
  const exam = room ? store.exams.get(room[1].toLowerCase()) : undefined;
  const request = (value.track ?? {}) as Record<string, unknown>;
  const file = (request.file ?? {}) as Record<string, unknown>;
  const paths = [info.filename, file.filepath, request.filepath].filter((v): v is string => typeof v === "string");
  const clipId = paths.map((p) => CLIP_ID.exec(p)?.[1]?.toLowerCase()).find(Boolean);
  if (!exam || !clipId) return { applied: false, reason: "unknown egress" };
  // A second egress for a clip that has its own (a retried start): stop it, but never touch the clip's file.
  const known = store.clips.jobs[clipId];
  const id = known ? `orphan-${info.egressId}` : clipId;
  if (store.clips.jobs[id]) return { applied: false, reason: "unknown egress" };
  store.clips.jobs[id] = { id, orgId: exam.orgId, examId: exam.id, sessionId: known?.sessionId ?? "", reason: "flag", itemIds: [], trackSid: "", stream: "",
    requestedAt: now, stopAt: now, maxStopAt: now, status: "cancelled", purge: true, egressId: info.egressId, egress: { ...info, at: now },
    attempts: 0, nextAt: 0, polls: 0 };
  store.audit.push({ orgId: exam.orgId, action: "clips.orphan_egress", payload: { exam_id: exam.id, egress_id: info.egressId, clip_id: id } });
  return { applied: true, reason: "orphan egress stopped" };
}

/** Plaintext egress output older than this, and belonging to no clip job, is deleted by the sweep. */
export const EGRESS_ORPHAN_AGE_MS = 15 * 60_000;
/**
 * A file egress writes for a clip: the clip id (a UUID; StartTrackEgress gets `<prefix>/<clip id>`),
 * an optional suffix LiveKit may add, and a media container extension.
 */
export const EGRESS_OUTPUT_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[_-][A-Za-z0-9_-]{1,64})?\.(?:mp4|webm|ogg|ivf|mkv)$/i;
/** How often the worker sweeps the egress output directory. */
export const EGRESS_SWEEP_MS = 5 * 60_000;

/**
 * Delete egress output that belongs to no clip job (#129): a file of an egress that kept writing
 * after its job was discarded, or of an egress started and lost across a restart. Only regular files
 * at the top of the directory, untouched for `minAgeMs`, are deleted; a file named after a live job
 * is that job's to handle. `jobIds` is read from the store in a consistent read by the caller.
 */
export async function sweepEgressOutput(jobIds: ReadonlySet<string>, outputDir: string, now = Date.now(), minAgeMs = EGRESS_ORPHAN_AGE_MS) {
  let deleted = 0;
  for (const name of await readdir(outputDir).catch(() => [] as string[])) {
    // Only what egress writes (#132): never stored evidence (`<uuid>.bin`) or its temporaries, whatever the config.
    if (!EGRESS_OUTPUT_NAME.test(name)) continue;
    const owner = CLIP_ID.exec(name)?.[1]?.toLowerCase();
    if (owner && jobIds.has(owner)) continue;
    const file = path.join(outputDir, name);
    try {
      const info = await stat(file);
      if (!info.isFile() || now - info.mtimeMs < minAgeMs) continue;
      await unlink(file);
      deleted += 1;
    } catch { /* gone already, or not ours to read */ }
  }
  return deleted;
}

// ---------------------------------------------------------------- processing (outside transactions)

const FORMATS: Array<{ type: string; ext: string; test: (blob: Buffer) => boolean }> = [
  { type: "video/mp4", ext: "mp4", test: (b) => b.length > 12 && b.subarray(4, 8).toString("latin1") === "ftyp" },
  { type: "video/webm", ext: "webm", test: (b) => b.length > 4 && b.readUInt32BE(0) === 0x1a45dfa3 },
  { type: "audio/ogg", ext: "ogg", test: (b) => b.length > 4 && b.subarray(0, 4).toString("latin1") === "OggS" },
];
/** The container of a clip file by its signature (never by its name). */
export const sniffClip = (blob: Buffer) => FORMATS.find((format) => format.test(blob));
export const clipExtension = (type: string) => FORMATS.find((format) => format.type === type)?.ext ?? "bin";

export type ProcessDeps = {
  egress: EgressService;
  storage?: EvidenceStorage;
  quotas?: EvidenceQuota;
  /** Egress output directory as the control plane sees it. */
  outputDir: string;
  /** The same directory as the egress service sees it (the filepath sent with StartTrackEgress). */
  filePrefix: string;
  mutate?: <T>(work: () => T | Promise<T>) => Promise<T>;
  now?: () => number;
};

/** Egress states after which nothing more is written. */
const ENDED: string[] = ["complete", "failed", "aborted", "limit_reached"];

const ACTIONABLE = (job: ClipJob, now: number) =>
  (job.status === "cancelled" && (job.nextAt ?? 0) <= now)
  || (job.status === "requested" && job.nextAt <= now)
  || (job.status === "recording" && (now >= job.stopAt || ["failed", "aborted", "complete", "limit_reached"].includes(job.egress?.status ?? "")))
  || (job.status === "stopping" && (job.nextAt <= now || ["failed", "aborted", "complete", "limit_reached"].includes(job.egress?.status ?? "")))
  // An ingest interrupted by a restart is retried once its lease has passed.
  || (job.status === "ingesting" && job.nextAt <= now);

/** True when processClips has work. Must not mutate anything. */
export function clipProcessDue(store: Store, now = Date.now()) {
  return jobs(store).some((job) => ACTIONABLE(job, now));
}

/** The output file named by egress, inside the output directory, or undefined when it is not this job's. */
export function outputFile(job: Pick<ClipJob, "id">, filename: string | undefined, outputDir: string) {
  if (!filename) return;
  const base = path.basename(filename.replaceAll("\\", "/"));
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(base) || !base.startsWith(job.id)) return;
  const full = path.resolve(outputDir, base);
  return path.dirname(full) === path.resolve(outputDir) ? full : undefined;
}

type Ingested = { assetId: string; type: string; bytes: number; sha256: string } | { error: string };

async function ingest(job: ClipJob, deps: ProcessDeps): Promise<Ingested> {
  const file = outputFile(job, job.egress?.filename, deps.outputDir);
  if (!file) return { error: "unexpected_file" };
  if (!deps.storage) return { error: "storage_unconfigured" };
  let size: number;
  try { size = (await stat(file)).size; } catch { return { error: "file_missing" }; }
  if (size <= 0) return { error: "empty_file" };
  if (size > CLIP_MAX_BYTES) return { error: "too_large" };
  const blob = await readFile(file);
  const format = sniffClip(blob);
  if (!format) return { error: "unknown_format" };
  try { deps.quotas?.check(job.orgId, blob.length); } catch { return { error: "quota" }; }
  const assetId = randomUUID();
  try { await deps.storage.put(assetId, blob); } catch { return { error: "storage_unavailable" }; }
  return { assetId, type: format.type, bytes: blob.length, sha256: createHash("sha256").update(blob).digest("hex") };
}

/**
 * Delete every output file of a clip: the one egress named, and any other file named after the
 * clip (a failed or cancelled egress may have written part of a file without reporting it).
 */
async function discard(job: ClipJob, deps: ProcessDeps) {
  const files = new Set<string>();
  const named = outputFile(job, job.egress?.filename, deps.outputDir);
  if (named) files.add(named);
  for (const name of await readdir(deps.outputDir).catch(() => [] as string[])) {
    const file = outputFile(job, name, deps.outputDir);
    if (file) files.add(file);
  }
  await Promise.all([...files].map((file) => unlink(file).catch(() => undefined)));
}

const backoff = (attempts: number) => Math.min(START_BACKOFF_MAX_MS, 500 * 2 ** Math.min(attempts, 6));

/**
 * One pass over the clip jobs: start due recordings, stop finished ones, read results, and store
 * completed files encrypted. LiveKit and file I/O run outside any transaction; every state change
 * is written back with `mutate` and re-checks that the job still exists (it may have been erased).
 */
export async function processClips(store: Store, deps: ProcessDeps) {
  const mutate = deps.mutate ?? (async <T>(work: () => T | Promise<T>) => work());
  const clock = deps.now ?? Date.now;
  const now = clock();
  const due = jobs(store).filter((job) => ACTIONABLE(job, now)).slice(0, PROCESS_BATCH).map((job) => structuredClone(job));
  const counts = { started: 0, stopped: 0, stored: 0, failed: 0, cancelled: 0 };
  const update = (id: string, change: (job: ClipJob) => void) => mutate(() => {
    const current = store.clips.jobs[id];
    if (current) change(current);
    return current;
  });
  const fail = async (job: ClipJob, error: string) => {
    counts.failed += 1;
    await discard(job, deps);
    await update(job.id, (current) => {
      if (current.status === "cancelled") return;
      current.status = "failed"; current.lastError = error; current.endedAt ??= clock();
      store.audit.push({ orgId: current.orgId, action: "clips.failed", payload: { session_id: current.sessionId, exam_id: current.examId, clip_id: current.id,
        reason: current.reason, error } });
    });
  };

  await Promise.all(due.map(async (job) => {
    const room = roomName(job.examId);
    if (job.status === "cancelled") {
      let ended = !job.egressId || ENDED.includes(job.egress?.status ?? "");
      if (!ended) {
        const stopped = await deps.egress.stop(job.egressId!, room);
        if (!stopped.ok && stopped.gone) ended = true;
      }
      // The file may appear only after the stop: read the latest result once more.
      if (job.egressId) {
        const info = await deps.egress.info(job.egressId, room);
        if (info.ok) { job.egress = { ...info.info, at: clock() }; ended ||= ENDED.includes(info.info.status); }
        else if (info.gone) ended = true;
      }
      await discard(job, deps);
      // An egress still finishing keeps its cancelled row, so the file it writes last is discarded too
      // (#129); after MAX_POLLS the output sweep (sweepEgressOutput) deletes anything left.
      if (!ended && (job.polls ?? 0) < MAX_POLLS) {
        await update(job.id, (current) => {
          if (current.status !== "cancelled") return;
          current.polls = (current.polls ?? 0) + 1; current.nextAt = clock() + POLL_MS;
          if (job.egress) current.egress = job.egress;
        });
        return;
      }
      counts.cancelled += 1;
      await mutate(() => { delete store.clips.jobs[job.id]; });
      return;
    }
    if (job.status === "requested") {
      if (now >= job.stopAt) { await fail(job, job.lastError ? `not_started: ${job.lastError}` : "not_started"); return; }
      const result = await deps.egress.startTrack({ room, trackSid: job.trackSid, filepath: `${deps.filePrefix.replace(/\/+$/, "")}/${job.id}` });
      const outcome = await mutate(() => {
        const current = store.clips.jobs[job.id];
        if (current?.status === "requested") {
          if (result.ok) {
            current.status = "recording"; current.egressId = result.info.egressId; current.startedAt = clock(); current.egress = { ...result.info, at: clock() };
            counts.started += 1;
          } else {
            current.attempts += 1; current.lastError = result.error; current.nextAt = clock() + backoff(current.attempts);
          }
          return "updated";
        }
        if (!result.ok) return "updated";
        // The start succeeded after the job was cancelled (consent withdrawn, erasure, retention) or
        // removed (#129): keep the egress id on a cancelled row so the recording is stopped and its
        // file discarded when it lands, even though nobody will ever look at this clip.
        const row: ClipJob = current ?? { ...job, status: "cancelled" };
        row.status = "cancelled"; row.purge = true; row.itemIds = []; row.egressId = result.info.egressId;
        row.egress = { ...result.info, at: clock() }; row.nextAt = 0; row.polls = 0;
        store.clips.jobs[row.id] = row;
        store.audit.push({ orgId: row.orgId, action: "clips.cancelled_after_start", payload: { session_id: row.sessionId, exam_id: row.examId, clip_id: row.id } });
        return "orphan";
      });
      if (outcome === "orphan" && result.ok) {
        // Stop it now rather than at the next pass; the next pass discards its output.
        await deps.egress.stop(result.info.egressId, room);
      }
      return;
    }
    const terminal = job.egress && ["failed", "aborted", "complete", "limit_reached"].includes(job.egress.status);
    if (job.status === "recording" && !terminal) {
      const result = await deps.egress.stop(job.egressId!, room);
      counts.stopped += 1;
      await update(job.id, (current) => {
        if (current.status !== "recording") return;
        current.status = "stopping"; current.endedAt = clock(); current.nextAt = clock() + 1_000; current.polls = 0;
        if (result.ok) current.egress = { ...result.info, at: clock() };
      });
      return;
    }
    if (!terminal) {
      // Stopping: no webhook yet. Poll ListEgress, and give up after a while.
      if ((job.polls ?? 0) >= MAX_POLLS) { await fail(job, "egress_timeout"); return; }
      const result = await deps.egress.info(job.egressId!, room);
      await update(job.id, (current) => {
        current.polls = (current.polls ?? 0) + 1; current.nextAt = clock() + POLL_MS;
        if (result.ok) current.egress = { ...result.info, at: clock() };
        else if (result.gone) current.lastError = "egress_gone";
      });
      return;
    }
    if (job.egress!.status === "failed" || job.egress!.status === "aborted") {
      // An aborted egress may still have written part of the file: keep it when it is usable.
      if (!job.egress!.filename) { await fail(job, `egress_${job.egress!.status}${job.egress!.error ? ": " + job.egress!.error : ""}`); return; }
    }
    const leased = await update(job.id, (current) => {
      if (!["recording", "stopping", "ingesting"].includes(current.status)) return;
      current.status = "ingesting"; current.endedAt ??= clock(); current.nextAt = clock() + INGEST_LEASE_MS;
    });
    if (!leased || leased.status !== "ingesting") { await discard(job, deps); return; }
    const stored = await ingest(job, deps);
    if ("error" in stored) { await fail(job, stored.error); return; }
    const kept = await mutate(() => {
      const current = store.clips.jobs[job.id];
      if (!current || current.status === "cancelled" || current.purge) return false;
      const session = store.sessions.get(current.sessionId);
      if (!session || store.privacy.purged[current.sessionId]) return false;
      const at = clock();
      const asset = { id: stored.assetId, orgId: current.orgId, sessionId: current.sessionId, key: `${current.orgId}/${current.sessionId}/${stored.assetId}`,
        type: stored.type, bytes: stored.bytes, sha256: stored.sha256, status: "verified", attempts: 0 };
      store.media.set(asset.id, Object.assign(asset, { purpose: "clip", receivedAt: new Date(at).toISOString(), clipId: current.id }));
      deps.quotas?.add(current.orgId, stored.bytes);
      current.status = "stored"; current.assetId = stored.assetId; current.contentType = stored.type; current.bytes = stored.bytes; current.storedAt = at;
      for (const itemId of current.itemIds) {
        const item = store.triageItems.get(itemId);
        if (item) item.updatedAt = Math.max(item.updatedAt, at);
      }
      store.audit.push({ orgId: current.orgId, action: "clips.stored", payload: { session_id: current.sessionId, exam_id: current.examId, clip_id: current.id,
        asset_id: stored.assetId, reason: current.reason, ...(current.step ? { step: current.step } : {}), item_ids: current.itemIds, bytes: stored.bytes,
        duration_ms: (current.endedAt ?? at) - (current.startedAt ?? current.requestedAt) } });
      return true;
    });
    // Plaintext never outlives the encrypted copy; a discarded clip leaves no file behind.
    await discard(job, deps);
    if (kept) counts.stored += 1;
    else await deps.storage?.delete(stored.assetId).catch(() => undefined);
  }));
  return counts;
}

// ---------------------------------------------------------------- views and routes

export type ClipView = {
  id: string; asset_id: string | null; reason: ClipReason; step: ClipStep | null; stream: string; status: ClipStatus;
  started_at: number | null; ended_at: number | null; content_type: string | null; bytes: number | null; url: string | null;
  /** Always true: recording starts at the flag or when the check starts, never before. */
  starts_at_trigger: true; error: string | null;
};

export function clipView(job: ClipJob): ClipView {
  return { id: job.id, asset_id: job.assetId ?? null, reason: job.reason, step: job.step ?? null, stream: job.stream, status: job.status,
    started_at: job.startedAt ?? null, ended_at: job.endedAt ?? null, content_type: job.contentType ?? null, bytes: job.bytes ?? null,
    url: job.assetId && job.status === "stored" ? `/api/v1/media/${job.assetId}/clip` : null, starts_at_trigger: true,
    error: job.status === "failed" ? job.lastError ?? "failed" : null };
}

export const clipsForItem = (store: Store, itemId: string) => jobs(store).filter((job) => job.itemIds.includes(itemId) && job.status !== "cancelled");
export const clipsForSession = (store: Store, sessionId: string) => jobs(store).filter((job) => job.sessionId === sessionId && job.status !== "cancelled");

/** Parse one `Range: bytes=a-b` header against a body of `size` bytes. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | undefined {
  if (!header) return;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return "invalid";
  let start: number, end: number;
  if (!match[1]) { start = Math.max(0, size - Number(match[2])); end = size - 1; }
  else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return "invalid";
  return { start, end };
}

/**
 * Who may play a clip: while the exam is open, staff who can watch it live on this exam (the clip
 * is a short recording of a feed they may already watch, needed to handle the flag); after that,
 * reviewers with media.read and a recent step-up. Every play is in the access log.
 */
export function authorizeClip(store: Store, ctx: StaffContext, examId: string) {
  store.assertExamScope(ctx, examId);
  const scoped = store.examContext(ctx, examId);
  if (store.exams.get(examId)?.status === "OPEN" && scoped.permissions.has("session.live_view")) return scoped;
  store.require(scoped, "media.read", examId);
  return scoped;
}

/** A play's seeks within this window are part of the play already logged. */
export const CLIP_PLAY_WINDOW_MS = 10 * 60_000;

/**
 * When each person last had a play of each clip logged (process memory). Losing it (a restart,
 * another API instance) only logs a seek as a new play: never a play without a row.
 */
export class ClipPlays {
  private logged = new Map<string, number>();
  constructor(private windowMs = CLIP_PLAY_WINDOW_MS, private max = 50_000) {}
  recent(userId: string, assetId: string, now: number) {
    const at = this.logged.get(`${userId}|${assetId}`);
    return at !== undefined && now - at < this.windowMs;
  }
  note(userId: string, assetId: string, now: number) {
    const key = `${userId}|${assetId}`;
    this.logged.delete(key);
    this.logged.set(key, now);
    if (this.logged.size > this.max) for (const [k, at] of this.logged) { if (this.logged.size <= this.max && now - at < this.windowMs) break; this.logged.delete(k); }
  }
}

export function installClips(app: Express, store: Store, cfg: AppConfig, staffFrom: (req: Request) => StaffContext,
  services: () => { storage?: EvidenceStorage }) {
  const handle = (fn: (req: Request, res: Response) => unknown): RequestHandler => (req, res, next) => {
    try { Promise.resolve(fn(req, res)).catch(next); } catch (error) { next(error); }
  };
  const plays = new ClipPlays();

  // Clip playback (Range supported, so the console's player can seek). Audited once per play.
  app.get("/api/v1/media/:id/clip", handle(async (req, res) => {
    const ctx = staffFrom(req);
    const asset = store.media.get(String(req.params.id)) as (ReturnType<Store["media"]["get"]> & { purpose?: string; clipId?: string }) | undefined;
    if (!asset || asset.status !== "verified" || asset.purpose !== "clip") throw new ApiError("NOT_FOUND", "clip unavailable", 404);
    store.assertOrg(ctx, asset.orgId);
    const session = store.sessions.get(asset.sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "clip unavailable", 404);
    const scoped = authorizeClip(store, ctx, session.examId);
    const { storage } = services();
    if (!storage) throw new ApiError("UNAVAILABLE", "private evidence storage is not configured", 503);
    let blob: Buffer;
    try { blob = await storage.get(asset.id, CLIP_MAX_BYTES); }
    catch { throw new ApiError("UNAVAILABLE", "evidence could not be read or its integrity could not be verified", 503); }
    if (createHash("sha256").update(blob).digest("hex") !== asset.sha256) throw new ApiError("UNAVAILABLE", "evidence digest mismatch", 503);
    const range = byteRange(req.get("range"), blob.length);
    if (range === "invalid") { res.status(416).setHeader("Content-Range", `bytes */${blob.length}`); res.end(); return; }
    // One access-log row per play (#129): a request from the start, and any request (whatever its
    // Range, `bytes=1-` included) when this person has no logged play of this clip in the last window.
    const now = Date.now();
    if (!range || range.start === 0 || !plays.recent(scoped.userId, asset.id, now)) {
      store.auditAccess({ orgId: scoped.orgId, actorId: scoped.userId, action: "evidence.clip_view",
        payload: { asset_id: asset.id, clip_id: asset.clipId ?? null, session_id: session.id, exam_id: session.examId,
          ...(range ? { range: `${range.start}-${range.end}` } : {}) } });
      plays.note(scoped.userId, asset.id, now);
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Disposition", `inline; filename="${asset.id}.${clipExtension(asset.type)}"`);
    res.type(asset.type);
    if (range) {
      res.status(206).setHeader("Content-Range", `bytes ${range.start}-${range.end}/${blob.length}`);
      res.send(blob.subarray(range.start, range.end + 1));
    } else res.send(blob);
  }));

  // Everything recorded for one candidate: flag stills and clips, and the recorded checks.
  app.get("/api/v1/sessions/:id/evidence", handle((req, res) => {
    const ctx = staffFrom(req);
    const session = store.sessions.get(String(req.params.id));
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, session.orgId);
    store.requireOnExam(ctx, "session.read", session.examId);
    const episodes = new Map((session.ai?.episodes ?? []).map((e) => [e.id, e]));
    const stills = [...store.media.values()].filter((m) => m.sessionId === session.id && m.status === "verified"
      && (m as { purpose?: string }).purpose === "flag_still").map((m) => {
      const meta = (m as { still?: { episodeId: string; type: string; stream: string; capturedAt: number } }).still;
      return { asset_id: m.id, url: `/api/v1/media/${m.id}/thumbnail`, type: meta?.type ?? episodes.get(meta?.episodeId ?? "")?.type ?? null,
        stream: meta?.stream ?? null, captured_at: meta?.capturedAt ?? null, episode_id: meta?.episodeId ?? null,
        // The finding's details (#136), for a caption worded like the flag itself.
        details: episodes.get(meta?.episodeId ?? "")?.details ?? null };
    }).sort((a, b) => (a.captured_at ?? 0) - (b.captured_at ?? 0));
    // #134: cameras the automatic checks flagged whose recording the candidate hasn't agreed to (or
    // withdrew): their stills are refused (stills.ts), so the console says why there are none.
    const flagged = new Set((session.ai?.episodes ?? []).filter((e) => (e.source ?? "worker") === "worker")
      .flatMap((e) => e.evidence.map((v) => v.stream)).filter((stream) => /^(laptop:(camera|screen_share)|phone:(camera|front))$/.test(stream)));
    const withheld = [...flagged].filter((stream) => !streamConsented(store, session.id, stream)).map((stream) => {
      const [kind, source] = stream.split(":") as [ConsentDevice, string];
      return { stream, withdrawn: consentWithdrawn(store, session.id, kind, sourceCapability(kind, source)!) };
    });
    res.json({ session_id: session.id, clips_enabled: clipSettings(cfg).enabled, stills, stills_without_consent: withheld,
      clips: clipsForSession(store, session.id).sort((a, b) => a.requestedAt - b.requestedAt).map(clipView) });
  }));
}
