/**
 * Checkpointed privacy state (#104): plain JSON so it survives the encrypted checkpoint as is.
 * Kept in its own module so store.ts only gains one field.
 */

/** An organisation's retention choices (days). See retention.ts for defaults and bounds. */
export type RetentionPolicy = {
  flagged_evidence_days: number;
  cleared_evidence_days: number;
  audit_log_days: number;
  exam_override_min_days: number;
  exam_override_max_days: number;
  updated_at?: number;
  updated_by?: string;
};

/** Summary of one retention run (no personal data: counts and opaque ids only). */
export type RetentionRun = {
  id: string;
  started_at: number;
  finished_at?: number;
  batches: number;
  sessions: number;
  media_assets: number;
  ai_findings: number;
  triage_items: number;
  audit_rows: number;
  files_deleted: number;
  file_errors: number;
  orphans_deleted: number;
  /** AI worker baselines of ended sessions or closed exams deleted by this run. */
  worker_baselines?: number;
  /** Purge records older than the retention horizon forgotten by this run (#131). */
  purged_pruned?: number;
  /** Sessions that were due but kept: legal hold or an open appeal. */
  blocked: { legal_hold: number; open_appeal: number };
  more_due: boolean;
  error?: string;
};

/** A pending erasure confirmation (token stored as a hash). */
export type ErasureToken = {
  enrollmentId: string;
  orgId: string;
  actorId: string;
  expires: number;
  reason: "retention_expired" | "verified_request";
  requestRefSha256?: string;
};

export type PrivacyState = {
  policies: Record<string, RetentionPolicy>;
  runs: RetentionRun[];
  /** Last time the scheduled retention job ran (start time). */
  lastRunAt?: number;
  /** Sessions whose evidence the retention job already deleted, with when and in which batch. */
  purged: Record<string, { at: number; batchId: string }>;
  erasures: Record<string, ErasureToken>;
};

export const emptyPrivacyState = (): PrivacyState => ({ policies: {}, runs: [], purged: {}, erasures: {} });
