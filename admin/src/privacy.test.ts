import assert from "node:assert/strict";
import test from "node:test";
import { daysLabel, erasureExpired, erasureRequest, retentionProblems, runSummary, type Bounds, type RetentionPolicy } from "./privacy";

const bounds: Bounds = {
  flagged_evidence_days: [30, 1095], cleared_evidence_days: [7, 365], audit_log_days: [365, 3650],
  exam_override_min_days: [7, 365], exam_override_max_days: [30, 1095],
};
const defaults: RetentionPolicy = { flagged_evidence_days: 365, cleared_evidence_days: 90, audit_log_days: 2555, exam_override_min_days: 30, exam_override_max_days: 730 };

test("retention problems mirror the server's rules", () => {
  assert.deepEqual(retentionProblems(defaults, bounds), {});
  assert.match(retentionProblems({ ...defaults, flagged_evidence_days: 10 }, bounds).flagged_evidence_days!, /30 to 1095/);
  assert.match(retentionProblems({ ...defaults, cleared_evidence_days: 300, flagged_evidence_days: 200 }, bounds).cleared_evidence_days!, /flagged/);
  assert.match(retentionProblems({ ...defaults, audit_log_days: 400 }, bounds).audit_log_days!, /at least 730/);
  assert.match(retentionProblems({ ...defaults, exam_override_min_days: 300, exam_override_max_days: 200 }, bounds).exam_override_min_days!, /longest/);
  assert.ok(retentionProblems({ ...defaults, flagged_evidence_days: NaN }, bounds).flagged_evidence_days);
  assert.ok(retentionProblems({ ...defaults, cleared_evidence_days: 12.5 }, bounds).cleared_evidence_days);
});

test("labels and run summaries", () => {
  assert.equal(daysLabel(365), "365 days (1 year)");
  assert.equal(daysLabel(2555), "2555 days (7 years)");
  assert.equal(daysLabel(90), "90 days");
  assert.equal(runSummary(null), "The retention job has not run yet.");
  const run = { id: "r", started_at: 1, batches: 1, sessions: 1, media_assets: 2, ai_findings: 0, triage_items: 0, audit_rows: 0,
    files_deleted: 2, file_errors: 0, orphans_deleted: 0, blocked: { legal_hold: 1, open_appeal: 1 }, more_due: true };
  assert.equal(runSummary(run), "1 session cleared · 2 evidence files deleted · 2 kept for a legal hold or appeal · more to delete in the next run");
  assert.match(runSummary({ ...run, error: "x" }), /error and will retry/);
});

test("erasure requests need a reference for a verified request; confirmations expire", () => {
  assert.equal(typeof erasureRequest("verified_request", "  "), "string");
  assert.deepEqual(erasureRequest("verified_request", " DPR-7 "), { reason: "verified_request", request_ref: "DPR-7" });
  assert.deepEqual(erasureRequest("retention_expired", ""), { reason: "retention_expired" });
  assert.equal(typeof erasureRequest("verified_request", "x".repeat(201)), "string");
  assert.equal(erasureExpired(new Date(1000).toISOString(), 1000), true);
  assert.equal(erasureExpired(new Date(2000).toISOString(), 1000), false);
});
