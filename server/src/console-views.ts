/**
 * Read models for the staff console's exam workspace (console redesign, 2026-11). Each screen gets
 * one purpose-built read instead of several calls:
 *
 * - GET /api/v1/console/exams            the Exams list: every exam in scope with candidate counts,
 *                                         flags waiting and exam-wide alarms (one call, not one queue per exam)
 * - GET /api/v1/exams/:id/workspace       the workspace header and tab counts, the caller's permissions
 *                                         on this exam and what setup still needs
 * - GET /api/v1/exams/:id/candidates      the Candidates tab: one row per enrolled candidate with what
 *                                         they have done so far, filtered and paged on the server
 *
 * These are pure reads of the in-memory state: nothing here changes durable state (no store write).
 * Permissions are the existing ones: exam scope plus the roles that apply on each exam.
 */
import type { Express, Request } from "express";
import { ApiError, type StaffContext, type Store } from "./store.js";
import { checksSummary } from "./prechecks.js";
import { phoneReadiness } from "./phone-pairing.js";
import { signInStatus } from "./candidate-login.js";
import { aiWorkerStatus, watchedExams } from "./signals.js";
import { paperLeaves } from "./assessment.js";

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;
type EnrollmentRow = Store["enrollments"] extends Map<string, infer E> ? E : never;

/** The rules the console shows in Setup (only settings that work; see admin ExamSetup.tsx). */
export const RULE_KEYS = ["camera", "screen", "phone_evidence", "prechecks", "network_lock_required", "hotspot_required"] as const;

/** Where a candidate is, in the words the Candidates tab filters on. */
export type CandidateStatus = "not_joined" | "waiting" | "ready" | "in_exam" | "paused" | "interrupted" | "offline" | "finished";
export const CANDIDATE_STATUSES: readonly CandidateStatus[] = ["not_joined", "waiting", "ready", "in_exam", "paused", "interrupted", "offline", "finished"];

/** Open queue items, the queue's own `total` for `?status=open` (admin attention.ts attentionCount). */
const openCount = (items?: readonly unknown[]) => items?.length ?? 0;

const ended = (s: SessionRow) => s.desired === "ENDED" || s.observed === "ENDED";

/** Ready to start, as the live desk counts it: online, READY on both sides, laptop and checks and phone ready. */
export function readyToStart(store: Store, s: SessionRow) {
  return s.connectivity === "online" && s.observed === "READY" && (s.desired ?? s.observed) === "READY" && store.assessmentReady(s.id)
    && checksSummary(store, s).ready !== false && phoneReadiness(store, s).ready;
}

/** One session's bucket. A candidate without a session has not joined. */
export function candidateStatus(store: Store, s: SessionRow | undefined): CandidateStatus {
  if (!s) return "not_joined";
  if (ended(s)) return "finished";
  if (s.connectivity !== "online") return "offline";
  if (s.observed === "DEGRADED") return "interrupted";
  if (s.desired === "PAUSED" || s.observed === "PAUSED") return "paused";
  if (s.observed === "IN_EXAM") return "in_exam";
  return readyToStart(store, s) ? "ready" : "waiting";
}

/** Why a joined candidate cannot start yet, in plain words (empty when nothing is missing). */
function waitingFor(store: Store, s: SessionRow): string[] {
  const missing: string[] = [];
  // Start requested: the laptop has not confirmed it yet.
  if (s.desired === "IN_EXAM" && s.observed === "READY") return ["starting: waiting for the laptop"];
  if (s.observed === "BLOCKED") missing.push("blocked");
  const phone = phoneReadiness(store, s);
  if (phone.required && !phone.ready) missing.push(phone.state === "not_paired" ? "phone not paired" : "phone not connected");
  const checks = checksSummary(store, s);
  if (checks.required && !checks.ready) missing.push(checks.review ? "checks need review" : "checks not finished");
  if (!store.assessmentReady(s.id)) missing.push("laptop not ready");
  return missing;
}

/** The latest session of each enrollment of one exam. */
function sessionsByEnrollment(store: Store, examId: string) {
  const map = new Map<string, SessionRow>();
  for (const s of store.sessions.values()) if (s.examId === examId) map.set(s.enrollmentId, s);
  return map;
}

function policyRules(store: Store, examId: string) {
  const exam = store.exams.get(examId);
  const policy = store.policies.get(exam?.policyId || "") ?? [...store.policies.values()].find((p) => p.examId === examId);
  const body = (policy?.body ?? {}) as Record<string, unknown>;
  const nested = body.capabilities && typeof body.capabilities === "object" ? body.capabilities as Record<string, unknown> : {};
  const flag = (key: string) => nested[key] === true || (nested[key] === undefined && body[key] === true);
  const prechecks = body.prechecks;
  const rules = Object.fromEntries(RULE_KEYS.map((key) => [key, key === "prechecks"
    ? prechecks === undefined || prechecks === true || (!!prechecks && typeof prechecks === "object" && (prechecks as { enabled?: unknown }).enabled !== false)
    : flag(key)]));
  return { version: policy?.version ?? exam?.version ?? 1, immutable: !!policy?.immutable, rules };
}

/** Exam-wide alarms that are on, as the console's markers name them (admin attention.ts ALARM_MARKERS). */
function examAlarms(store: Store, examId: string, items: Iterable<{ kind: string; status: string; alarm?: { kind: string; recoveredAt?: number } }>, now: number, watched: Set<string>) {
  const on = [...items].filter((item) => item.kind === "system" && item.status === "open" && item.alarm && item.alarm.recoveredAt === undefined);
  const worker = aiWorkerStatus(store, examId, now, watched).state;
  const alarms: ("checks" | "behind" | "media")[] = [];
  if (worker === "down" || on.some((item) => item.alarm!.kind !== "media_outage" && item.alarm!.kind !== "worker_behind")) alarms.push("checks");
  else if (worker === "behind" || on.some((item) => item.alarm!.kind === "worker_behind")) alarms.push("behind");
  if (on.some((item) => item.alarm!.kind === "media_outage")) alarms.push("media");
  return alarms;
}

export function installConsoleViews(app: Express, store: Store, staffFrom: (req: Request) => StaffContext) {
  const caller = (req: Request) => req.staff || staffFrom(req);
  /** Paging parameters, checked like the shared /api guard does for routes installed after it. */
  function paging(req: Request, defaultLimit: number) {
    for (const key of ["cursor", "limit"]) {
      const value = req.query[key];
      if (value !== undefined && (typeof value !== "string" || !/^\d{1,15}$/.test(value) || (key === "limit" && (Number(value) < 1 || Number(value) > 500)))) {
        throw new ApiError("VALIDATION", `invalid ${key}`, 400);
      }
    }
    return { cursor: Number(req.query.cursor || 0), limit: Number(req.query.limit || defaultLimit) };
  }

  function examFor(req: Request, permission: string) {
    const ctx = caller(req);
    store.require(ctx, permission);
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    const scoped = store.requireOnExam(ctx, permission, exam.id);
    return { ctx, scoped, exam };
  }

  // ---- Exams list: one row per exam in scope, 50 per page like GET /api/v1/exams.
  app.get("/api/v1/console/exams", (req, res) => {
    const ctx = caller(req);
    store.require(ctx, "exam.read");
    const { cursor } = paging(req, 50);
    const page = [...store.exams.values()].filter((e) => e.orgId === ctx.orgId && store.hasExamScope(ctx, e.id)).slice(cursor, cursor + 50);
    const ids = new Set(page.map((e) => e.id));
    // One pass over each collection for the whole page.
    const roster = new Map<string, number>(), joined = new Map<string, Set<string>>(), inExam = new Map<string, number>(), finished = new Map<string, number>();
    for (const en of store.enrollments.values()) if (ids.has(en.examId) && en.erasedAt === undefined) roster.set(en.examId, (roster.get(en.examId) ?? 0) + 1);
    for (const s of store.sessions.values()) {
      if (!ids.has(s.examId)) continue;
      if (!joined.has(s.examId)) joined.set(s.examId, new Set());
      joined.get(s.examId)!.add(s.enrollmentId);
      if (ended(s)) finished.set(s.examId, (finished.get(s.examId) ?? 0) + 1);
      else if (s.observed === "IN_EXAM") inExam.set(s.examId, (inExam.get(s.examId) ?? 0) + 1);
    }
    const items = new Map<string, { kind: string; status: string; alarm?: { kind: string; recoveredAt?: number } }[]>();
    for (const item of store.triageItems.values()) {
      if (!ids.has(item.examId) || item.status !== "open") continue;
      if (!items.has(item.examId)) items.set(item.examId, []);
      items.get(item.examId)!.push(item);
    }
    const now = Date.now();
    const watched = watchedExams(store);
    res.json({ items: page.map((exam) => {
      const scoped = store.examContext(ctx, exam.id).permissions;
      const paper = store.assessments.get(exam.id);
      const live = scoped.has("session.live_view");
      return {
        id: exam.id, code: exam.code, title: exam.title, status: exam.status, version: exam.version,
        closed_at: exam.closedAt ?? null, duration_minutes: paper?.durationMinutes ?? null,
        candidates: { total: roster.get(exam.id) ?? 0, joined: joined.get(exam.id)?.size ?? 0, in_exam: inExam.get(exam.id) ?? 0, finished: finished.get(exam.id) ?? 0 },
        // The queue's open items ("Needs attention"), only for those who may see the queue.
        flags_waiting: live ? openCount(items.get(exam.id)) : null,
        alarms: live && exam.status === "OPEN" ? examAlarms(store, exam.id, items.get(exam.id) ?? [], now, watched) : [],
      };
    }), next_cursor: cursor + page.length });
  });

  // ---- Exam workspace: header, tab counts and setup progress.
  app.get("/api/v1/exams/:id/workspace", (req, res) => {
    const { scoped, exam } = examFor(req, "exam.read");
    const permissions = scoped.permissions;
    const sessions = sessionsByEnrollment(store, exam.id);
    const enrollments = [...store.enrollments.values()].filter((e) => e.examId === exam.id && e.erasedAt === undefined);
    const counts: Record<CandidateStatus, number> = Object.fromEntries(CANDIDATE_STATUSES.map((key) => [key, 0])) as Record<CandidateStatus, number>;
    let checksReview = 0;
    for (const en of enrollments) {
      const s = sessions.get(en.id);
      counts[candidateStatus(store, s)] += 1;
      if (s && !ended(s) && checksSummary(store, s).review > 0) checksReview += 1;
    }
    const paper = store.assessments.get(exam.id);
    const live = permissions.has("session.live_view");
    const openItems = live ? [...store.triageItems.values()].filter((i) => i.examId === exam.id && i.status === "open") : [];
    const signIn = permissions.has("roster.import") ? enrollments.filter((en) => signInStatus(store, en).issued).length : null;
    const policy = policyRules(store, exam.id);
    const staff = new Set(store.staffAssignments.filter((row) => row.examId === exam.id).map((row) => row.userId)).size;
    res.json({
      exam: { id: exam.id, code: exam.code, title: exam.title, status: exam.status, version: exam.version, closed_at: exam.closedAt ?? null,
        has_question_paper: !!paper, question_count: paperLeaves(paper).length, duration_minutes: paper?.durationMinutes ?? null, policy },
      my_permissions: [...permissions].sort(),
      counts: { roster: enrollments.length, joined: enrollments.length - counts.not_joined, ...counts, checks_review: checksReview,
        flags_waiting: live ? openCount(openItems) : null },
      alarms: live && exam.status === "OPEN" ? examAlarms(store, exam.id, openItems, Date.now(), watchedExams(store)) : [],
      setup: { question_paper: !!paper, roster: enrollments.length, sign_in_issued: signIn, staff_assigned: staff, policy_locked: policy.immutable },
      server_time: Date.now(),
    });
  });

  // ---- Candidates tab: one row per enrolled candidate.
  app.get("/api/v1/exams/:id/candidates", (req, res) => {
    const { scoped, exam } = examFor(req, "session.read");
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status : "all";
    if (status !== "all" && !CANDIDATE_STATUSES.includes(status as CandidateStatus)) throw new ApiError("VALIDATION", "invalid status", 400);
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase().slice(0, 200) : "";
    const { cursor, limit } = paging(req, 100);
    const sessions = sessionsByEnrollment(store, exam.id);
    const roster = scoped.permissions.has("roster.import");
    const live = scoped.permissions.has("session.live_view");
    const flags = new Map<string, number>();
    if (live) for (const item of store.triageItems.values()) {
      if (item.examId === exam.id && item.status === "open" && item.sessionId) flags.set(item.sessionId, (flags.get(item.sessionId) ?? 0) + 1);
    }
    const rows = [...store.enrollments.values()].filter((e) => e.examId === exam.id && e.erasedAt === undefined)
      .sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { numeric: true }) || a.id.localeCompare(b.id))
      .map((en) => ({ en, s: sessions.get(en.id) }))
      .map((row) => ({ ...row, status: candidateStatus(store, row.s) }));
    const counts: Record<string, number> = { all: rows.length, ...Object.fromEntries(CANDIDATE_STATUSES.map((key) => [key, 0])) };
    for (const row of rows) counts[row.status] += 1;
    const matching = rows.filter((row) => (status === "all" || row.status === status)
      && (!q || row.en.displayName.toLowerCase().includes(q) || row.en.studentExternalId.toLowerCase().includes(q)));
    const page = matching.slice(cursor, cursor + limit);
    res.json({
      items: page.map(({ en, s, status: bucket }) => candidateRow(store, en, s, bucket, { roster, flags: live ? flags.get(s?.id ?? "") ?? 0 : null })),
      total: matching.length, next_cursor: cursor + page.length < matching.length ? cursor + page.length : null, counts, server_time: Date.now(),
    });
  });
}

function candidateRow(store: Store, en: EnrollmentRow, s: SessionRow | undefined, status: CandidateStatus, opts: { roster: boolean; flags: number | null }) {
  const phone = s ? phoneReadiness(store, s) : undefined;
  const checks = s ? checksSummary(store, s) : undefined;
  return {
    enrollment_id: en.id, user_id: en.studentExternalId, display_name: en.displayName, minor: !!en.minor,
    status, session_id: s?.id ?? null,
    lifecycle: s?.observed ?? null, desired: s?.desired ?? null, connectivity: s?.connectivity ?? null,
    phone: phone ? { required: phone.required, state: phone.state, ready: phone.ready } : null,
    checks: checks ?? null,
    waiting_for: s && status === "waiting" ? waitingFor(store, s) : [],
    flags_waiting: opts.flags,
    risk: s?.risk?.score ?? 0,
    ...(opts.roster ? { sign_in: signInStatus(store, en) } : {}),
  };
}
