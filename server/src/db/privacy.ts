import type { PoolClient } from "pg";
import { withOrg } from "./persist.js";

/**
 * PostgreSQL side of retention, consent and data rights (#104). Every function runs inside the
 * caller's write transaction when there is one (the durable checkpoint), so row deletions commit
 * or roll back together with the in-memory state and the audit entry describing them.
 * All return undefined when no database is configured.
 */

/**
 * The append-only triggers (audit_action, answer_revision, answer_mark, result_release,
 * result_withdrawal, ai_finding, consent_record) refuse UPDATE and DELETE unless
 * `app.retention_job` is '1' in the current transaction. Only these functions set it, and they
 * clear it again before returning.
 *
 * Erasure and append-only history (#112, #123). The append-only rule protects the history from
 * edits by the application; it does not override a candidate's right to erasure. Erasure deletes
 * the candidate's rows from these tables under privileged(), the same path the retention job uses,
 * and the hash-chained access log keeps one `candidate.erased` entry with the counts, so the
 * deletion itself is tamper-evident. The answer_revision rows of one attempt form their own chain
 * and are deleted as a whole; no other candidate's chain refers to them.
 */
async function privileged<T>(c: PoolClient, work: () => Promise<T>): Promise<T> {
  await c.query("SELECT set_config('app.retention_job', '1', true)");
  try { return await work(); }
  finally { await c.query("SELECT set_config('app.retention_job', '', true)"); }
}

export async function upsertRetentionPolicy(orgId: string, body: unknown, actorId?: string): Promise<void> {
  await withOrg(orgId, async (c) => {
    await c.query(`INSERT INTO retention_policy (org_id, body, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
      ON CONFLICT (org_id) DO UPDATE SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [orgId, JSON.stringify(body), actorId ?? null]);
  });
}

export async function insertConsentRecord(row: { id: string; orgId: string; enrollmentId: string; sessionId: string; body: unknown; at: number }): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(`INSERT INTO consent_record (id, org_id, enrollment_id, session_id, body, created_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, to_timestamp($6::double precision / 1000)) ON CONFLICT (id) DO NOTHING`,
    [row.id, row.orgId, row.enrollmentId, row.sessionId, JSON.stringify(row.body), row.at]);
  });
}

/**
 * Retention: the durable evidence rows of expired sessions: AI findings, triage queue items, the
 * event log (laptop events and integrity hints, #123) and the pre-exam check attempts with their notes.
 */
export async function deleteSessionEvidenceRows(orgId: string, sessionIds: string[]) {
  if (!sessionIds.length) return { aiFindings: 0, triageItems: 0, events: 0, prechecks: 0 };
  return withOrg(orgId, (c) => privileged(c, async () => {
    const count = async (sql: string) => (await c.query(sql, [orgId, sessionIds])).rowCount ?? 0;
    const aiFindings = await count("DELETE FROM ai_finding WHERE org_id = $1 AND session_id = ANY($2::uuid[])");
    const triageItems = await count("DELETE FROM triage_item WHERE org_id = $1 AND session_id = ANY($2::uuid[])");
    const events = await count("DELETE FROM event WHERE org_id = $1 AND session_id = ANY($2::uuid[])");
    const prechecks = await count("DELETE FROM precheck_step WHERE org_id = $1 AND session_id = ANY($2::uuid[])")
      + await count("DELETE FROM precheck_result WHERE session_id = ANY($2::uuid[]) AND session_id IN (SELECT id FROM session WHERE org_id = $1)");
    return { aiFindings, triageItems, events, prechecks };
  }));
}

/**
 * Retention of the access log: delete the organisation's oldest chained entries created before
 * `days` ago (a contiguous prefix of the chain, at most `limit` rows) and unchained legacy rows
 * of the same age. Returns the boundary the next audit entry must anchor (see verifyAuditChain).
 *
 * Entries that refer to a session under legal hold (or to its enrollment) are evidence too: the
 * chained prefix stops just before the oldest of them, so the chain stays contiguous and verifiable,
 * and legacy rows referring to them are kept.
 */
export async function pruneAuditRows(orgId: string, days: number, limit = 50_000,
  held: { sessionIds: string[]; enrollmentIds: string[] } = { sessionIds: [], enrollmentIds: [] }) {
  return withOrg(orgId, (c) => privileged(c, async () => {
    const window = await c.query(`SELECT min(chain_seq) AS first, max(chain_seq) AS last FROM audit_action
      WHERE org_id = $1 AND chain_seq IS NOT NULL AND created_at < now() - make_interval(days => $2)`, [orgId, days]);
    const first = window.rows[0]?.first, last = window.rows[0]?.last;
    // $3: held session ids, $4: their enrollment ids (as text, matching the JSON payload values).
    const refersToHeld = `(payload->>'session_id' = ANY($3::text[]) OR payload->>'sessionId' = ANY($3::text[])
      OR payload->'session_ids' ?| $3::text[] OR payload->>'enrollment_id' = ANY($4::text[]))`;
    const heldParams = [held.sessionIds, held.enrollmentIds];
    const anyHeld = held.sessionIds.length > 0 || held.enrollmentIds.length > 0;
    let through: number | undefined, anchor: string | undefined, chained = 0;
    if (first !== null && first !== undefined) {
      through = Math.min(Number(last), Number(first) + limit - 1);
      if (anyHeld) {
        const oldestHeld = (await c.query(`SELECT min(chain_seq) AS seq FROM audit_action
          WHERE org_id = $1 AND chain_seq IS NOT NULL AND chain_seq <= $2 AND ${refersToHeld}`, [orgId, through, ...heldParams])).rows[0]?.seq;
        if (oldestHeld !== null && oldestHeld !== undefined) through = Number(oldestHeld) - 1;
      }
    }
    if (through !== undefined && through >= Number(first)) {
      const boundary = await c.query("SELECT entry_hash FROM audit_action WHERE org_id = $1 AND chain_seq = $2", [orgId, through]);
      anchor = boundary.rows[0]?.entry_hash;
      chained = (await c.query("DELETE FROM audit_action WHERE org_id = $1 AND chain_seq IS NOT NULL AND chain_seq <= $2", [orgId, through])).rowCount ?? 0;
    } else through = undefined; // nothing chained to prune (or the oldest due entry is held)
    const legacy = (await c.query(`DELETE FROM audit_action WHERE org_id = $1 AND chain_seq IS NULL
      AND created_at < now() - make_interval(days => $2) AND NOT COALESCE(${anyHeld ? refersToHeld : "false"}, false)`,
    anyHeld ? [orgId, days, ...heldParams] : [orgId, days])).rowCount ?? 0;
    return { chained, legacy, through, anchor };
  }));
}

/** Data rights: every durable row of one candidate that holds personal data. The enrollment row is anonymised. */
export async function eraseCandidateRows(orgId: string, enrollmentId: string, sessionIds: string[], tombstone: { displayName: string; externalId: string }) {
  return withOrg(orgId, (c) => privileged(c, async () => {
    const count = async (sql: string, params: unknown[]) => (await c.query(sql, params)).rowCount ?? 0;
    const sessions = sessionIds;
    const result = {
      events: await count("DELETE FROM event WHERE org_id = $1 AND session_id = ANY($2::uuid[])", [orgId, sessions]),
      ai_findings: await count("DELETE FROM ai_finding WHERE org_id = $1 AND session_id = ANY($2::uuid[])", [orgId, sessions]),
      triage_items: await count("DELETE FROM triage_item WHERE org_id = $1 AND session_id = ANY($2::uuid[])", [orgId, sessions]),
      answer_revisions: await count("DELETE FROM answer_revision WHERE org_id = $1 AND enrollment_id = $2", [orgId, enrollmentId]),
      consent_records: await count("DELETE FROM consent_record WHERE enrollment_id = $1", [enrollmentId]),
      // Pre-exam checks (017): every attempt, with device notes, staff notes and redo reasons.
      prechecks: await count("DELETE FROM precheck_step WHERE org_id = $1 AND session_id = ANY($2::uuid[])", [orgId, sessions]),
      // Legacy table (004) without org_id: scoped through the organisation's own sessions.
      precheck_results: await count(`DELETE FROM precheck_result WHERE session_id = ANY($2::uuid[])
        AND session_id IN (SELECT id FROM session WHERE org_id = $1)`, [orgId, sessions]),
      // Grading (016, 020): marking history with markers' comments, releases, withdrawals with reasons (#123).
      answer_marks: await count("DELETE FROM answer_mark WHERE org_id = $1 AND enrollment_id = $2", [orgId, enrollmentId]),
      result_releases: await count("DELETE FROM result_release WHERE org_id = $1 AND enrollment_id = $2", [orgId, enrollmentId]),
      result_withdrawals: await count("DELETE FROM result_withdrawal WHERE org_id = $1 AND enrollment_id = $2", [orgId, enrollmentId]),
      commands: 0,
    };
    await c.query("DELETE FROM command_delivery WHERE command_id IN (SELECT id FROM command WHERE org_id = $1 AND session_id = ANY($2::uuid[]))", [orgId, sessions]);
    result.commands = await count("DELETE FROM command WHERE org_id = $1 AND session_id = ANY($2::uuid[])", [orgId, sessions]);
    await c.query("UPDATE enrollment SET display_name = $3, student_external_id = $4 WHERE org_id = $1 AND id = $2",
      [orgId, enrollmentId, tombstone.displayName, tombstone.externalId]);
    return result;
  }));
}

/** Durable AI finding reports of some sessions (export). */
export async function listAiFindings(orgId: string, sessionIds: string[]) {
  return withOrg(orgId, async (c) => (await c.query(`SELECT id, session_id, finding_key, episode_id, finding_type, phase, confidence,
      started_at, ended_at, evidence, detector, detector_version, received_at, details
    FROM ai_finding WHERE org_id = $1 AND session_id = ANY($2::uuid[]) ORDER BY received_at, id`, [orgId, sessionIds])).rows);
}

/** Durable pre-exam check attempts of some sessions (export). */
export async function listPrecheckRows(orgId: string, sessionIds: string[]) {
  return withOrg(orgId, async (c) => (await c.query(`SELECT session_id, step, attempt, state, started_at, ended_at, still_asset_id, reasons,
      decided_via, decided_at, detector_version, message, notes, staff_note
    FROM precheck_step WHERE org_id = $1 AND session_id = ANY($2::uuid[]) ORDER BY session_id, step, attempt`, [orgId, sessionIds])).rows);
}

/** The full marking history of one enrollment, every version (export). */
export async function listMarkRows(orgId: string, enrollmentId: string) {
  return withOrg(orgId, async (c) => (await c.query(`SELECT question_index, version, points, comment, marker_id, marked_at FROM answer_mark
    WHERE org_id = $1 AND enrollment_id = $2 ORDER BY question_index, version`, [orgId, enrollmentId])).rows);
}

/** Every release of one enrollment's result (export). */
export async function listReleaseRows(orgId: string, enrollmentId: string) {
  return withOrg(orgId, async (c) => (await c.query(`SELECT points, total, released_by, released_at FROM result_release
    WHERE org_id = $1 AND enrollment_id = $2 ORDER BY released_at, id`, [orgId, enrollmentId])).rows);
}

/** Every withdrawn (reopened) release of one enrollment, with its reason (export). */
export async function listWithdrawalRows(orgId: string, enrollmentId: string) {
  return withOrg(orgId, async (c) => (await c.query(`SELECT released_at, points, total, reason, withdrawn_by, withdrawn_at FROM result_withdrawal
    WHERE org_id = $1 AND enrollment_id = $2 ORDER BY withdrawn_at, id`, [orgId, enrollmentId])).rows);
}

/** Durable warnings (WARN commands) sent to some sessions, with their message (export, #129). */
export async function listWarnRows(orgId: string, sessionIds: string[]) {
  return withOrg(orgId, async (c) => (await c.query(`SELECT id, session_id, body, status FROM command
    WHERE org_id = $1 AND session_id = ANY($2::uuid[]) AND command_type = 'WARN' ORDER BY session_id, id`, [orgId, sessionIds])).rows);
}

/** Durable consent records of one enrollment (export). */
export async function listConsentRows(orgId: string, enrollmentId: string) {
  return withOrg(orgId, async (c) => (await c.query(`SELECT id, session_id, body, created_at FROM consent_record
    WHERE enrollment_id = $1 ORDER BY created_at, id`, [enrollmentId])).rows);
}

export type AuditFilter = { action?: string; actionPrefix?: string; examId?: string; sessionIds?: string[]; enrollmentIds?: string[]; before?: number; limit: number };

/** Access log, newest first, keyset-paged by id. */
export async function listAuditRows(orgId: string, filter: AuditFilter) {
  return withOrg(orgId, async (c) => {
    const where = ["org_id = $1"];
    const params: unknown[] = [orgId];
    const add = (sql: string, value: unknown) => { params.push(value); where.push(sql.replaceAll("?", "$" + params.length)); };
    if (filter.action) add("action = ?", filter.action);
    if (filter.actionPrefix) add("starts_with(action, ?)", filter.actionPrefix);
    if (filter.before) add("id < ?", filter.before);
    if (filter.examId) {
      params.push(filter.examId, filter.sessionIds ?? [], filter.enrollmentIds ?? []);
      const [exam, sessions, enrollments] = [params.length - 2, params.length - 1, params.length].map((n) => "$" + n);
      where.push(`(payload->>'examId' = ${exam} OR payload->>'exam_id' = ${exam}
        OR payload->>'sessionId' = ANY(${sessions}::text[]) OR payload->>'session_id' = ANY(${sessions}::text[])
        OR payload->>'enrollment_id' = ANY(${enrollments}::text[]))`);
    }
    params.push(filter.limit + 1);
    const { rows } = await c.query(`SELECT id, actor_id, action, payload, created_at, chain_seq, entry_hash FROM audit_action
      WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT $${params.length}`, params);
    return rows;
  });
}
