import { createHash, createHmac } from "node:crypto";
import type { Keyring } from "./keyring.js";

/** Deterministic JSON: object keys sorted, no whitespace. Arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (value === undefined) return "null";
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("non-finite number in canonical JSON");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + canonicalJson(v)).join(",") + "}";
}

export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Hash of an answer value; a cleared answer is `null`. */
export const answerValueHash = (value: string | undefined | null) => sha256(canonicalJson(value ?? null));

/** First `prev_hash` of an attempt's chain. */
export const answerGenesis = (attemptId: string) => sha256("phone-proctor/answer-chain/v1:" + attemptId);
/** First `prev_hash` of an organisation's audit chain. */
export const auditGenesis = (orgId: string) => sha256("phone-proctor/audit-chain/v1:" + orgId);

export interface AnswerRevision {
  orgId: string; examId: string; enrollmentId: string; attemptId: string;
  questionIndex: number; version: number; recordedAt: number;
  valueSha256: string; prevHash: string; entryHash: string;
}

export function answerEntryHash(row: Omit<AnswerRevision, "entryHash">): string {
  return sha256(canonicalJson({
    v: 1, org_id: row.orgId, exam_id: row.examId, enrollment_id: row.enrollmentId, attempt_id: row.attemptId,
    question_index: row.questionIndex, version: row.version, recorded_at: new Date(row.recordedAt).toISOString(),
    value_sha256: row.valueSha256, prev_hash: row.prevHash,
  }));
}

export function auditEntryHash(row: { orgId: string; seq: number; actorId: string | null; action: string; payload: unknown; prevHash: string }): string {
  return sha256(canonicalJson({ v: 1, org_id: row.orgId, chain_seq: row.seq, actor_id: row.actorId, action: row.action,
    payload: row.payload ?? null, prev_hash: row.prevHash }));
}

export interface ReceiptInput {
  attemptId: string; enrollmentId: string; examId: string;
  answers: Record<string, string>; chainHead: string; submittedAt: number;
}

export function receiptBody(input: ReceiptInput): string {
  const answers = Object.entries(input.answers).map(([q, v]) => [Number(q), v] as [number, string]).sort((a, b) => a[0] - b[0]);
  return canonicalJson({ attempt_id: input.attemptId, enrollment_id: input.enrollmentId, exam_id: input.examId,
    answers, chain_head: input.chainHead, submitted_at: new Date(input.submittedAt).toISOString() });
}

/** base64url(HMAC-SHA256(receiptKey, canonical JSON of the submission)). */
export function computeReceipt(keyring: Keyring, input: ReceiptInput, keyId?: string): { digest: string; keyId: string } | undefined {
  const current = keyring.current("receipt");
  const id = keyId ?? current.id;
  const key = keyId ? keyring.find("receipt", keyId) : current.key;
  if (!key) return undefined;
  return { digest: createHmac("sha256", key).update(receiptBody(input)).digest("base64url"), keyId: id };
}

export type ChainProblem = { position: number; version?: number; id?: string | number; reason: string };

/**
 * Walk an attempt's revisions in version order. Returns the first entry whose
 * link, hash or identity does not hold, plus the replayed final value hashes.
 */
export function walkAnswerChain(rows: AnswerRevision[], expect: { attemptId: string; enrollmentId: string; examId: string; orgId: string }) {
  let prev = answerGenesis(expect.attemptId);
  const finals = new Map<number, string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const fail = (reason: string) => ({ head: prev, finals, problem: { position: i, version: row.version, id: (row as { id?: string | number }).id, reason } as ChainProblem });
    if (row.version !== i + 1) return fail(`expected version ${i + 1}`);
    if (row.attemptId !== expect.attemptId || row.enrollmentId !== expect.enrollmentId || row.examId !== expect.examId || row.orgId !== expect.orgId) return fail("entry belongs to another attempt");
    if (row.prevHash !== prev) return fail("prev_hash does not link to the previous entry");
    const { entryHash, ...fields } = row;
    if (answerEntryHash(fields) !== entryHash) return fail("entry_hash does not match the entry contents");
    finals.set(row.questionIndex, row.valueSha256);
    prev = entryHash;
  }
  return { head: prev, finals, problem: undefined as ChainProblem | undefined };
}
