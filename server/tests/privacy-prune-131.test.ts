// #131: privacy.purged (one checkpoint row, rewritten whenever privacy state changes) is pruned past
// the retention horizon, and a pruned session is never selected for deletion again.
import assert from "node:assert/strict";
import test from "node:test";
import { evidencePurgedAt, prunePurged, retentionPlan, runRetention, RETENTION_DEFAULTS } from "../src/retention.js";
import { Store } from "../src/store.js";

const DAY = 86_400_000;

function closedExam(count: number, closedAt: number) {
  const store = new Store("prune-pepper");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "PRUNE", "Prune", { camera: true });
  store.importRoster(ctx, exam.id, Array.from({ length: count }, (_, i) => ({ student_external_id: "s" + i, display_name: "C" + i })));
  store.openExam(ctx, exam.id);
  for (const e of [...store.enrollments.values()]) store.redeemEnrollment(store.issueToken(ctx, e.id).token, "fp");
  for (const s of store.sessions.values()) { s.desired = "ENDED"; s.observed = "ENDED"; }
  store.closeExam(ctx, exam.id);
  store.exams.get(exam.id)!.closedAt = closedAt;
  return { store, exam, sessions: [...store.sessions.values()] };
}

test("#131 purge records past the horizon are pruned; the sessions are not purged again", async () => {
  const now = Date.now();
  const horizon = RETENTION_DEFAULTS.audit_log_days * DAY;
  const { store, exam, sessions } = closedExam(3, now - horizon - 400 * DAY);
  let clock = now - horizon - 10 * DAY; // the first run purges everything (long past 90 days)
  const first = await runRetention(store, { now: () => clock });
  assert.equal(first.sessions, 3);
  assert.equal(Object.keys(store.privacy.purged).length, 3);
  assert.equal(first.purged_pruned, 0, "records inside the horizon stay");
  for (const s of sessions) assert.equal(s.evidencePurgedAt, clock);

  clock = now; // years later: the records are older than the access-log period
  const audit = store.audit.length;
  const later = await runRetention(store, { now: () => clock });
  assert.equal(later.purged_pruned, 3);
  assert.deepEqual(store.privacy.purged, {});
  assert.equal(later.sessions, 0, "a pruned session is not selected again");
  assert.equal(retentionPlan(store, clock, { examId: exam.id }).due.length, 0);
  assert.equal(store.audit.slice(audit).filter((row) => row.action === "retention.purge").length, 0);
  for (const s of sessions) assert.equal(evidencePurgedAt(store, s.id), now - horizon - 10 * DAY, "the purge time is still known");
});

test("#131 prunePurged keeps recent records and drops records of sessions that no longer exist", () => {
  const now = Date.now();
  const { store, sessions } = closedExam(2, now - 100 * DAY);
  store.privacy.purged[sessions[0].id] = { at: now - DAY, batchId: "b1" };
  store.privacy.purged[sessions[1].id] = { at: now - 8 * 365 * DAY, batchId: "b0" };
  store.privacy.purged["gone-session"] = { at: now - DAY, batchId: "b2" };
  assert.equal(prunePurged(store, now), 2);
  assert.deepEqual(Object.keys(store.privacy.purged), [sessions[0].id]);
  assert.equal(sessions[1].evidencePurgedAt, now - 8 * 365 * DAY, "a record from before #131 leaves its time on the session");
  assert.equal(retentionPlan(store, now).due.some((row) => row.session_id === sessions[1].id), false);
});
