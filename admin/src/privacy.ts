/** Retention settings and data-rights helpers for the Privacy page (#104). Mirrors server/src/retention.ts. */

export type RetentionPolicy = {
  flagged_evidence_days: number;
  cleared_evidence_days: number;
  audit_log_days: number;
  exam_override_min_days: number;
  exam_override_max_days: number;
};
export type RetentionKey = keyof RetentionPolicy;
export type Bounds = Record<RetentionKey, readonly [number, number]>;

export type RetentionRun = {
  id: string; started_at: number; finished_at?: number; batches: number; sessions: number; media_assets: number;
  ai_findings: number; triage_items: number; audit_rows: number; files_deleted: number; file_errors: number;
  orphans_deleted: number; blocked: { legal_hold: number; open_appeal: number }; more_due: boolean; error?: string;
};

export type RetentionView = {
  policy: RetentionPolicy; defaults: RetentionPolicy; bounds: Bounds; customized: boolean; updated_at: string | null;
  fixed: { live_views_stored: boolean; biometric_templates: string; retention_starts: string };
  last_run: RetentionRun | null; recent_runs: RetentionRun[]; job_enabled: boolean;
};

export const RETENTION_FIELDS: { key: RetentionKey; label: string; help: string }[] = [
  { key: "flagged_evidence_days", label: "Flagged evidence", help: "Stills, clips, automatic flags and queue items of a candidate who was flagged, counted from the exam's close." },
  { key: "cleared_evidence_days", label: "Cleared candidates' evidence", help: "Check evidence of candidates who were never flagged. At most the flagged period." },
  { key: "audit_log_days", label: "Access log", help: "Who viewed, exported or deleted what. Never shorter than the longest evidence period." },
  { key: "exam_override_min_days", label: "Shortest per-exam period", help: "If an exam sets its own retention period, it is raised to at least this." },
  { key: "exam_override_max_days", label: "Longest per-exam period", help: "If an exam sets its own retention period, it is lowered to at most this." },
];

/** Problems with a draft policy, keyed by field (empty when the server would accept it). */
export function retentionProblems(draft: RetentionPolicy, bounds: Bounds): Partial<Record<RetentionKey, string>> {
  const problems: Partial<Record<RetentionKey, string>> = {};
  for (const { key } of RETENTION_FIELDS) {
    const value = draft[key];
    const [min, max] = bounds[key];
    if (!Number.isInteger(value) || value < min || value > max) problems[key] = `Enter whole days from ${min} to ${max}.`;
  }
  if (!problems.cleared_evidence_days && draft.cleared_evidence_days > draft.flagged_evidence_days) {
    problems.cleared_evidence_days = "Can't be longer than the flagged evidence period.";
  }
  if (!problems.exam_override_min_days && draft.exam_override_min_days > draft.exam_override_max_days) {
    problems.exam_override_min_days = "Can't be longer than the longest per-exam period.";
  }
  const longest = Math.max(draft.flagged_evidence_days, draft.exam_override_max_days);
  if (!problems.audit_log_days && draft.audit_log_days < longest) problems.audit_log_days = `Must be at least ${longest} days, the longest evidence period.`;
  return problems;
}

/** "365 days (1 year)" style label. */
export function daysLabel(days: number): string {
  const years = days / 365;
  if (days >= 365 && Number.isInteger(years)) return `${days} days (${years} ${years === 1 ? "year" : "years"})`;
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/** Where institutions read about roles, what each device collects and the breach runbook (docs/privacy.md). */
export const PRIVACY_GUIDE_URL = "https://github.com/Mpratyush54/Phone-Proctor/blob/master/docs/privacy.md";

/** The single "last run" line: when it ran and what it did, or that it hasn't run. */
export function lastRunLine(run: RetentionRun | null, when: (at: number) => string): string {
  return run ? `Last run ${when(run.started_at)}: ${runSummary(run)}.` : runSummary(run);
}

/** One line describing a retention run. */
export function runSummary(run: RetentionRun | null): string {
  if (!run) return "The retention job has not run yet.";
  const parts = [`${run.sessions} ${run.sessions === 1 ? "session" : "sessions"} cleared`, `${run.files_deleted} evidence ${run.files_deleted === 1 ? "file" : "files"} deleted`];
  if (run.audit_rows) parts.push(`${run.audit_rows} access-log ${run.audit_rows === 1 ? "entry" : "entries"} past retention removed`);
  const held = run.blocked.legal_hold + run.blocked.open_appeal;
  if (held) parts.push(`${held} kept for a legal hold or appeal`);
  if (run.error) parts.push("finished with an error and will retry");
  else if (run.more_due) parts.push("more to delete in the next run");
  return parts.join(" · ");
}

export type ErasureReason = "retention_expired" | "verified_request";

/** Body for the erasure preview; a verified request needs the institution's request reference. */
export function erasureRequest(reason: ErasureReason, requestRef: string): { reason: ErasureReason; request_ref?: string } | string {
  const ref = requestRef.trim();
  if (reason === "verified_request" && !ref) return "Enter the reference of the verified request.";
  if (ref.length > 200) return "The reference can be at most 200 characters.";
  return reason === "verified_request" ? { reason, request_ref: ref } : { reason, ...(ref ? { request_ref: ref } : {}) };
}

/** Whether an erasure confirmation token is still usable (10 minutes from the preview). */
export const erasureExpired = (expiresAt: string, now = Date.now()) => Date.parse(expiresAt) <= now;
