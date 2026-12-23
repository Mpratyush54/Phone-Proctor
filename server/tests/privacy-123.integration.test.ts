import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { runMigrations } from "../src/db/migrate.js";
import { closePool } from "../src/db/pool.js";
import { insertAnswerMark, insertResultRelease, insertResultWithdrawal, upsertEnrollment, upsertEvent, upsertExam, upsertOrganization, upsertPrecheckStep,
  upsertSession } from "../src/db/persist.js";
import { deleteSessionEvidenceRows, eraseCandidateRows, listMarkRows, listWithdrawalRows } from "../src/db/privacy.js";

/**
 * PostgreSQL side of #123 (judge test J4, inverted): erasure deletes the candidate's marking
 * history, releases and withdrawals; retention deletes the event and pre-exam check rows of
 * expired sessions. The append-only triggers still refuse the same deletes outside privileged().
 */
test("J4: erasure deletes answer_mark, result_release and result_withdrawal rows; retention deletes events and check rows", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  await runMigrations(url);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  t.after(async () => {
    await c.end();
    await closePool();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
  });
  const orgId = randomUUID(), examId = randomUUID(), enrollmentId = randomUUID(), other = randomUUID(), marker = randomUUID();
  const now = Date.now();
  for (const id of [enrollmentId, other]) {
    await insertAnswerMark({ orgId, examId, enrollmentId: id, questionIndex: 0, version: 1, points: 1, comment: "Asha copied from her neighbour Ravi", markerId: marker, markedAt: now });
    await insertAnswerMark({ orgId, examId, enrollmentId: id, questionIndex: 0, version: 2, points: 2, comment: "regraded", markerId: marker, markedAt: now + 1 });
    await insertResultRelease({ orgId, examId, enrollmentId: id, points: 1, total: 2, by: marker, at: now });
    await insertResultWithdrawal({ orgId, examId, enrollmentId: id, releasedAt: now, points: 1, total: 2, reason: "Misconduct suspected (Asha)", by: marker, at: now + 2 });
  }
  // The export reads the full history.
  assert.deepEqual((await listMarkRows(orgId, enrollmentId))!.map((row) => Number(row.version)), [1, 2]);
  assert.equal((await listWithdrawalRows(orgId, enrollmentId))!.length, 1);

  // Outside privileged() the append-only trigger still refuses a delete.
  await assert.rejects(c.query("DELETE FROM answer_mark WHERE enrollment_id = $1", [enrollmentId]), /append-only/);

  const counts = await eraseCandidateRows(orgId, enrollmentId, [], { displayName: "Erased candidate", externalId: "erased-" + enrollmentId });
  assert.equal(counts!.answer_marks, 2);
  assert.equal(counts!.result_releases, 1);
  assert.equal(counts!.result_withdrawals, 1);
  const n = async (table: string, id: string) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE enrollment_id = $1`, [id])).rows[0].n;
  for (const table of ["answer_mark", "result_release", "result_withdrawal"]) {
    assert.equal(await n(table, enrollmentId), 0, `${table}: erased`);
    assert.equal(await n(table, other), table === "answer_mark" ? 2 : 1, `${table}: another candidate's rows stay`);
  }

  // Retention: events and pre-exam check rows of the expired session go with its evidence.
  const sessionId = randomUUID(), keep = randomUUID();
  await upsertOrganization({ id: orgId, name: "Org 123", slug: "org-" + orgId.slice(0, 8) });
  await upsertExam({ id: examId, orgId, code: "P123-" + examId.slice(0, 8), title: "Exam", status: "CLOSED", version: 1 });
  for (const [id, enrollment] of [[sessionId, enrollmentId], [keep, other]] as const) {
    await upsertEnrollment({ id: enrollment, orgId, examId, studentExternalId: "s-" + enrollment, displayName: "Candidate" });
    await upsertSession({ id, orgId, examId, enrollmentId: enrollment, desired: "ENDED", observed: "ENDED", controlGen: 0, connGen: 0, connectivity: "offline", attention: "unknown" });
  }
  for (const [id, seq] of [[sessionId, 1], [sessionId, 2], [keep, 1]] as const) {
    await upsertEvent({ sessionId: id, seq, batchId: randomUUID(), hash: "a".repeat(64), payload: { event_type: "INTEGRITY_HINT", hints: { monitor_count: 2 } }, orgId });
  }
  for (const id of [sessionId, keep]) {
    await upsertPrecheckStep({ orgId, examId, sessionId: id, step: "id_face", attempt: 1, state: "submitted", reasons: [], notes: "passport", updatedAt: now });
  }
  const purged = await deleteSessionEvidenceRows(orgId, [sessionId]);
  assert.equal(purged!.events, 2);
  assert.equal(purged!.prechecks, 1);
  const bySession = async (table: string, id: string) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE session_id = $1`, [id])).rows[0].n;
  assert.equal(await bySession("event", sessionId), 0);
  assert.equal(await bySession("precheck_step", sessionId), 0);
  assert.equal(await bySession("event", keep), 1);
  assert.equal(await bySession("precheck_step", keep), 1);
});
