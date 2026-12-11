import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { runMigrations } from "../src/db/migrate.js";
import { closePool } from "../src/db/pool.js";
import { flushPersist, upsertEnrollment, upsertExam, upsertOrganization, upsertSession } from "../src/db/persist.js";
import { deleteSessionEvidenceRows, eraseCandidateRows } from "../src/db/privacy.js";
import { buildCandidateExport } from "../src/privacy.js";
import { Store } from "../src/store.js";
import { recordEpisode } from "../src/triage.js";
import { readZip } from "../src/zip.js";

/**
 * #142 F3: with PostgreSQL the export's ai_findings come from ai_finding, which had no details
 * (first_at, away_s, how, reason, ...). Each report's details are stored on its row (migration 024)
 * when the report is accepted, and erasure and retention delete them with the row.
 */
test("F3: ai_finding keeps each report's details; the export shows them; erasure and retention delete them", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const previous = process.env.DATABASE_URL;
  await runMigrations(url);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  t.after(async () => {
    await c.end();
    await closePool();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
  });
  // The control plane's state, built without a database; then its rows, as the checkpoint would write them.
  delete process.env.DATABASE_URL;
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "D142-" + Date.now(), "Details", { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "d1", display_name: "Details One" }, { student_external_id: "d2", display_name: "Details Two" }]);
  store.openExam(ctx, exam.id);
  const sessions = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online"; session.desired = session.observed = "IN_EXAM";
    return { enrollment, session };
  });
  process.env.DATABASE_URL = url;
  await upsertOrganization({ id: orgId, name: "Org 142", slug: "org-" + orgId.slice(0, 8) });
  await upsertExam({ id: exam.id, orgId, code: exam.code, title: exam.title, status: "OPEN", version: 1 });
  for (const { enrollment, session } of sessions) {
    await upsertEnrollment({ id: enrollment.id, orgId, examId: exam.id, studentExternalId: enrollment.studentExternalId, displayName: enrollment.displayName });
    await upsertSession({ id: session.id, orgId, examId: exam.id, enrollmentId: enrollment.id, desired: "IN_EXAM", observed: "IN_EXAM", controlGen: 0, connGen: 0,
      connectivity: "online", attention: "unknown" });
  }
  const t0 = Date.now() - 60_000;
  for (const [index, { session }] of sessions.entries()) {
    recordEpisode(store, session, { findingKey: `k-${index}-start`, episodeId: `ep-${index}`, type: "EXAM_WINDOW_LEFT" as never, phase: "start", confidence: 0.9,
      startedAt: t0, detector: "exam-page", detectorVersion: "1", details: { reason: "frequent", first_at: t0, away_s: 31, how: "hidden" }, source: "exam_page" }, t0 + 1_000);
    recordEpisode(store, session, { findingKey: `k-${index}-end`, episodeId: `ep-${index}`, type: "EXAM_WINDOW_LEFT" as never, phase: "end", confidence: 0.9,
      startedAt: t0, endedAt: t0 + 40_000, detector: "exam-page", detectorVersion: "1", details: { reason: "frequent", away_s: 40 }, source: "exam_page" }, t0 + 41_000);
  }
  await flushPersist();
  const stored = (await c.query("SELECT finding_key, details FROM ai_finding WHERE session_id = $1 ORDER BY finding_key", [sessions[0].session.id])).rows;
  assert.deepEqual(stored, [{ finding_key: "k-0-end", details: { reason: "frequent", away_s: 40 } },
    { finding_key: "k-0-start", details: { reason: "frequent", first_at: t0, away_s: 31, how: "hidden" } }]);

  // The export reads ai_finding (not the in-memory episodes) and carries each report's details.
  sessions[0].session.ai!.episodes = [];
  const { zip } = await buildCandidateExport(store, sessions[0].enrollment, false, undefined);
  const ai = JSON.parse(readZip(zip).get("flags.json")!.toString("utf8")).ai_findings;
  assert.deepEqual(ai.map((row: { finding_key: string; details: unknown }) => [row.finding_key, row.details]),
    [["k-0-start", { reason: "frequent", first_at: t0, away_s: 31, how: "hidden" }], ["k-0-end", { reason: "frequent", away_s: 40 }]]);

  // Erasure removes the rows with their details; retention does the same for an expired session.
  const erased = await eraseCandidateRows(orgId, sessions[0].enrollment.id, [sessions[0].session.id], { displayName: "Erased candidate", externalId: "erased-x" });
  assert.equal(erased!.ai_findings, 2);
  const purged = await deleteSessionEvidenceRows(orgId, [sessions[1].session.id]);
  assert.equal(purged!.aiFindings, 2);
  const left = (await c.query("SELECT count(*)::int AS n FROM ai_finding WHERE session_id = ANY($1::uuid[])", [sessions.map((s) => s.session.id)])).rows[0].n;
  assert.equal(left, 0);
});
