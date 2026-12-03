import { randomUUID } from "node:crypto";
import { z } from "zod";
import { deleteSessionEvidenceRows, pruneAuditRows, upsertRetentionPolicy } from "./db/privacy.js";
import { enqueuePersist } from "./db/persist.js";
import { EvidenceStorage } from "./evidence.js";
import type { RetentionPolicy, RetentionRun } from "./privacy-state.js";
import { ApiError, type StaffContext, type Store } from "./store.js";
import { dropBaselines, sweepBaselines } from "./worker-baselines.js";
import { cancelClips } from "./clips.js";

/**
 * Evidence retention (#104). The institution (data fiduciary) chooses retention periods within
 * platform bounds; this module computes what has expired and deletes it.
 *
 * | Data                                                     | Default                              |
 * | -------------------------------------------------------- | ------------------------------------ |
 * | Evidence of a flagged session (flag stills, flag clips,   | 365 days after the exam closes       |
 * | recorded pre-exam checks, AI findings, triage queue items)|                                      |
 * | Evidence of a cleared (never flagged) session, including  | 90 days after the exam closes        |
 * | its recorded pre-exam checks and any dismissed flag's     |                                      |
 * | stills and clips                                          |                                      |
 * | With the session's evidence (#123): integrity hints and   | same period as the session's         |
 * | signals, events (memory, `event` table, raw outbox),      | evidence (flagged or cleared)        |
 * | check records and notes (`precheck_step`), the timeline,  |                                      |
 * | human findings with decided appeals, the managed-computer |                                      |
 * | certificate fingerprint                                   |                                      |
 * | Live views (LiveKit, preview frames)                      | never stored                         |
 * | AI worker baselines (face template, head-pose and phone    | deleted when the session ends or the |
 * | placement references; encrypted, worker-baselines.ts)     | exam closes; voice: not collected    |
 * | Access log (audit_action)                                 | 7 years, never shorter than evidence |
 *
 * A session is flagged when it has a human finding not cleared, or a triage alert that was
 * escalated or resolved with an action other than dismissing it. Nothing is deleted while the
 * session is under legal hold or one of its findings has an undecided appeal. Retention counts
 * from the exam's close; evidence of an exam that is still open never expires.
 */

const DAY = 86_400_000;

/** The private evidence directory (EVIDENCE_DIR), or undefined when evidence storage is not configured. */
export function evidenceStorage(store: Store): EvidenceStorage | undefined {
  const directory = process.env.EVIDENCE_DIR;
  return directory ? new EvidenceStorage(directory, store.keyring) : undefined;
}

export const RETENTION_DEFAULTS: RetentionPolicy = Object.freeze({
  flagged_evidence_days: 365,
  cleared_evidence_days: 90,
  audit_log_days: 7 * 365,
  exam_override_min_days: 30,
  exam_override_max_days: 730,
});

/** Platform bounds. An institution can change its policy only within these. */
export const RETENTION_BOUNDS = {
  flagged_evidence_days: [30, 1095],
  cleared_evidence_days: [7, 365],
  audit_log_days: [365, 3650],
  exam_override_min_days: [7, 365],
  exam_override_max_days: [30, 1095],
} as const;

const days = (key: keyof typeof RETENTION_BOUNDS) => z.number().int().min(RETENTION_BOUNDS[key][0]).max(RETENTION_BOUNDS[key][1]);

export const retentionPolicySchema = z.strictObject({
  flagged_evidence_days: days("flagged_evidence_days"),
  cleared_evidence_days: days("cleared_evidence_days"),
  audit_log_days: days("audit_log_days"),
  exam_override_min_days: days("exam_override_min_days"),
  exam_override_max_days: days("exam_override_max_days"),
}).superRefine((value, ctx) => {
  if (value.cleared_evidence_days > value.flagged_evidence_days) {
    ctx.addIssue({ code: "custom", path: ["cleared_evidence_days"], message: "must not exceed flagged_evidence_days" });
  }
  if (value.exam_override_min_days > value.exam_override_max_days) {
    ctx.addIssue({ code: "custom", path: ["exam_override_min_days"], message: "must not exceed exam_override_max_days" });
  }
  const longest = Math.max(value.flagged_evidence_days, value.exam_override_max_days);
  if (value.audit_log_days < longest) {
    ctx.addIssue({ code: "custom", path: ["audit_log_days"], message: `must be at least the longest evidence retention (${longest} days)` });
  }
});

export function orgPolicy(store: Store, orgId: string): RetentionPolicy {
  return { ...RETENTION_DEFAULTS, ...store.privacy.policies[orgId] };
}

export function setOrgPolicy(store: Store, ctx: StaffContext, body: z.infer<typeof retentionPolicySchema>) {
  const policy: RetentionPolicy = { ...body, updated_at: Date.now(), updated_by: ctx.userId };
  const before = orgPolicy(store, ctx.orgId);
  store.privacy.policies[ctx.orgId] = policy;
  store.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "retention.policy_updated", payload: {
    before: pickDays(before), after: pickDays(policy) } });
  if (process.env.DATABASE_URL) enqueuePersist(() => upsertRetentionPolicy(ctx.orgId, pickDays(policy), ctx.userId));
  return policy;
}

const pickDays = (p: RetentionPolicy) => ({ flagged_evidence_days: p.flagged_evidence_days, cleared_evidence_days: p.cleared_evidence_days,
  audit_log_days: p.audit_log_days, exam_override_min_days: p.exam_override_min_days, exam_override_max_days: p.exam_override_max_days });

/** Effective periods for one exam: its policy's `retention_days` (clamped to the organisation's bounds) replaces the flagged period. */
export function examRetention(store: Store, examId: string) {
  const exam = store.exams.get(examId);
  const policy = orgPolicy(store, exam?.orgId ?? "");
  const body = store.policies.get(exam?.policyId ?? "")?.body as { retention_days?: unknown } | undefined;
  const requested = typeof body?.retention_days === "number" && Number.isFinite(body.retention_days) ? Math.round(body.retention_days) : undefined;
  const flagged = requested === undefined ? policy.flagged_evidence_days
    : Math.min(policy.exam_override_max_days, Math.max(policy.exam_override_min_days, requested));
  return { flaggedDays: flagged, clearedDays: Math.min(policy.cleared_evidence_days, flagged), override: requested, auditDays: policy.audit_log_days };
}

/** Per-session lookups built once per plan. */
function indexes(store: Store) {
  const flagged = new Set<string>();
  for (const finding of store.findings.values()) if (finding.status !== "cleared") flagged.add(finding.sessionId);
  for (const item of store.triageItems.values()) {
    if (item.kind !== "alert") continue;
    if (item.escalated || item.status === "open" || !["dismiss", "placement_accepted"].includes(item.action ?? "")) flagged.add(item.sessionId);
  }
  const appealed = new Set<string>();
  for (const appeal of store.appeals.values()) {
    if (appeal.outcome) continue;
    const finding = store.findings.get(appeal.findingId);
    if (finding) appealed.add(finding.sessionId);
  }
  const media = new Map<string, { ids: string[]; bytes: number }>();
  for (const asset of store.media.values()) {
    const row = media.get(asset.sessionId) ?? { ids: [], bytes: 0 };
    row.ids.push(asset.id); row.bytes += asset.bytes;
    media.set(asset.sessionId, row);
  }
  const triage = new Map<string, string[]>();
  for (const item of store.triageItems.values()) triage.set(item.sessionId, [...(triage.get(item.sessionId) ?? []), item.id]);
  return { flagged, appealed, media, triage };
}

export type RetentionCandidate = {
  session_id: string; org_id: string; exam_id: string; flagged: boolean; retention_days: number; due_at: number;
  media_assets: number; media_bytes: number; ai_episodes: number; triage_items: number;
  blocked?: "legal_hold" | "open_appeal";
};

/**
 * What the job would delete at `now`, without changing anything. `due` excludes blocked sessions,
 * which are listed separately; `upcoming` counts sessions of closed exams that are not due yet.
 */
export function retentionPlan(store: Store, now = Date.now(), opts: { orgId?: string; examId?: string } = {}) {
  const ix = indexes(store);
  const due: RetentionCandidate[] = [];
  const blocked: RetentionCandidate[] = [];
  let upcoming = 0;
  let nextDueAt: number | undefined;
  const openExams = new Set<string>();
  const unstamped: string[] = [];
  for (const session of store.sessions.values()) {
    if (opts.orgId && session.orgId !== opts.orgId) continue;
    if (opts.examId && session.examId !== opts.examId) continue;
    if (evidencePurgedAt(store, session.id) !== undefined) continue;
    const exam = store.exams.get(session.examId);
    if (!exam) continue;
    if (exam.status !== "CLOSED") { openExams.add(exam.id); continue; }
    if (exam.closedAt === undefined) { if (!unstamped.includes(exam.id)) unstamped.push(exam.id); continue; }
    const periods = examRetention(store, exam.id);
    const flagged = ix.flagged.has(session.id);
    const retentionDays = flagged ? periods.flaggedDays : periods.clearedDays;
    const dueAt = exam.closedAt + retentionDays * DAY;
    if (dueAt > now) {
      upcoming += 1;
      nextDueAt = nextDueAt === undefined ? dueAt : Math.min(nextDueAt, dueAt);
      continue;
    }
    const media = ix.media.get(session.id);
    const row: RetentionCandidate = { session_id: session.id, org_id: session.orgId, exam_id: exam.id, flagged, retention_days: retentionDays,
      due_at: dueAt, media_assets: media?.ids.length ?? 0, media_bytes: media?.bytes ?? 0, ai_episodes: session.ai?.episodes.length ?? 0,
      triage_items: ix.triage.get(session.id)?.length ?? 0 };
    if (store.legalHold.has(session.id)) blocked.push({ ...row, blocked: "legal_hold" });
    else if (ix.appealed.has(session.id)) blocked.push({ ...row, blocked: "open_appeal" });
    else due.push(row);
  }
  due.sort((a, b) => a.org_id.localeCompare(b.org_id) || a.due_at - b.due_at || a.session_id.localeCompare(b.session_id));
  return { now, due, blocked, upcoming, next_due_at: nextDueAt, open_exams: openExams.size, exams_without_close_time: unstamped };
}

/** Session fields that hold personal data. The lifecycle state, ids and counters stay. */
const SESSION_DATA_KEYS = ["timeline", "ai", "risk", "signals", "beacon", "media", "observationSignal", "connectionSignal", "phoneSignal",
  "streamSignal", "placementAcceptedAt", "phoneSeenAt", "checks",
  // When the candidate was in the exam (#144 F1): a late finding would otherwise still match it (#146 item 3).
  "examSpans"] as const;

/**
 * In-memory records of these sessions that hold personal data, shared by erasure (privacy.ts) and
 * retention (#123): human findings with their appeals, revisions and reviewer assignments; evidence
 * manifests; events and the raw outbox (integrity hints included); shadow scores and feature
 * windows; camera counters; the session's timeline, signals (raw hints), check records (device and
 * staff notes), AI state and media state; the managed-computer certificate fingerprint of its devices.
 * Raw outbox rows without a session id predate #123 and cannot be attributed: they are dropped too
 * (the outbox is a bounded export buffer that nothing reads back).
 */
export function dropSessionRecords(store: Store, ids: Set<string>) {
  const findingIds = new Set([...store.findings.values()].filter((f) => ids.has(f.sessionId)).map((f) => f.id));
  for (const id of findingIds) store.findings.delete(id);
  let appeals = 0;
  for (const [id, appeal] of store.appeals) if (findingIds.has(appeal.findingId)) { store.appeals.delete(id); appeals += 1; }
  store.revisions = store.revisions.filter((row) => !findingIds.has(row.findingId));
  store.reviewAssign = store.reviewAssign.filter((row) => !findingIds.has(row.findingId));
  for (const [id, manifest] of store.manifests) if (ids.has(manifest.sessionId)) store.manifests.delete(id);
  const eventsBefore = store.events.length;
  store.events = store.events.filter((event) => !ids.has(event.sessionId));
  const outboxBefore = store.rawOutbox.length;
  store.rawOutbox = store.rawOutbox.filter((row) => row.sessionId !== undefined && !ids.has(row.sessionId));
  store.shadows = store.shadows.filter((row) => !ids.has(row.sessionId));
  store.windows = store.windows.filter((row) => !ids.has(row.sessionId));
  let checks = 0;
  const enrollments = new Set<string>();
  for (const id of ids) {
    const session = store.sessions.get(id);
    if (!session) continue;
    enrollments.add(session.enrollmentId);
    store.cameraFlags.delete(id);
    checks += Object.keys((session as { checks?: object }).checks ?? {}).length;
    for (const key of SESSION_DATA_KEYS) delete (session as Record<string, unknown>)[key];
  }
  for (const device of store.devices.values()) if (enrollments.has(device.enrollmentId)) delete device.managedFingerprint;
  return { findings: findingIds.size, appeals, events: eventsBefore - store.events.length, raw_outbox: outboxBefore - store.rawOutbox.length, checks };
}

/**
 * Delete the evidence of `sessionIds` (one organisation) inside the current write transaction.
 * Blocks are re-checked here: the plan may be stale. Returns the evidence files to delete after commit.
 * Exactly one hash-chained audit entry describes the batch (ids and counts, no personal data).
 */
export async function purgeSessions(store: Store, orgId: string, sessionIds: string[], now = Date.now(), batchId = randomUUID()) {
  const ix = indexes(store);
  const plan = new Map(retentionPlan(store, now, { orgId }).due.map((row) => [row.session_id, row]));
  const ids = sessionIds.filter((id) => plan.has(id) && !store.legalHold.has(id) && !ix.appealed.has(id));
  const set = new Set(ids);
  const assets: string[] = [];
  let bytes = 0, episodes = 0;
  const triageIds: string[] = [];
  for (const asset of [...store.media.values()]) {
    if (!set.has(asset.sessionId)) continue;
    assets.push(asset.id); bytes += asset.bytes;
    store.media.delete(asset.id);
  }
  for (const item of [...store.triageItems.values()]) {
    if (set.has(item.sessionId)) { triageIds.push(item.id); store.triageItems.delete(item.id); }
  }
  // Clip files are media rows (above); clip records go with them.
  cancelClips(store, set);
  for (const id of ids) {
    const session = store.sessions.get(id)!;
    episodes += session.ai?.episodes.length ?? 0;
    dropBaselines(store, id);
    store.privacy.purged[id] = { at: now, batchId };
    session.evidencePurgedAt = now;
  }
  // Hints and signals, events, the raw outbox, check records, the timeline, findings and decided appeals (#123).
  const dropped = dropSessionRecords(store, set);
  const durable = ids.length ? await deleteSessionEvidenceRows(orgId, ids) : undefined;
  const counts = { sessions: ids.length, media_assets: assets.length, media_bytes: bytes,
    ai_findings: durable?.aiFindings ?? episodes, ai_episodes_in_memory: episodes, triage_items: Math.max(triageIds.length, durable?.triageItems ?? 0),
    findings: dropped.findings, appeals: dropped.appeals, events_in_memory: dropped.events, events: durable?.events ?? dropped.events,
    raw_outbox: dropped.raw_outbox, prechecks: durable?.prechecks ?? dropped.checks };
  if (ids.length) {
    store.audit.push({ orgId, action: "retention.purge", payload: { batch_id: batchId, at: new Date(now).toISOString(), counts,
      session_ids: ids, asset_ids: assets, triage_item_ids: triageIds,
      retention_days: Object.fromEntries(ids.map((id) => [id, plan.get(id)!.retention_days])) } });
  }
  return { batchId, sessionIds: ids, files: assets, counts };
}

export type Mutate = <T>(work: () => T | Promise<T>) => Promise<T>;
export type Inspect = <T>(work: () => T) => Promise<T>;

export type RetentionOptions = {
  mutate?: Mutate;
  inspect?: Inspect;
  storage?: EvidenceStorage;
  now?: () => number;
  batchSize?: number;
  maxBatches?: number;
  orphanGraceMs?: number;
  /** Test hook: runs inside each purge transaction after the rows were deleted (throw to simulate a crash before commit). */
  beforeCommit?: () => void | Promise<void>;
  /** Test hook: replaces file deletion after commit (simulate a crash between commit and file removal). */
  deleteFiles?: (ids: string[]) => Promise<void>;
};

export const RETENTION_INTERVAL_MS = 3600_000;
const RUNS_KEPT = 50;

/** True when the scheduled job should run (at most hourly; sooner only to finish a backlog). */
export function retentionDue(store: Store, now = Date.now()) {
  const last = store.privacy.lastRunAt;
  if (last === undefined) return true;
  const previous = store.privacy.runs.at(-1);
  if (previous?.more_due && now - last >= 60_000) return true;
  return now - last >= RETENTION_INTERVAL_MS;
}

/**
 * One retention run: stamp close times, purge due sessions in batches (one transaction and one
 * audit entry per batch), delete their files after each commit, prune the access log, then sweep
 * orphaned files. Idempotent: purged sessions are recorded and never selected again; a crash
 * between commit and file deletion leaves files without rows, which the orphan sweep removes.
 */
export async function runRetention(store: Store, opts: RetentionOptions = {}): Promise<RetentionRun> {
  const mutate: Mutate = opts.mutate ?? (async (work) => work());
  const inspect: Inspect = opts.inspect ?? (async (work) => work());
  const clock = opts.now ?? Date.now;
  const batchSize = opts.batchSize ?? 100;
  const maxBatches = opts.maxBatches ?? 20;
  const run: RetentionRun = { id: randomUUID(), started_at: clock(), batches: 0, sessions: 0, media_assets: 0, ai_findings: 0, triage_items: 0,
    audit_rows: 0, files_deleted: 0, file_errors: 0, orphans_deleted: 0, blocked: { legal_hold: 0, open_appeal: 0 }, more_due: false };
  await mutate(() => {
    store.privacy.lastRunAt = run.started_at;
    // Exams closed before close times were recorded: their retention starts now (never earlier).
    for (const exam of store.exams.values()) if (exam.status === "CLOSED" && exam.closedAt === undefined) exam.closedAt = run.started_at;
    // Safety net for the server tick: baselines of ended sessions and closed exams never outlive this run.
    run.worker_baselines = sweepBaselines(store, run.started_at);
  });
  const deleteFiles = opts.deleteFiles ?? (async (ids: string[]) => {
    if (!opts.storage) return;
    for (const id of ids) {
      try { if (await opts.storage.delete(id)) run.files_deleted += 1; } catch { run.file_errors += 1; }
    }
  });
  try {
    const plan = await inspect(() => retentionPlan(store, clock()));
    run.blocked.legal_hold = plan.blocked.filter((row) => row.blocked === "legal_hold").length;
    run.blocked.open_appeal = plan.blocked.filter((row) => row.blocked === "open_appeal").length;
    const byOrg = new Map<string, string[]>();
    for (const row of plan.due) byOrg.set(row.org_id, [...(byOrg.get(row.org_id) ?? []), row.session_id]);
    const batches: Array<[string, string[]]> = [];
    for (const [orgId, ids] of byOrg) for (let i = 0; i < ids.length; i += batchSize) batches.push([orgId, ids.slice(i, i + batchSize)]);
    run.more_due = batches.length > maxBatches;
    for (const [orgId, ids] of batches.slice(0, maxBatches)) {
      const result = await mutate(async () => {
        const purged = await purgeSessions(store, orgId, ids, clock());
        await opts.beforeCommit?.();
        return purged;
      });
      run.batches += 1;
      run.sessions += result.counts.sessions;
      run.media_assets += result.counts.media_assets;
      run.ai_findings += result.counts.ai_findings;
      run.triage_items += result.counts.triage_items;
      // Only after the commit: a crash here leaves orphaned files, never rows pointing at missing files.
      await deleteFiles(result.files);
    }
    const orgs = await inspect(() => [...store.orgs.keys()]);
    for (const orgId of orgs) {
      const pruned = await mutate(async () => {
        const policy = orgPolicy(store, orgId);
        const result = await pruneAuditRows(orgId, policy.audit_log_days, undefined, heldReferences(store, orgId));
        if (!result || (!result.chained && !result.legacy)) return 0;
        store.audit.push({ orgId, action: "retention.audit_pruned", payload: { through_seq: result.through ?? null,
          anchor_hash: result.anchor ?? null, deleted: result.chained + result.legacy, older_than_days: policy.audit_log_days } });
        return result.chained + result.legacy;
      });
      run.audit_rows += pruned;
    }
    if (opts.storage) run.orphans_deleted = await sweepOrphans(store, opts.storage, inspect, opts.orphanGraceMs ?? 3600_000, clock());
  } catch (error) {
    run.error = error instanceof Error ? error.message.slice(0, 300) : "retention run failed";
  }
  run.finished_at = clock();
  await mutate(() => {
    run.purged_pruned = prunePurged(store, run.finished_at!);
    store.privacy.runs.push(run);
    if (store.privacy.runs.length > RUNS_KEPT) store.privacy.runs.splice(0, store.privacy.runs.length - RUNS_KEPT);
  }).catch(() => undefined);
  return run;
}

/** When this session's evidence was deleted (retention or erasure), if it was. */
export function evidencePurgedAt(store: Store, sessionId: string): number | undefined {
  return store.privacy.purged[sessionId]?.at ?? store.sessions.get(sessionId)?.evidencePurgedAt;
}

/**
 * Forget purge records older than the retention horizon (#131): the organisation's access-log
 * period, the longest any record of the purge is kept (the purge's own audit entry included).
 * privacy.purged is one checkpoint row rewritten whenever privacy state changes, so it must not
 * grow forever. The session keeps `evidencePurgedAt`, so it is never selected again; a record whose
 * session no longer exists has nothing left to protect and goes at once.
 */
export function prunePurged(store: Store, now = Date.now()) {
  let pruned = 0;
  for (const [id, record] of Object.entries(store.privacy.purged)) {
    const session = store.sessions.get(id);
    if (session) {
      if (now - record.at < orgPolicy(store, session.orgId).audit_log_days * DAY) continue;
      session.evidencePurgedAt ??= record.at;
    }
    delete store.privacy.purged[id];
    pruned += 1;
  }
  return pruned;
}

/** Sessions of an organisation under legal hold, and their enrollments: access-log entries naming them are kept. */
export function heldReferences(store: Store, orgId: string) {
  const sessionIds: string[] = [], enrollmentIds = new Set<string>();
  for (const id of store.legalHold.keys()) {
    const session = store.sessions.get(id);
    if (!session || session.orgId !== orgId) continue;
    sessionIds.push(session.id);
    enrollmentIds.add(session.enrollmentId);
  }
  return { sessionIds, enrollmentIds: [...enrollmentIds] };
}

/**
 * Delete evidence files that no media row references (left by a crash between commit and file
 * deletion, or by a rolled-back upload). Files younger than `graceMs` are kept: an upload writes
 * its file just before its row commits.
 */
export async function sweepOrphans(store: Store, storage: EvidenceStorage, inspect: Inspect, graceMs: number, now = Date.now()) {
  const files = await storage.list();
  const known = await inspect(() => new Set(store.media.keys()));
  let removed = 0;
  for (const file of files) {
    if (now - file.mtimeMs < graceMs) continue;
    if (!file.temporary && known.has(file.id)) continue;
    try { await storage.deleteListed(file.name); removed += 1; } catch { /* retried next run */ }
  }
  return removed;
}

/** Public view of the policy for the console and API. */
export function policyView(store: Store, orgId: string) {
  const policy = orgPolicy(store, orgId);
  return {
    policy: pickDays(policy),
    defaults: pickDays(RETENTION_DEFAULTS),
    bounds: RETENTION_BOUNDS,
    customized: !!store.privacy.policies[orgId],
    updated_at: policy.updated_at ? new Date(policy.updated_at).toISOString() : null,
    fixed: {
      live_views_stored: false,
      recordings: "flag stills; flag clips from the moment of the flag onward (nothing before it is recorded); video of the room scan, desk sweep, ear check, phone placement and ID check. All are evidence of the session and follow its retention class",
      biometric_templates: "face embedding for the identity check, with the head-pose and phone placement references: kept by the control plane encrypted with a dedicated key so a restarted AI worker can recover them, never shown in the console; deleted when the candidate's session ends or the exam closes, and on erasure. Voice templates are not collected",
      retention_starts: "when the exam closes",
    },
  };
}

export function assertPolicyChange(store: Store, orgId: string, next: RetentionPolicy) {
  // Shortening the access log below an exam override already in force would break the rule
  // "never shorter than the longest evidence retention".
  let longest = Math.max(next.flagged_evidence_days, next.exam_override_max_days);
  for (const exam of store.exams.values()) {
    if (exam.orgId !== orgId) continue;
    const body = store.policies.get(exam.policyId ?? "")?.body as { retention_days?: unknown } | undefined;
    if (typeof body?.retention_days === "number") longest = Math.max(longest, Math.min(next.exam_override_max_days, body.retention_days));
  }
  if (next.audit_log_days < longest) throw new ApiError("VALIDATION", `audit_log_days must be at least ${longest}`, 400);
}
