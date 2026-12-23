import type { PoolClient } from "pg";
import { createLogger } from "../log.js";
import { getPool } from "./pool.js";
import { withTransaction } from "./transaction.js";
import { assertJobLive, mutationContext, drainMutationWrites } from "./context.js";
import type { AnswerRevision } from "../integrity.js";

const log = createLogger("persist");

let lastStatus: "ok" | "down" | "memory" = process.env.DATABASE_URL ? "down" : "memory";
let persistChain: Promise<void> = Promise.resolve();
let persistFailure: unknown;

export type PostgresHealth = "ok" | "down" | "memory";

export function postgresStatus(): PostgresHealth {
  if (!process.env.DATABASE_URL) return "memory";
  return lastStatus === "memory" ? "down" : lastStatus;
}

export async function ping(): Promise<PostgresHealth> {
  if (!process.env.DATABASE_URL) {
    lastStatus = "memory";
    return lastStatus;
  }
  const pool = getPool();
  if (!pool) {
    lastStatus = "down";
    return lastStatus;
  }
  try {
    await pool.query("SELECT 1");
    lastStatus = "ok";
    return lastStatus;
  } catch {
    lastStatus = "down";
    return lastStatus;
  }
}

/** Fire-and-forget persist; no-op unless DATABASE_URL is set and a pool exists. */
export function enqueuePersist(work: () => Promise<void>): void {
  const context = mutationContext.getStore();
  if (context) {
    // Queued after its job settled, the write would never run (nothing drains the context any more)
    // or would run on a later job's transaction: refuse it loudly (#131).
    assertJobLive(context);
    context.pending.push(work);
    return;
  }
  if (!process.env.DATABASE_URL) return;
  if (!getPool()) return;
  persistChain = persistChain
    .then(work)
    .catch((err: unknown) => {
      persistFailure = err;
      lastStatus = "down";
      log.warn({ err }, "postgres persist failed");
    });
}

export async function flushPersist(): Promise<void> {
  if (mutationContext.getStore()) return drainMutationWrites();
  await persistChain;
  if (persistFailure) {
    const failure = persistFailure;
    persistFailure = undefined;
    throw failure;
  }
}

export async function withOrg<T>(orgId: string, fn: (client: PoolClient) => Promise<T>): Promise<T | undefined> {
  const context = mutationContext.getStore();
  if (context) {
    await context.client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    return fn(context.client as unknown as PoolClient);
  }
  const pool = getPool();
  if (!pool) return undefined;
  const client = await pool.connect();
  try {
    return await withTransaction(client, async (c) => {
      await c.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      return fn(c);
    });
  } finally {
    try {
      await client.query("RESET app.org_id");
    } catch {
      // connection may already be broken
    }
    client.release();
  }
}

export async function upsertOrganization(row: { id: string; name: string; slug: string }): Promise<void> {
  await withOrg(row.id, async (c) => {
    await c.query(
      `INSERT INTO organization (id, name, slug)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, slug = EXCLUDED.slug`,
      [row.id, row.name, row.slug],
    );
  });
}

export async function upsertExam(
  exam: { id: string; orgId: string; code: string; title: string; status: string; version: number },
  policy?: { id: string; examId: string; version: number; body: unknown; immutable: boolean },
): Promise<void> {
  await withOrg(exam.orgId, async (c) => {
    await c.query(
      `INSERT INTO exam (id, org_id, code, title, status, version)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         status = EXCLUDED.status,
         version = EXCLUDED.version`,
      [exam.id, exam.orgId, exam.code, exam.title, exam.status, exam.version],
    );
    if (policy) {
      await c.query(
        `INSERT INTO policy_version (id, org_id, exam_id, version, body, immutable)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (id) DO UPDATE SET
           body = EXCLUDED.body,
           version = EXCLUDED.version,
           immutable = EXCLUDED.immutable`,
        [policy.id, exam.orgId, policy.examId, policy.version, JSON.stringify(policy.body ?? {}), policy.immutable],
      );
    }
  });
}

export async function upsertEnrollment(row: {
  id: string;
  orgId: string;
  examId: string;
  studentExternalId: string;
  displayName: string;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO enrollment (id, org_id, exam_id, student_external_id, display_name)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`,
      [row.id, row.orgId, row.examId, row.studentExternalId, row.displayName],
    );
  });
}

export async function upsertSession(row: {
  id: string;
  orgId: string;
  examId: string;
  enrollmentId: string;
  desired: string;
  observed: string;
  controlGen: number;
  connGen: number;
  connectivity: string;
  attention: string;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO session (
         id, org_id, exam_id, enrollment_id,
         desired_lifecycle_state, observed_lifecycle_state,
         control_generation, connection_generation, connectivity, attention
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         desired_lifecycle_state = EXCLUDED.desired_lifecycle_state,
         observed_lifecycle_state = EXCLUDED.observed_lifecycle_state,
         control_generation = EXCLUDED.control_generation,
         connection_generation = EXCLUDED.connection_generation,
         connectivity = EXCLUDED.connectivity,
         attention = EXCLUDED.attention`,
      [
        row.id,
        row.orgId,
        row.examId,
        row.enrollmentId,
        row.desired,
        row.observed,
        row.controlGen,
        row.connGen,
        row.connectivity,
        row.attention,
      ],
    );
  });
}

export async function upsertEvent(row: {
  sessionId: string;
  seq: number;
  batchId: string;
  hash: string;
  payload: unknown;
  orgId: string;
  ackedThrough?: number;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    const inserted = await c.query(
      `INSERT INTO event (org_id, session_id, seq_no, batch_id, payload_hash, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [row.orgId, row.sessionId, row.seq, row.batchId, row.hash, JSON.stringify(row.payload ?? {})],
    );
    if (!inserted.rowCount) {
      // Nothing was written. Only an exact replay of the stored row may be acknowledged;
      // anything else under an existing (session, seq) or batch id would leave a hole.
      const existing = await c.query(
        `SELECT session_id, seq_no, batch_id, payload_hash FROM event
         WHERE (session_id = $1 AND seq_no = $2) OR batch_id = $3`,
        [row.sessionId, row.seq, row.batchId],
      );
      const exact = existing.rows.length > 0 && existing.rows.every((stored) => stored.session_id === row.sessionId &&
        Number(stored.seq_no) === row.seq && stored.batch_id === row.batchId && stored.payload_hash === row.hash);
      if (!exact) {
        throw Object.assign(new Error("event conflicts with a stored event (same sequence or batch id, different content)"),
          { code: "EVENT_CONFLICT", status: 409 });
      }
    }
    await c.query(
      `INSERT INTO ingest_cursor (session_id, acked_through)
       VALUES ($1, $2)
       ON CONFLICT (session_id) DO UPDATE SET acked_through = GREATEST(ingest_cursor.acked_through, EXCLUDED.acked_through)`,
      [row.sessionId, row.ackedThrough ?? 0],
    );
    // An exact replay was published when it was first stored.
    if (inserted.rowCount) await c.query(
      `INSERT INTO outbox (topic, payload) VALUES ('event.ingested', $1::jsonb)`,
      [JSON.stringify({ session_id: row.sessionId, seq: row.seq })],
    );
  });
}

/** Durable event history for one session, ordered by sequence (offset pagination). */
export async function listSessionEvents(orgId: string, sessionId: string, offset: number, limit: number) {
  const rows = await withOrg(orgId, async (c) => (await c.query(
    `SELECT session_id, seq_no, batch_id, payload_hash, payload, org_id FROM event
     WHERE session_id = $1 ORDER BY seq_no OFFSET $2 LIMIT $3`, [sessionId, offset, limit])).rows);
  return rows?.map((row) => ({ sessionId: row.session_id as string, seq: Number(row.seq_no), batchId: row.batch_id as string,
    hash: row.payload_hash as string, payload: row.payload as unknown, orgId: row.org_id as string }));
}

export async function upsertCommand(row: {
  id: string;
  sessionId: string;
  type: string;
  idempotencyKey: string;
  status: string;
  result?: unknown;
  orgId: string;
  body?: unknown;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO command (id, org_id, session_id, command_type, idempotency_key, body, status, result)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         result = EXCLUDED.result`,
      [
        row.id,
        row.orgId,
        row.sessionId,
        row.type,
        row.idempotencyKey,
        JSON.stringify(row.body ?? {}),
        row.status,
        row.result === undefined ? null : JSON.stringify(row.result),
      ],
    );
  });
}

/** Append one answer revision (hash-chained per attempt; the table is append-only). */
export async function insertAnswerRevision(row: AnswerRevision): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO answer_revision (org_id, exam_id, enrollment_id, attempt_id, question_index, version,
         recorded_at, value_sha256, prev_hash, entry_hash)
       VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000), $8, $9, $10)`,
      [row.orgId, row.examId, row.enrollmentId, row.attemptId, row.questionIndex, row.version,
        row.recordedAt, row.valueSha256, row.prevHash, row.entryHash],
    );
  });
}

/** Every revision of one attempt in version order. */
export async function listAnswerRevisions(orgId: string, attemptId: string): Promise<(AnswerRevision & { id: string })[] | undefined> {
  const rows = await withOrg(orgId, async (c) => (await c.query(
    `SELECT id, org_id, exam_id, enrollment_id, attempt_id, question_index, version,
       round(extract(epoch from recorded_at) * 1000)::bigint AS recorded_ms, value_sha256, prev_hash, entry_hash
     FROM answer_revision WHERE attempt_id = $1 ORDER BY version, id`, [attemptId])).rows);
  return rows?.map((r) => ({ id: String(r.id), orgId: r.org_id, examId: r.exam_id, enrollmentId: r.enrollment_id, attemptId: r.attempt_id,
    questionIndex: Number(r.question_index), version: Number(r.version), recordedAt: Number(r.recorded_ms),
    valueSha256: r.value_sha256, prevHash: r.prev_hash, entryHash: r.entry_hash }));
}

const toTimestamp = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

/** One AI worker finding report (append-only; a replayed report is ignored). */
export async function insertAiFinding(row: {
  id: string; orgId: string; examId: string; sessionId: string; findingKey: string; episodeId: string; type: string;
  phase: string; confidence: number; startedAt: number; endedAt?: number; evidence: unknown; detector: string;
  detectorVersion: string; receivedAt: number; details?: Record<string, unknown>;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO ai_finding (id, org_id, exam_id, session_id, finding_key, episode_id, finding_type, phase, confidence,
         started_at, ended_at, evidence, detector, detector_version, received_at, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
       ON CONFLICT (session_id, finding_key) DO NOTHING`,
      [row.id, row.orgId, row.examId, row.sessionId, row.findingKey, row.episodeId, row.type, row.phase, row.confidence,
        toTimestamp(row.startedAt), toTimestamp(row.endedAt), JSON.stringify(row.evidence ?? []), row.detector,
        row.detectorVersion, toTimestamp(row.receivedAt), row.details ? JSON.stringify(row.details) : null],
      );
    });
  }

/** Append one mark to the marking history (append-only; the newest version per question is current). */
export async function insertAnswerMark(row: {
  orgId: string; examId: string; enrollmentId: string; attemptId?: string; questionIndex: number; version: number;
  points: number; comment: string; markerId: string; markedAt: number;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO answer_mark (org_id, exam_id, enrollment_id, attempt_id, question_index, version, points, comment, marker_id, marked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10::double precision / 1000))`,
      [row.orgId, row.examId, row.enrollmentId, row.attemptId ?? null, row.questionIndex, row.version, row.points, row.comment,
        row.markerId, row.markedAt],
    );
  });
}

/** Current state of one triage queue item. */
export async function upsertTriageItem(row: {
  id: string; orgId: string; examId: string; sessionId: string; kind: string; severity: string; reason: string;
  types: string[]; episodeIds: string[]; evidence: unknown; riskAtCreation: number; status: string; escalated?: boolean;
  createdAt: number; updatedAt: number; claimedBy?: string; claimUntil?: number; resolvedBy?: string; resolvedAt?: number;
  action?: string; note?: string;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO triage_item (id, org_id, exam_id, session_id, kind, severity, reason, finding_types, episode_ids, evidence,
         risk_at_creation, status, escalated, created_at, updated_at, claimed_by, claim_until, resolved_by, resolved_at, action, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       ON CONFLICT (id) DO UPDATE SET severity = EXCLUDED.severity, reason = EXCLUDED.reason,
         finding_types = EXCLUDED.finding_types, episode_ids = EXCLUDED.episode_ids, evidence = EXCLUDED.evidence,
         status = EXCLUDED.status, escalated = EXCLUDED.escalated, updated_at = EXCLUDED.updated_at,
         claimed_by = EXCLUDED.claimed_by, claim_until = EXCLUDED.claim_until, resolved_by = EXCLUDED.resolved_by,
         resolved_at = EXCLUDED.resolved_at, action = EXCLUDED.action, note = EXCLUDED.note`,
      [row.id, row.orgId, row.examId, row.sessionId || null, row.kind, row.severity, row.reason, JSON.stringify(row.types),
        JSON.stringify(row.episodeIds), JSON.stringify(row.evidence ?? []), row.riskAtCreation, row.status, !!row.escalated,
        toTimestamp(row.createdAt), toTimestamp(row.updatedAt), row.claimedBy ?? null, toTimestamp(row.claimUntil),
        row.resolvedBy ?? null, toTimestamp(row.resolvedAt), row.action ?? null, row.note ?? null],
      );
    });
  }

/** Record that one candidate's result was released to them. */
export async function insertResultRelease(row: {
  orgId: string; examId: string; enrollmentId: string; points: number; total: number; by: string; at: number;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO result_release (org_id, exam_id, enrollment_id, points, total, released_by, released_at)
       VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000))`,
      [row.orgId, row.examId, row.enrollmentId, row.points, row.total, row.by, row.at],
    );
  });
}

/** Record that a released result was withdrawn so its marks could be reopened. */
export async function insertResultWithdrawal(row: {
  orgId: string; examId: string; enrollmentId: string; releasedAt: number; points: number; total: number;
  reason: string; by: string; at: number;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO result_withdrawal (org_id, exam_id, enrollment_id, released_at, points, total, reason, withdrawn_by, withdrawn_at)
       VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000), $5, $6, $7, $8, to_timestamp($9::double precision / 1000))`,
      [row.orgId, row.examId, row.enrollmentId, row.releasedAt, row.points, row.total, row.reason, row.by, row.at],
    );
  });
}

/** Current state of one attempt at one pre-exam check step (prechecks.ts). */
export async function upsertPrecheckStep(row: {
  orgId: string; examId: string; sessionId: string; step: string; attempt: number; state: string; startedAt?: number;
  endedAt?: number; stillAssetId?: string; reasons: string[]; decidedVia?: string; decidedBy?: string; decidedAt?: number;
  detectorVersion?: string; message?: string; notes?: string; staffNote?: string; updatedAt: number;
}): Promise<void> {
  await withOrg(row.orgId, async (c) => {
    await c.query(
      `INSERT INTO precheck_step (org_id, exam_id, session_id, step, attempt, state, started_at, ended_at, still_asset_id, reasons,
         decided_via, decided_by, decided_at, detector_version, message, notes, updated_at, staff_note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT (session_id, step, attempt) DO UPDATE SET state = EXCLUDED.state, started_at = EXCLUDED.started_at,
         ended_at = EXCLUDED.ended_at, still_asset_id = EXCLUDED.still_asset_id, reasons = EXCLUDED.reasons,
         decided_via = EXCLUDED.decided_via, decided_by = EXCLUDED.decided_by, decided_at = EXCLUDED.decided_at,
         detector_version = EXCLUDED.detector_version, message = EXCLUDED.message, notes = EXCLUDED.notes,
         updated_at = EXCLUDED.updated_at, staff_note = EXCLUDED.staff_note`,
      [row.orgId, row.examId, row.sessionId, row.step, row.attempt, row.state, toTimestamp(row.startedAt), toTimestamp(row.endedAt),
        row.stillAssetId ?? null, JSON.stringify(row.reasons), row.decidedVia ?? null, row.decidedBy ?? null,
        toTimestamp(row.decidedAt), row.detectorVersion ?? null, row.message ?? null, row.notes ?? null, toTimestamp(row.updatedAt),
        row.staffNote ?? null],
    );
  });
}
