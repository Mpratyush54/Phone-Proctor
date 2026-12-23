import { createHash, randomBytes } from "node:crypto";
import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { consentBody, consentSchema, consentsFor, publishedNotices, recordConsent } from "./consent.js";
import { listAnswerRevisions, listSessionEvents } from "./db/persist.js";
import { captureStore, restoreStore } from "./db/checkpoint.js";
import { eraseCandidateRows, listAiFindings, listAuditRows, listConsentRows, listMarkRows, listPrecheckRows, listReleaseRows,
  listWarnRows, listWithdrawalRows } from "./db/privacy.js";
import { DEFAULT_WARNING } from "./assessment.js";
import { assertPolicyChange, dropSessionRecords, evidencePurgedAt, evidenceStorage, policyView, retentionPlan, retentionPolicySchema, setOrgPolicy } from "./retention.js";
import { consentChanged } from "./consent-gate.js";
import type { ErasureToken } from "./privacy-state.js";
import type { SessionChecks } from "./prechecks.js";
import { ApiError, guardianRef, Store, type StaffContext } from "./store.js";
import { parseBody } from "./validation.js";
import { buildZip } from "./zip.js";
import { dropBaselines, exportBaselines } from "./worker-baselines.js";
import { cancelClips, clipExtension, clipsForSession, clipView, CLIP_MAX_BYTES } from "./clips.js";
import { eraseCredential, signInStatus } from "./candidate-login.js";

/**
 * Privacy routes (#104): retention settings and preview, consent records from devices, guardian
 * consent for minors, candidate data export and erasure, and the access log.
 */

const ERASURE_TTL_MS = 10 * 60_000;
/** Exports build outside the write queue; at most this many run at once per process. */
const MAX_CONCURRENT_EXPORTS = 2;
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const isoAt = (at: number | string | Date | null | undefined) => at === null || at === undefined ? null : new Date(at).toISOString();
/** Durable events read per query when exporting. */
const EXPORT_EVENT_PAGE = 1000;

type Enrollment = NonNullable<ReturnType<Store["enrollments"]["get"]>>;

function candidateSessions(store: Store, enrollmentId: string) {
  return [...store.sessions.values()].filter((session) => session.enrollmentId === enrollmentId);
}

const sessionChecks = (session: ReturnType<typeof candidateSessions>[number]) => (session as { checks?: SessionChecks }).checks ?? {};

/**
 * A detached copy of the control-plane state, taken on the consistent read path, so a long
 * export can be built from it outside the serialized write queue without seeing later writes.
 */
export function storeSnapshot(store: Store, enrollmentId: string): Store {
  const copy = new Store();
  restoreStore(copy, captureStore(store));
  const attemptId = store.examAttempts.get(enrollmentId)?.id;
  const revisions = attemptId ? store.answerRevisions.get(attemptId) : undefined;
  if (attemptId && revisions) copy.answerRevisions.set(attemptId, structuredClone(revisions));
  return copy;
}

/** Why a candidate's data cannot be erased right now (undefined when it can). */
export function erasureBlock(store: Store, enrollment: Enrollment, reason: ErasureToken["reason"], now = Date.now()) {
  if (enrollment.erasedAt) return { code: "CONFLICT", message: "This candidate's data was already erased." };
  const sessions = candidateSessions(store, enrollment.id);
  const ids = new Set(sessions.map((s) => s.id));
  if (sessions.some((s) => store.legalHold.has(s.id))) return { code: "LEGAL_HOLD", message: "This candidate's evidence is under legal hold." };
  for (const appeal of store.appeals.values()) {
    if (!appeal.outcome && ids.has(store.findings.get(appeal.findingId)?.sessionId ?? "")) {
      return { code: "OPEN_APPEAL", message: "An appeal for this candidate is still undecided." };
    }
  }
  const active = new Set(["IN_EXAM", "PAUSED"]);
  if (sessions.some((s) => s.desired !== "ENDED" && s.observed !== "ENDED" && (active.has(s.desired) || active.has(s.observed)))) {
    return { code: "CONFLICT", message: "This candidate is still taking the exam." };
  }
  if (reason === "retention_expired") {
    const exam = store.exams.get(enrollment.examId);
    if (exam?.status !== "CLOSED") return { code: "RETENTION_NOT_EXPIRED", message: "The exam is still open, so its retention period has not started." };
    const plan = retentionPlan(store, now, { examId: exam.id });
    const due = new Set([...plan.due, ...plan.blocked].map((row) => row.session_id));
    if (sessions.some((s) => !due.has(s.id) && evidencePurgedAt(store, s.id) === undefined)) {
      return { code: "RETENTION_NOT_EXPIRED", message: "The retention period for this candidate has not ended. Use a verified request instead." };
    }
  }
  return undefined;
}

/** Everything the erasure would remove, as counts (shown before confirming). */
function erasureSummary(store: Store, enrollment: Enrollment) {
  const sessions = candidateSessions(store, enrollment.id);
  const ids = new Set(sessions.map((s) => s.id));
  return {
    enrollment_id: enrollment.id,
    exam_id: enrollment.examId,
    sessions: sessions.length,
    evidence_files: [...store.media.values()].filter((m) => ids.has(m.sessionId)).length,
    ai_episodes: sessions.reduce((sum, s) => sum + (s.ai?.episodes.length ?? 0), 0),
    triage_items: [...store.triageItems.values()].filter((t) => ids.has(t.sessionId)).length,
    findings: [...store.findings.values()].filter((f) => ids.has(f.sessionId)).length,
    consent_records: consentsFor(store, enrollment.id).length,
    worker_baselines: sessions.reduce((sum, s) => sum + Object.keys(store.workerBaselines.get(s.id) ?? {}).length, 0),
    answers: store.examAttempts.has(enrollment.id) ? 1 : 0,
    prechecks: sessions.reduce((sum, s) => sum + Object.keys(sessionChecks(s)).length, 0),
    // The candidate's sign-in credential (User ID and password hash) for the organisation.
    sign_in_credentials: signInStatus(store, enrollment).issued ? 1 : 0,
    // Staff notes and redo reasons are in the access log only as sha256 and length (#114).
    kept: ["anonymous roster tombstone (ids only)", "access log entries (ids and fingerprints, no personal data)"],
  };
}

/** Erase one candidate inside the current write transaction. Returns evidence files to delete after commit. */
export async function eraseCandidate(store: Store, ctx: StaffContext, enrollment: Enrollment, token: ErasureToken, now = Date.now()) {
  const sessions = candidateSessions(store, enrollment.id);
  const ids = new Set(sessions.map((s) => s.id));
  const files: string[] = [];
  for (const asset of [...store.media.values()]) if (ids.has(asset.sessionId)) { files.push(asset.id); store.media.delete(asset.id); }
  let triage = 0;
  for (const item of [...store.triageItems.values()]) if (ids.has(item.sessionId)) { store.triageItems.delete(item.id); triage += 1; }
  // Findings and appeals, events, the raw outbox, check records, timelines, signals (shared with retention).
  const dropped = dropSessionRecords(store, ids);
  for (const [id, command] of store.commands) if (ids.has(command.sessionId)) store.commands.delete(id);
  for (const [id, pairing] of store.pairingTokens) if (ids.has(pairing.sessionId)) store.pairingTokens.delete(id);
  // Evidence clips: finished ones are media rows (deleted above); recordings still running are stopped and discarded.
  const clipJobs = cancelClips(store, ids);
  let baselines = 0;
  for (const session of sessions) {
    baselines += dropBaselines(store, session.id);
    store.agentCapabilities.delete(session.id);
    store.privacy.purged[session.id] = { at: now, batchId: "erasure" };
    session.evidencePurgedAt = now;
  }
  const attempt = store.examAttempts.get(enrollment.id);
  if (attempt?.id) store.answerRevisions.delete(attempt.id);
  store.examAttempts.delete(enrollment.id);
  store.resultMarks.delete(enrollment.id);
  store.resultReleases.delete(enrollment.id);
  store.codeGrades.delete(enrollment.id);
  store.codeRuns.delete(enrollment.id);
  // Similarity pairs name both candidates: pairs with the erased one go.
  for (const report of store.codeSimilarity.values()) report.pairs = report.pairs.filter((p) => p.a !== enrollment.id && p.b !== enrollment.id);
  store.candidateAccess.delete(enrollment.id);
  let consents = 0;
  for (const record of consentsFor(store, enrollment.id)) { store.consents.delete(record.id); consents += 1; }
  consentChanged(store);
  for (const [id, tok] of store.tokens) if (tok.enrollmentId === enrollment.id) store.tokens.delete(id);
  // The sign-in credential is the organisation's for this User ID: it goes with the candidate (read before the tombstone below).
  const credentials = eraseCredential(store, enrollment.orgId, enrollment.studentExternalId);
  for (const device of store.devices.values()) if (device.enrollmentId === enrollment.id) { device.revoked = true; delete device.managedFingerprint; }
  const tombstone = { displayName: "Erased candidate", externalId: "erased-" + enrollment.id };
  enrollment.displayName = tombstone.displayName;
  enrollment.studentExternalId = tombstone.externalId;
  delete enrollment.minor;
  delete enrollment.guardianConsentRef;
  delete enrollment.guardianConsentAt;
  enrollment.erasedAt = now;
  const durable = await eraseCandidateRows(enrollment.orgId, enrollment.id, [...ids], tombstone);
  store.audit.push({ orgId: enrollment.orgId, actorId: ctx.userId, action: "candidate.erased", payload: {
    enrollment_id: enrollment.id, exam_id: enrollment.examId, session_ids: [...ids], reason: token.reason,
    ...(token.requestRefSha256 ? { request_ref_sha256: token.requestRefSha256 } : {}),
    counts: { evidence_files: files.length, triage_items: triage, findings: dropped.findings, consent_records: consents, worker_baselines: baselines, clip_jobs: clipJobs,
      raw_outbox: dropped.raw_outbox, sign_in_credentials: credentials, ...durable },
    asset_ids: files } });
  return { files, counts: { evidence_files: files.length, triage_items: triage, findings: dropped.findings, consent_records: consents, worker_baselines: baselines, clip_jobs: clipJobs,
    raw_outbox: dropped.raw_outbox, sign_in_credentials: credentials, ...durable } };
}

/** The candidate's data as a ZIP of JSON files, plus evidence images only when asked. */
export async function buildCandidateExport(store: Store, enrollment: Enrollment, includeImages: boolean, storage = evidenceStorage(store), now = Date.now()) {
  const exam = store.exams.get(enrollment.examId);
  const sessions = candidateSessions(store, enrollment.id);
  const ids = new Set(sessions.map((s) => s.id));
  const files: { name: string; data: Buffer }[] = [];
  const json = (name: string, value: unknown) => files.push({ name, data: Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8") });
  json("candidate.json", {
    enrollment_id: enrollment.id, student_external_id: enrollment.studentExternalId, display_name: enrollment.displayName,
    minor: !!enrollment.minor, guardian_consent_ref: enrollment.guardianConsentRef ?? null,
    exam: exam && { id: exam.id, code: exam.code, title: exam.title, status: exam.status, closed_at: exam.closedAt ? new Date(exam.closedAt).toISOString() : null },
    erased_at: enrollment.erasedAt ? new Date(enrollment.erasedAt).toISOString() : null,
  });
  json("sessions.json", sessions.map((s) => ({ session_id: s.id, lifecycle: s.observed, desired: s.desired,
    timeline: (s.timeline ?? []).map((e) => ({ ...e, at: new Date(e.at).toISOString() })),
    legal_hold: store.legalHold.has(s.id), evidence_deleted_at: (() => { const at = evidencePurgedAt(store, s.id); return at === undefined ? null : new Date(at).toISOString(); })() })));
  const memoryConsents = consentsFor(store, enrollment.id).map(consentBody);
  const durableConsents = (await listConsentRows(enrollment.orgId, enrollment.id)) ?? [];
  const seen = new Set(memoryConsents.map((row) => row.id));
  json("consent.json", [...memoryConsents, ...durableConsents.filter((row) => !seen.has(row.id)).map((row) => ({ ...row.body, id: row.id }))]);
  const attempt = store.examAttempts.get(enrollment.id);
  const revisions = attempt?.id ? (await listAnswerRevisions(enrollment.orgId, attempt.id)) ?? store.answerRevisions.get(attempt.id) ?? [] : [];
  json("answers.json", attempt ? {
    attempt_id: attempt.id ?? null, started_at: new Date(attempt.startedAt).toISOString(), answers: attempt.answers,
    receipt: attempt.receipt ? { ...attempt.receipt, at: new Date(attempt.receipt.at).toISOString() } : null,
    chain: attempt.chain ?? null,
    answer_revisions: revisions.map((r) => ({ version: r.version, question_index: r.questionIndex, recorded_at: new Date(r.recordedAt).toISOString(),
      value_sha256: r.valueSha256, entry_hash: r.entryHash })),
    marks: Object.entries(store.resultMarks.get(enrollment.id) ?? {}).map(([question, m]) => ({ question_index: Number(question), points: m.points,
      comment: m.comment, marked_at: new Date(m.markedAt).toISOString() })),
    released_result: store.resultReleases.has(enrollment.id) ? { points: store.resultReleases.get(enrollment.id)!.points,
      total: store.resultReleases.get(enrollment.id)!.total } : null,
  } : null);
  // Marking history (every version, with comments), releases and withdrawn releases with their reasons (#123).
  const durableMarks = await listMarkRows(enrollment.orgId, enrollment.id);
  json("marks.json", durableMarks
    ? durableMarks.map((m) => ({ question_index: Number(m.question_index), version: Number(m.version), points: Number(m.points), comment: m.comment,
      marker_id: m.marker_id, marked_at: isoAt(m.marked_at) }))
    // Without the database only the current mark of each question is held.
    : Object.entries(store.resultMarks.get(enrollment.id) ?? {}).map(([question, m]) => ({ question_index: Number(question), version: m.version,
      points: m.points, comment: m.comment, marker_id: m.markerId, marked_at: isoAt(m.markedAt) })));
  const durableReleases = await listReleaseRows(enrollment.orgId, enrollment.id);
  const currentRelease = store.resultReleases.get(enrollment.id);
  json("result_releases.json", durableReleases
    ? durableReleases.map((r) => ({ points: Number(r.points), total: Number(r.total), released_by: r.released_by, released_at: isoAt(r.released_at) }))
    : currentRelease ? [{ points: currentRelease.points, total: currentRelease.total, released_by: currentRelease.by, released_at: isoAt(currentRelease.at) }] : []);
  json("result_withdrawals.json", ((await listWithdrawalRows(enrollment.orgId, enrollment.id)) ?? []).map((w) => ({ released_at: isoAt(w.released_at),
    points: Number(w.points), total: Number(w.total), reason: w.reason, withdrawn_by: w.withdrawn_by, withdrawn_at: isoAt(w.withdrawn_at) })));
  // Laptop events, integrity hints included (durable log when there is one, else the recent in-memory window).
  const events: { session_id: string; seq: number; payload: unknown }[] = [];
  for (const s of sessions) {
    let durable: Awaited<ReturnType<typeof listSessionEvents>> | undefined = [];
    for (let offset = 0; durable; offset += EXPORT_EVENT_PAGE) {
      const page = await listSessionEvents(enrollment.orgId, s.id, offset, EXPORT_EVENT_PAGE);
      if (!page) { durable = undefined; break; }
      durable.push(...page);
      if (page.length < EXPORT_EVENT_PAGE) break;
    }
    const rows = durable ?? store.events.filter((e) => e.sessionId === s.id).sort((a, b) => a.seq - b.seq);
    for (const e of rows) events.push({ session_id: s.id, seq: e.seq, payload: e.payload });
  }
  json("events.json", events);
  json("hints.json", sessions.map((s) => ({ session_id: s.id,
    latest: s.signals?.hints?.last ?? null, latest_at: isoAt(s.signals?.hints?.lastAt),
    reports: events.filter((e) => e.session_id === s.id && (e.payload as { event_type?: string })?.event_type === "INTEGRITY_HINT") })));
  // Phone lockdown mode: what the server holds of the phone's sensor telemetry (the recent per-second
  // features while the session runs; only the counts once it has ended).
  json("phone_sensors.json", sessions.filter((s) => s.signals?.sensors).map((s) => {
    const t = s.signals!.sensors!;
    return { session_id: s.id, sensors: t.sensors, batches: t.batches, missing_batches: t.missing, dropped_batches: t.dropped,
      last_at: isoAt(t.lastAt), recent: t.recent.map(({ at, ...features }) => ({ at: isoAt(at), ...features })) };
  }));
  const findings = [...store.findings.values()].filter((f) => ids.has(f.sessionId));
  const durableAi = (await listAiFindings(enrollment.orgId, [...ids])) ?? undefined;
  json("flags.json", {
    findings: findings.map((f) => ({ id: f.id, session_id: f.sessionId, note: f.label, status: f.status,
      created_at: f.createdAt ? new Date(f.createdAt).toISOString() : null, decided_at: f.decidedAt ? new Date(f.decidedAt).toISOString() : null,
      decision_note: f.decisionNote ?? null,
      appeals: [...store.appeals.values()].filter((a) => a.findingId === f.id).map((a) => ({ id: a.id, outcome: a.outcome ?? null, rationale: a.rationale ?? null })) })),
    queue_items: [...store.triageItems.values()].filter((t) => ids.has(t.sessionId)).map((t) => ({ id: t.id, session_id: t.sessionId, kind: t.kind,
      severity: t.severity, reason: t.reason, types: t.types, status: t.status, action: t.action ?? null, note: t.note ?? null,
      created_at: new Date(t.createdAt).toISOString(), resolved_at: t.resolvedAt ? new Date(t.resolvedAt).toISOString() : null })),
    ai_findings: durableAi ?? sessions.flatMap((s) => (s.ai?.episodes ?? []).map((e) => ({ session_id: s.id, ...e }))),
  });
  // AI worker baselines held for the candidate (face template, head-pose, phone placement reference).
  json("worker_baselines.json", exportBaselines(store, ids));
  // #129: the devices bound to the enrollment (the managed computer's client fingerprint included),
  // the exam clock's credits and who approved them, the exam page's signal counts, and the warnings sent.
  json("devices.json", [...store.devices.values()].filter((d) => d.enrollmentId === enrollment.id).map((d) => ({ device_id: d.id, kind: d.kind,
    revoked: !!d.revoked, managed_fingerprint: d.managedFingerprint ?? null })));
  const clockEvents = new Set(["EXAM_CLOCK_ADJUSTED", "EXAM_CLOCK_CREDIT_DENIED", "EXAM_GATE_CLEARED"]);
  json("exam_clock.json", attempt ? {
    attempt_id: attempt.id ?? null, started_at: isoAt(attempt.startedAt), deadline: isoAt(attempt.deadline), credited_ms: attempt.creditedMs ?? 0,
    adjustments: (attempt.adjustments ?? []).map((a) => ({ from: isoAt(a.from), to: isoAt(a.to), credited_ms: a.creditedMs, reason: a.reason,
      cap_reached: a.capReached, pending_ms: a.pendingMs ?? null, approved_by: a.approvedBy ?? null })),
    pending_credits: (attempt.pendingCredits ?? []).map((p) => ({ from: isoAt(p.from), to: isoAt(p.to), ms: p.ms, reason: p.reason })),
    // Staff decisions on unconfirmed time and gates, with who made them (approved_by / denied_by / by) and their note (#142).
    decisions: sessions.flatMap((s) => (s.timeline ?? []).filter((e) => clockEvents.has(e.event_type))
      .map((e) => ({ session_id: s.id, event_type: e.event_type, at: isoAt(e.at), ...e.details }))),
  } : null);
  json("exam_window.json", attempt ? { signals: { ...attempt.signals } } : null);
  // #142: the exam page's leaves (each period away, as the server timed it) and the whole-exam totals.
  json("exam_page.json", sessions.filter((s) => s.signals?.window).map((s) => {
    const w = s.signals!.window!;
    return { session_id: s.id, hidden: w.hidden ?? 0, fullscreen: w.fullscreen ?? 0, focus: w.focus ?? 0,
      total: w.total ? { leaves: w.total.leaves, away_ms: w.total.awayMs, first_at: isoAt(w.total.first) } : null,
      leaves: (w.leaves ?? []).map((l) => ({ from: isoAt(l.from), to: isoAt(l.to) })) };
  }));
  const warnAudit = new Map(store.audit.filter((row) => row.action === "command:WARN")
    .map((row) => [(row.payload as { id?: string })?.id, row.actorId] as const));
  const warnings = [...store.commands.values()].filter((c) => c.type === "WARN" && ids.has(c.sessionId)).map((c) => {
    const message = (c.body as { message?: unknown } | undefined)?.message;
    return { command_id: c.id, session_id: c.sessionId, message: typeof message === "string" && message.trim() ? message.trim() : null,
      shown_text: typeof message === "string" && message.trim() ? message.trim() : DEFAULT_WARNING, status: c.status, sent_at: isoAt(c.createdAt),
      sent_by: warnAudit.get(c.id) ?? null };
  });
  const seenWarnings = new Set(warnings.map((w) => w.command_id));
  for (const row of (await listWarnRows(enrollment.orgId, [...ids])) ?? []) {
    if (seenWarnings.has(row.id)) continue;
    const message = (row.body as { message?: unknown } | null)?.message;
    warnings.push({ command_id: row.id, session_id: row.session_id, message: typeof message === "string" && message.trim() ? message.trim() : null,
      shown_text: typeof message === "string" && message.trim() ? message.trim() : DEFAULT_WARNING, status: row.status, sent_at: null, sent_by: null });
  }
  json("warnings.json", warnings);
  const iso =(at: number | string | Date | null | undefined) => at === null || at === undefined ? null : new Date(at).toISOString();
  const durableChecks = (await listPrecheckRows(enrollment.orgId, [...ids])) ?? undefined;
  json("prechecks.json", durableChecks
    ? durableChecks.map((r) => ({ session_id: r.session_id, step: r.step, attempt: r.attempt, state: r.state, started_at: iso(r.started_at),
      ended_at: iso(r.ended_at), still_asset_id: r.still_asset_id, reasons: r.reasons, decided_via: r.decided_via, decided_at: iso(r.decided_at),
      detector_version: r.detector_version, message: r.message, notes: r.notes, staff_note: r.staff_note }))
    : sessions.flatMap((s) => Object.entries(sessionChecks(s)).map(([step, r]) => ({ session_id: s.id, step, attempt: r!.attempt, state: r!.state,
      started_at: iso(r!.startedAt), ended_at: iso(r!.endedAt), still_asset_id: r!.stillAssetId ?? null, reasons: r!.reasons ?? [],
      decided_via: r!.decidedVia ?? null, decided_at: iso(r!.decidedAt), detector_version: r!.detectorVersion ?? null,
      message: r!.message ?? null, notes: r!.notes ?? null, staff_note: r!.staffNote ?? null }))));
  const assets = [...store.media.values()].filter((m) => ids.has(m.sessionId));
  const included: string[] = [];
  if (includeImages && storage) {
    for (const asset of assets) {
      if (asset.status !== "verified") continue;
      try {
        const blob = await storage.get(asset.id, asset.type === "image/jpeg" ? undefined : CLIP_MAX_BYTES);
        if (sha(blob) !== asset.sha256) continue;
        files.push({ name: `evidence/${asset.id}.${asset.type === "image/jpeg" ? "jpg" : clipExtension(asset.type)}`, data: blob });
        included.push(asset.id);
      } catch { /* listed below as not included */ }
    }
  }
  json("evidence.json", assets.map((m) => ({ asset_id: m.id, session_id: m.sessionId, content_type: m.type, bytes: m.bytes, sha256: m.sha256,
    status: m.status, received_at: (m as typeof m & { receivedAt?: string }).receivedAt ?? null,
    purpose: (m as typeof m & { purpose?: string }).purpose ?? "snapshot", included_in_export: included.includes(m.id) })));
  // Flag clips and recorded checks: what was recorded, when, and why (files are in evidence/ when included).
  json("clips.json", sessions.flatMap((s) => clipsForSession(store, s.id).map((job) => ({ session_id: s.id, ...clipView(job), url: undefined,
    item_ids: job.itemIds, started_at: job.startedAt ? new Date(job.startedAt).toISOString() : null,
    ended_at: job.endedAt ? new Date(job.endedAt).toISOString() : null }))));
  json("manifest.json", { format: "phone-proctor-candidate-export/v1", generated_at: new Date(now).toISOString(), include_images: includeImages,
    files: files.map((f) => ({ name: f.name, bytes: f.data.length, sha256: sha(f.data) })) });
  return { zip: buildZip(files, new Date(now)), included, fileCount: files.length };
}

const retentionQuery = z.strictObject({ exam_id: z.string().uuid().optional() });
const exportSchema = z.strictObject({ include_images: z.boolean().default(false) });
const erasurePreviewSchema = z.strictObject({
  reason: z.enum(["retention_expired", "verified_request"]),
  request_ref: z.string().trim().min(1).max(200).optional(),
}).refine((v) => v.reason !== "verified_request" || !!v.request_ref, { message: "request_ref is required for a verified request", path: ["request_ref"] });
const erasureConfirmSchema = z.strictObject({ token: z.string().regex(/^[0-9a-f]{64}$/) });
const guardianSchema = z.strictObject({ guardian_consent_ref: z.string().min(1).max(200) });
const auditQuery = z.strictObject({
  exam_id: z.string().uuid().optional(),
  action: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}\*?$/).optional(),
  cursor: z.string().regex(/^\d{1,18}$/).optional(),
  limit: z.string().regex(/^\d{1,3}$/).optional(),
});

type Mutate = <T>(work: () => T | Promise<T>) => Promise<T>;
type Inspect = <T>(work: () => T) => Promise<T>;

export function installPrivacy(app: Express, store: Store, _cfg: AppConfig, staffFrom: (req: Request) => StaffContext,
  opts: { mutate?: Mutate; inspect?: Inspect } = {}) {
  const mutate: Mutate = opts.mutate ?? (async (work) => work());
  const inspect: Inspect = opts.inspect ?? (async (work) => work());
  let exportsRunning = 0;
  const handle = (fn: (req: Request, res: Response) => unknown): RequestHandler => (req, res, next) => {
    try { Promise.resolve(fn(req, res)).catch(next); } catch (error) { next(error); }
  };
  const staff = (req: Request, permission: string) => {
    const ctx = staffFrom(req);
    store.require(ctx, permission);
    return ctx;
  };
  const enrollmentFor = (req: Request, ctx: StaffContext, permission: string) => {
    const enrollment = store.enrollments.get(String(req.params.id));
    if (!enrollment) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, enrollment.orgId);
    store.requireOnExam(ctx, permission, enrollment.examId);
    return enrollment;
  };
  const deleteAfterCommit = (res: Response, files: string[]) => {
    const storage = evidenceStorage(store);
    if (!storage || !files.length) return;
    // `finish` fires after the checkpoint committed and the response was sent. A crash before
    // this leaves orphaned files, which the retention job's orphan sweep removes.
    res.once("finish", () => {
      if (res.statusCode >= 300) return;
      void Promise.allSettled(files.map((id) => storage.delete(id)));
    });
  };

  // ------------------------------------------------------------------ consent (devices)

  app.get("/api/v1/consent/notices", (_req, res) => { res.json(publishedNotices()); });

  /**
   * Device consent record. Authorization: Bearer <refresh token>, X-Device-Credential-Id (laptop or phone).
   * Body: { consents: [{ notice_id, notice_sha256, granted, locale?, answered_at? }] }. 201 with the stored records.
   */
  app.post("/api/v1/sessions/:id/consent", handle((req, res) => {
    const secret = /^Bearer (\S{1,256})$/.exec(String(req.headers.authorization))?.[1];
    const deviceId = req.headers["x-device-credential-id"];
    const sessionId = String(req.params.id);
    if (!secret || typeof deviceId !== "string" || !store.authenticateDevice(sessionId, deviceId, secret)) {
      throw new ApiError("AUTH_DENIED", "device authentication required", 401);
    }
    const body = parseBody(consentSchema, req.body, "consent");
    res.status(201).json({ records: recordConsent(store, sessionId, deviceId, body) });
  }));

  app.get("/api/v1/enrollments/:id/consents", handle((req, res) => {
    const ctx = staff(req, "exam.read");
    const enrollment = enrollmentFor(req, ctx, "exam.read");
    res.json({ items: consentsFor(store, enrollment.id).map(consentBody), minor: !!enrollment.minor,
      guardian_consent_recorded: !!enrollment.guardianConsentRef });
  }));

  /** Staff record a parent or guardian consent reference for a candidate under 18 (audited). */
  app.post("/api/v1/enrollments/:id/guardian-consent", handle((req, res) => {
    const ctx = staff(req, "roster.import");
    const enrollment = enrollmentFor(req, ctx, "roster.import");
    const ref = guardianRef(parseBody(guardianSchema, req.body, "guardian consent").guardian_consent_ref)!;
    if (enrollment.erasedAt) throw new ApiError("CONFLICT", "This candidate's data was erased.", 409);
    enrollment.minor = true;
    enrollment.guardianConsentRef = ref;
    enrollment.guardianConsentAt = Date.now();
    store.audit.push({ orgId: enrollment.orgId, actorId: ctx.userId, action: "guardian_consent.recorded", payload: {
      enrollment_id: enrollment.id, exam_id: enrollment.examId, source: "staff", ref_sha256: sha(ref) } });
    res.json({ enrollment_id: enrollment.id, minor: true, guardian_consent_recorded: true });
  }));

  // ------------------------------------------------------------------ retention

  app.get("/api/v1/retention", handle((req, res) => {
    const ctx = staff(req, "privacy.read");
    const runs = store.privacy.runs;
    res.json({ ...policyView(store, ctx.orgId), last_run: runs.at(-1) ?? null, recent_runs: runs.slice(-10).reverse(),
      job_enabled: process.env.RETENTION_JOB_ENABLED !== "false" });
  }));

  app.put("/api/v1/retention", handle((req, res) => {
    const ctx = staff(req, "privacy.manage");
    const body = parseBody(retentionPolicySchema, req.body, "retention policy");
    assertPolicyChange(store, ctx.orgId, body);
    setOrgPolicy(store, ctx, body);
    res.json(policyView(store, ctx.orgId));
  }));

  /** Dry run: what the retention job would delete now (nothing is changed). */
  app.get("/api/v1/retention/preview", handle((req, res) => {
    const ctx = staff(req, "privacy.read");
    const query = parseBody(retentionQuery, req.query, "query");
    if (query.exam_id) {
      const exam = store.exams.get(query.exam_id);
      if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
      store.assertOrg(ctx, exam.orgId);
    }
    const plan = retentionPlan(store, Date.now(), { orgId: ctx.orgId, examId: query.exam_id });
    const total = (key: "media_assets" | "media_bytes" | "ai_episodes" | "triage_items") => plan.due.reduce((sum, row) => sum + row[key], 0);
    res.json({
      dry_run: true, at: new Date(plan.now).toISOString(),
      totals: { sessions: plan.due.length, media_assets: total("media_assets"), media_bytes: total("media_bytes"),
        ai_episodes: total("ai_episodes"), triage_items: total("triage_items") },
      due: plan.due.slice(0, 500).map((row) => ({ ...row, due_at: new Date(row.due_at).toISOString() })),
      blocked: plan.blocked.slice(0, 500).map((row) => ({ ...row, due_at: new Date(row.due_at).toISOString() })),
      upcoming_sessions: plan.upcoming, next_due_at: plan.next_due_at ? new Date(plan.next_due_at).toISOString() : null,
      open_exams: plan.open_exams, truncated: plan.due.length > 500 || plan.blocked.length > 500,
    });
  }));

  // ------------------------------------------------------------------ data rights

  /**
   * Candidate export. Self-managed (db/checkpoint.ts SELF_MANAGED): the state is snapshotted on the
   * consistent read path, the ZIP (database reads, evidence decryption) is built outside the
   * serialized write queue, and only the audit entry is a short write, committed before the ZIP is sent.
   */
  app.post("/api/v1/enrollments/:id/export", handle(async (req, res) => {
    const { ctx, snapshot, enrollmentId } = await inspect(() => {
      const ctx = staff(req, "privacy.manage");
      const enrollment = enrollmentFor(req, ctx, "privacy.manage");
      return { ctx, enrollmentId: enrollment.id, snapshot: storeSnapshot(store, enrollment.id) };
    });
    const enrollment = snapshot.enrollments.get(enrollmentId)!;
    const body = parseBody(exportSchema, req.body ?? {}, "export");
    if (exportsRunning >= MAX_CONCURRENT_EXPORTS) throw new ApiError("QUOTA", "Other exports are being prepared. Try again in a minute.", 429);
    exportsRunning += 1;
    let result: Awaited<ReturnType<typeof buildCandidateExport>>;
    try { result = await buildCandidateExport(snapshot, enrollment, body.include_images, evidenceStorage(store)); }
    finally { exportsRunning -= 1; }
    await mutate(() => store.auditAccess({ orgId: enrollment.orgId, actorId: ctx.userId, action: "privacy.export", payload: {
      enrollment_id: enrollment.id, exam_id: enrollment.examId, include_images: body.include_images, files: result.fileCount,
      asset_ids_included: result.included, zip_sha256: sha(result.zip) } }));
    res.setHeader("Content-Disposition", `attachment; filename="candidate-${enrollment.id}.zip"`);
    res.type("application/zip").send(result.zip);
  }));

  app.post("/api/v1/enrollments/:id/erasure/preview", handle((req, res) => {
    const ctx = staff(req, "privacy.manage");
    const enrollment = enrollmentFor(req, ctx, "privacy.manage");
    const body = parseBody(erasurePreviewSchema, req.body, "erasure request");
    const now = Date.now();
    for (const [hash, pending] of Object.entries(store.privacy.erasures)) if (pending.expires <= now) delete store.privacy.erasures[hash];
    const block = erasureBlock(store, enrollment, body.reason, now);
    if (block) throw new ApiError(block.code, block.message, 409);
    const token = randomBytes(32).toString("hex");
    store.privacy.erasures[sha(token)] = { enrollmentId: enrollment.id, orgId: enrollment.orgId, actorId: ctx.userId, expires: now + ERASURE_TTL_MS,
      reason: body.reason, ...(body.request_ref ? { requestRefSha256: sha(body.request_ref) } : {}) };
    store.audit.push({ orgId: enrollment.orgId, actorId: ctx.userId, action: "candidate.erasure_requested", payload: {
      enrollment_id: enrollment.id, exam_id: enrollment.examId, reason: body.reason } });
    res.json({ token, expires_at: new Date(now + ERASURE_TTL_MS).toISOString(), irreversible: true, summary: erasureSummary(store, enrollment) });
  }));

  app.post("/api/v1/enrollments/:id/erasure/confirm", handle(async (req, res) => {
    const ctx = staff(req, "privacy.manage");
    const enrollment = enrollmentFor(req, ctx, "privacy.manage");
    const { token } = parseBody(erasureConfirmSchema, req.body, "erasure confirmation");
    const hash = sha(token);
    const pending = store.privacy.erasures[hash];
    if (!pending || pending.enrollmentId !== enrollment.id || pending.actorId !== ctx.userId || pending.orgId !== ctx.orgId) {
      throw new ApiError("AUTH_DENIED", "This confirmation is not valid. Start the erasure again.", 403);
    }
    delete store.privacy.erasures[hash];
    if (pending.expires <= Date.now()) throw new ApiError("CONFLICT", "This confirmation expired. Start the erasure again.", 409);
    const block = erasureBlock(store, enrollment, pending.reason);
    if (block) throw new ApiError(block.code, block.message, 409);
    const result = await eraseCandidate(store, ctx, enrollment, pending);
    deleteAfterCommit(res, result.files);
    res.json({ erased: true, enrollment_id: enrollment.id, counts: result.counts });
  }));

  // ------------------------------------------------------------------ access log

  app.get("/api/v1/audit", handle(async (req, res) => {
    const ctx = staff(req, "audit.read");
    const query = parseBody(auditQuery, req.query, "query");
    const limit = Math.min(Math.max(Number(query.limit ?? 100), 1), 200);
    const prefix = query.action?.endsWith("*") ? query.action.slice(0, -1) : undefined;
    const exact = query.action && !prefix ? query.action : undefined;
    let sessionIds: string[] = [], enrollmentIds: string[] = [];
    if (query.exam_id) {
      const exam = store.exams.get(query.exam_id);
      if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
      store.assertOrg(ctx, exam.orgId);
      store.requireOnExam(ctx, "audit.read", exam.id);
      sessionIds = [...store.sessions.values()].filter((s) => s.examId === exam.id).map((s) => s.id);
      enrollmentIds = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((e) => e.id);
    }
    const before = query.cursor ? Number(query.cursor) : undefined;
    const rows = await listAuditRows(ctx.orgId, { action: exact, actionPrefix: prefix, examId: query.exam_id, sessionIds, enrollmentIds, before, limit });
    if (rows) {
      const page = rows.slice(0, limit);
      res.json({ items: page.map((row) => ({ id: String(row.id), at: new Date(row.created_at).toISOString(), actor_id: row.actor_id, action: row.action,
        payload: row.payload, chain_seq: row.chain_seq === null ? null : Number(row.chain_seq) })),
        next_cursor: rows.length > limit ? String(page.at(-1)!.id) : null });
      return;
    }
    // No database (development): the in-memory window, newest first, keyed by position.
    const sessions = new Set(sessionIds), enrollments = new Set(enrollmentIds);
    const matches = (payload: Record<string, unknown>) => !query.exam_id || payload.examId === query.exam_id || payload.exam_id === query.exam_id
      || sessions.has(String(payload.sessionId)) || sessions.has(String(payload.session_id)) || enrollments.has(String(payload.enrollment_id));
    const items: unknown[] = [];
    let next: string | null = null;
    for (let i = Math.min(store.audit.length, before ?? store.audit.length) - 1; i >= 0; i--) {
      const row = store.audit[i];
      if (row.orgId !== ctx.orgId || (exact && row.action !== exact) || (prefix && !row.action.startsWith(prefix))) continue;
      if (!matches((row.payload ?? {}) as Record<string, unknown>)) continue;
      if (items.length === limit) { next = String(i + 1); break; }
      items.push({ id: String(i + 1), at: null, actor_id: row.actorId ?? null, action: row.action, payload: row.payload, chain_seq: null });
    }
    res.json({ items, next_cursor: next });
  }));
}
