import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { ApiError, type Store } from "./store.js";
import { requireDesktop } from "./desktop.js";
import { describeIssues } from "./validation.js";
import { answerEntryHash, answerGenesis, answerValueHash, computeReceipt, walkAnswerChain, type AnswerRevision } from "./integrity.js";
import { listAnswerRevisions } from "./db/persist.js";
import { releasedResult } from "./results.js";
import { EXAM_WINDOW_SIGNALS, noteExamWindowSignal, type ExamWindowSignal } from "./signals.js";

const questionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    prompt: z.string().trim().min(1).max(3000),
    options: z.array(z.string().trim().min(1).max(600)).min(2).max(8),
    correct: z.number().int().min(0).max(7),
    /** Marks for a correct choice. Optional: papers saved before #88 count 1 per question. */
    points: z.number().int().min(1).max(100).optional(),
  }).strict().refine((question) => question.correct < question.options.length && new Set(question.options).size === question.options.length),
  z.object({
    type: z.literal("written"), prompt: z.string().trim().min(1).max(3000),
    points: z.number().int().min(1).max(100).optional(),
    /** Short marking guide shown to markers, never to candidates. */
    rubric: z.string().trim().max(2000).optional(),
  }).strict(),
]);
/** Marks available for a question (default 1). */
export const questionPoints = (question: { points?: number }) => question.points ?? 1;
const paperSchema = z.object({
  durationMinutes: z.number().int().min(1).max(480),
  instructions: z.string().trim().max(4000),
  restrictClipboard: z.boolean(),
  questions: z.array(questionSchema).min(1).max(60),
}).strict();
export type Assessment = z.infer<typeof paperSchema> & { version: number };
export type CandidateAccess = {
  codeHash: string; codeExpires: number; browserHash?: string; browserExpires?: number; csrf?: string; deviceId?: string;
};
export type ExamAttempt = {
  /** Attempt identity bound into the answer chain and receipt. Absent on attempts started before #77. */
  id?: string;
  enrollmentId: string; sessionId: string; startedAt: number; deadline: number;
  version: number; answers: Record<string, string>; order: number[];
  /** Head and length of the per-attempt answer hash chain (answer_revision). */
  chain?: { head: string; length: number };
  receipt?: {
    id: string; at: number; reason: "submitted" | "time_limit" | "session_ended" | "exam_closed";
    /** base64url HMAC-SHA256 over the canonical submission (see integrity.ts). */
    digest?: string; keyId?: string; chainHead?: string;
  };
  signals: { hidden: number; fullscreen_left: number; clipboard_blocked: number };
  lastSignal: Partial<Record<"hidden" | "fullscreen_left" | "clipboard_blocked", number>>;
  /** Time not charged to the candidate (staff pause, device or server unavailable). Included in deadline. */
  creditedMs?: number;
  /** An interruption in progress; its time is credited when it ends. */
  hold?: { since: number; reason: ClockStopReason };
  lastAccruedAt?: number;
  adjustments?: { from: number; to: number; creditedMs: number; reason: ClockStopReason; capReached: boolean }[];
};
export type ClockStopReason = "paused_by_staff" | "device_offline" | "device_interrupted" | "server_unavailable";

/** Saves received this long after the deadline (server time) still count. */
export const ANSWER_GRACE_MS = 5_000;
/** Default limit on time added back for pauses and outages. Policy: max_clock_extension_minutes. */
export const DEFAULT_CLOCK_EXTENSION_MINUTES = 30;
/** A gap this long between clock checks across a restart means the server was unavailable. */
const OUTAGE_GAP_MS = 10_000;
const seenAttempts = new WeakSet<ExamAttempt>();
const DEFAULT_WARNING = "Your invigilator has sent you a warning. Please follow the exam rules.";

type CapabilityFlags = {
  camera: { absence: number; multipleFaces: number; unavailable: number };
  screen: { unavailable: number };
  workspace: { unavailable: number };
  phone: { lost: number; unpaired: number };
  connection: { disconnected: number; interrupted: number };
};
const emptyFlags = (): CapabilityFlags => ({
  camera: { absence: 0, multipleFaces: 0, unavailable: 0 }, screen: { unavailable: 0 }, workspace: { unavailable: 0 },
  phone: { lost: 0, unpaired: 0 }, connection: { disconnected: 0, interrupted: 0 },
});

const assessmentError = (message: string, status = 409) =>
  new ApiError(status === 400 ? "VALIDATION" : "CONFLICT", message, status);
const hash = (store: Store, kind: string, value: string) =>
  createHmac("sha256", store.pepper).update(kind + ":" + value).digest("hex");
const csrfMatch = (expected: string, supplied: unknown) =>
  typeof supplied === "string" && supplied.length === expected.length &&
  Buffer.byteLength(supplied) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));

function shuffledIndexes(store: Store, seed: string, count: number): number[] {
  return Array.from({ length: count }, (_, index) => ({ index, key: hash(store, "paper-order", seed + ":" + index) }))
    .sort((a, b) => a.key.localeCompare(b.key)).map(({ index }) => index);
}

function choiceId(store: Store, enrollmentId: string, questionIndex: number, optionIndex: number) {
  return hash(store, "assessment-choice", `${enrollmentId}:${questionIndex}:${optionIndex}`).slice(0, 32);
}

function extensionCapMs(store: Store, examId: string) {
  const exam = store.exams.get(examId);
  const body = store.policies.get(exam?.policyId || "")?.body as Record<string, unknown> | undefined;
  const nested = body?.capabilities as Record<string, unknown> | undefined;
  const value = body?.max_clock_extension_minutes ?? nested?.max_clock_extension_minutes;
  const minutes = typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 240 ? value : DEFAULT_CLOCK_EXTENSION_MINUTES;
  return minutes * 60_000;
}

function interruption(store: Store, attempt: ExamAttempt): ClockStopReason | undefined {
  const session = store.sessions.get(attempt.sessionId);
  if (!session || session.desired === "ENDED" || session.observed === "ENDED") return undefined;
  if (session.desired === "PAUSED" || session.observed === "PAUSED") return "paused_by_staff";
  if (session.connectivity !== "online") return "device_offline";
  if (session.observed === "DEGRADED") return "device_interrupted";
  return undefined;
}

function openCredit(store: Store, attempt: ExamAttempt, now: number) {
  if (!attempt.hold) return 0;
  const session = store.sessions.get(attempt.sessionId);
  const room = Math.max(0, extensionCapMs(store, session?.examId || "") - (attempt.creditedMs || 0));
  return Math.min(Math.max(0, now - attempt.hold.since), room);
}

/** Deadline including credited time and any interruption still in progress. */
export function effectiveDeadline(store: Store, attempt: ExamAttempt, now = Date.now()) {
  return attempt.deadline + openCredit(store, attempt, now);
}

function closeHold(store: Store, attempt: ExamAttempt, now: number) {
  const hold = attempt.hold;
  if (!hold) return;
  const credit = openCredit(store, attempt, now);
  const session = store.sessions.get(attempt.sessionId);
  const capReached = credit < Math.max(0, now - hold.since);
  attempt.hold = undefined;
  attempt.creditedMs = (attempt.creditedMs || 0) + credit;
  attempt.deadline += credit;
  (attempt.adjustments ??= []).push({ from: hold.since, to: now, creditedMs: credit, reason: hold.reason, capReached });
  if (session) {
    store.recordServerEvent(session.id, "EXAM_CLOCK_ADJUSTED", {
      reason: hold.reason, stopped_at: hold.since, resumed_at: now, credited_ms: credit,
      total_credited_ms: attempt.creditedMs, cap_reached: capReached, deadline: attempt.deadline,
    }, now);
  }
}

/** Stop and restart the exam clock as the session is paused, interrupted or restored. */
export function accrueClock(store: Store, attempt: ExamAttempt, now = Date.now()) {
  if (attempt.receipt) return;
  if (!seenAttempts.has(attempt)) {
    seenAttempts.add(attempt);
    // First check after a restart: the gap since the last durable check was server downtime.
    // The outage starts when the server was last known alive (its durable heartbeat),
    // not at the last clock check, which may be much older on an idle healthy server.
    const lastAlive = Math.max(attempt.lastAccruedAt ?? 0, store.serverAliveAt ?? 0);
    if (!attempt.hold && attempt.lastAccruedAt !== undefined && now - lastAlive > OUTAGE_GAP_MS) {
      attempt.hold = { since: lastAlive, reason: "server_unavailable" };
      store.recordServerEvent(attempt.sessionId, "EXAM_CLOCK_STOPPED", { reason: "server_unavailable", stopped_at: lastAlive }, now);
    }
  }
  const reason = interruption(store, attempt);
  if (attempt.hold && attempt.hold.reason !== reason) closeHold(store, attempt, now);
  if (reason && !attempt.hold) {
    attempt.hold = { since: now, reason };
    store.recordServerEvent(attempt.sessionId, "EXAM_CLOCK_STOPPED", { reason, stopped_at: now }, now);
  }
  attempt.lastAccruedAt = now;
}

/** True when the exam clock would start or stop if checked now (a worker tick is due). */
export function clockDue(store: Store, attempt: ExamAttempt, now = Date.now()) {
  if (attempt.receipt) return false;
  if (!seenAttempts.has(attempt)) return true;
  return (attempt.hold?.reason) !== interruption(store, attempt);
}

const receiptInput = (store: Store, attempt: ExamAttempt, submittedAt: number) => {
  const session = store.sessions.get(attempt.sessionId);
  return { attemptId: attempt.id ?? attempt.sessionId, enrollmentId: attempt.enrollmentId, examId: session?.examId ?? "",
    answers: attempt.answers, chainHead: attempt.chain?.head ?? answerGenesis(attempt.id ?? attempt.sessionId), submittedAt };
};

function finalize(store: Store, attempt: ExamAttempt, reason: NonNullable<ExamAttempt["receipt"]>["reason"]) {
  if (attempt.receipt) return attempt.receipt;
  const at = Date.now();
  const input = receiptInput(store, attempt, at);
  const signed = computeReceipt(store.keyring, input)!;
  // `id` stays a random reference shown to the candidate; `digest` binds the content.
  attempt.receipt = { id: randomUUID(), at, reason, digest: signed.digest, keyId: signed.keyId, chainHead: input.chainHead };
  store.endSubmittedSession(attempt.sessionId, attempt.receipt.id);
  return attempt.receipt;
}

function settle(store: Store, attempt: ExamAttempt, now: number) {
  const session = store.sessions.get(attempt.sessionId);
  if (attempt.receipt) return;
  accrueClock(store, attempt, now);
  // Answers already in flight at the deadline are accepted during a short server-time grace.
  if (now >= effectiveDeadline(store, attempt, now) + ANSWER_GRACE_MS) finalize(store, attempt, "time_limit");
  else if (session?.desired === "ENDED" || session?.observed === "ENDED") finalize(store, attempt, "session_ended");
}

/**
 * Closing an exam finalizes every attempt that has no receipt yet, in the same transaction as the
 * close: when the close returns, each candidate who started has a receipt (reason "exam_closed").
 */
export function finalizeForExamClose(store: Store, examId: string, now = Date.now()) {
  const receipts: string[] = [];
  for (const attempt of store.examAttempts.values()) {
    if (attempt.receipt || store.sessions.get(attempt.sessionId)?.examId !== examId) continue;
    accrueClock(store, attempt, now);
    receipts.push(finalize(store, attempt, "exam_closed").id);
  }
  return receipts;
}

/** Worker tick: exam clocks, auto-submit and server-side phone supervision. */
export function settleAssessments(store: Store, now = Date.now()) {
  for (const attempt of store.examAttempts.values()) settle(store, attempt, now);
  store.sweepPhones(now);
}

export function startAssessmentForSession(store: Store, sessionId: string, covered: boolean) {
  if (!covered) return;
  const session = store.sessions.get(sessionId);
  if (!session || session.desired !== "IN_EXAM" || session.observed !== "IN_EXAM" || store.examAttempts.has(session.enrollmentId)) return;
  const exam = store.exams.get(session.examId);
  const paper = store.assessments.get(session.examId);
  if (!paper || exam?.status !== "OPEN" || !store.capturePolicy(exam.id).camera || !store.assessmentReady(sessionId)) return;
  const startedAt = Date.now();
  const id = randomUUID();
  store.examAttempts.set(session.enrollmentId, {
    id, chain: { head: answerGenesis(id), length: 0 },
    enrollmentId: session.enrollmentId, sessionId, startedAt, deadline: startedAt + paper.durationMinutes * 60_000,
    version: 0, answers: {}, order: shuffledIndexes(store, session.enrollmentId, paper.questions.length),
    signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {},
  });
}

function viewAttempt(store: Store, enrollmentId: string, requested: number | undefined, covered: (sessionId: string) => boolean) {
  const enrollment = store.enrollments.get(enrollmentId);
  const exam = enrollment && store.exams.get(enrollment.examId);
  const paper = exam && store.assessments.get(exam.id);
  if (!enrollment || !exam || !paper || exam.status !== "OPEN") throw assessmentError("This assessment is unavailable.");
  const attempt = store.examAttempts.get(enrollment.id);
  const session = attempt ? store.sessions.get(attempt.sessionId) : [...store.sessions.values()].find((row) => row.enrollmentId === enrollment.id);
  const now = Date.now();
  const readyToOpen = session?.desired === "IN_EXAM" && session?.observed === "IN_EXAM" &&
    store.assessmentReady(session.id) && store.capturePolicy(exam.id).camera;
  const ended = session?.desired === "ENDED" || session?.observed === "ENDED";
  const deadline = attempt ? effectiveDeadline(store, attempt, now) : undefined;
  const live = ended ? "ended"
    : session?.desired === "BLOCKED" || session?.observed === "BLOCKED" ? "blocked"
    : session?.desired === "PAUSED" || session?.observed === "PAUSED" ? "paused"
    : readyToOpen && !covered(session.id) ? "awaiting_supervision"
    : readyToOpen && attempt ? "active"
    : session?.desired === "IN_EXAM" ? "reconnecting"
    : session?.connectivity === "online" ? "waiting" : "setup";
  const state = attempt?.receipt ? "submitted" : attempt && (ended || now >= deadline!) ? "closing" : live;
  const number = requested ?? 0;
  const questionIndex = attempt?.order[number];
  const question = questionIndex === undefined ? undefined : paper.questions[questionIndex];
  const answer = questionIndex === undefined ? "" : attempt?.answers[questionIndex] || "";
  const options = question?.type === "choice"
    ? shuffledIndexes(store, enrollmentId + ":" + questionIndex, question.options.length).map((index) => ({
      id: choiceId(store, enrollmentId, questionIndex!, index), text: question.options[index],
    }))
    : undefined;
  const warnings = session ? [...store.commands.values()]
    .filter((c) => c.sessionId === session.id && c.type === "WARN" && !["failed", "expired"].includes(c.status) && now - c.createdAt < 15 * 60_000)
    .slice(-3).map((c) => {
      const message = (c.body as { message?: unknown } | undefined)?.message;
      return { id: c.id, at: c.createdAt, message: typeof message === "string" && message.trim() ? message.trim() : DEFAULT_WARNING };
    }) : [];
  // Grace covers saves in flight at the deadline from a candidate who was still allowed to
  // write: the session must still be supervised, in exam and connected, exactly as when active.
  const graceOpen = !!attempt && !attempt.receipt && !ended && live === "active" && !attempt.hold
    && deadline !== undefined && now >= deadline && now < deadline + ANSWER_GRACE_MS;
  return {
    enrollment, exam, paper, attempt, state, number, graceOpen,
    payload: {
      state, title: exam.title, instructions: paper.instructions, durationMinutes: paper.durationMinutes,
      sessionId: session?.id, serverTime: now, deadline, version: attempt?.version,
      clockStopped: !!attempt && !attempt.receipt && (!!attempt.hold || !!interruption(store, attempt)),
      creditedMinutes: attempt ? Math.floor(((attempt.creditedMs || 0) + (deadline! - attempt.deadline)) / 60_000) : 0,
      warnings,
      total: paper.questions.length, completed: attempt?.order.flatMap((id, index) => attempt.answers[id] ? [index] : []) || [],
      receipt: attempt?.receipt, restrictClipboard: paper.restrictClipboard,
      question: state === "active" && question && attempt
        ? { number, type: question.type, prompt: question.prompt, options,
          answer: question.type === "choice" && answer ? choiceId(store, enrollmentId, questionIndex!, Number(answer)) : answer }
        : undefined,
    },
  };
}

export function installAssessments(app: Express, store: Store, cfg: AppConfig, staff: (req: Request) => NonNullable<Request["staff"]>, covered: (sessionId: string) => boolean) {
  const assessmentView = (enrollmentId: string, number?: number) => viewAttempt(store, enrollmentId, number, covered);
  function adminExam(req: Request) {
    const ctx = staff(req);
    store.require(ctx, "exam.write");
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "Exam not found", 404);
    store.assertOrg(ctx, exam.orgId);
    // The roles that apply on this exam decide what else the caller may see (paper.read, roster.import).
    return { ctx: store.requireOnExam(ctx, "exam.write", exam.id), exam };
  }
  function candidate(req: Request, write = false, replayReceipt = false) {
    // A closed (ended/blocked) session can still read its own receipt, never write.
    // `replayReceipt` admits a closed session only so a retried submit can get its existing receipt back.
    const desktop = requireDesktop(store, req, cfg, { allowClosed: !write || replayReceipt });
    const raw = req.cookies?.pp_candidate;
    if (typeof raw !== "string" || !/^(?:[a-f0-9-]{36}\.)?[a-f0-9]{64}$/.test(raw)) throw new ApiError("AUTH_DENIED", "Enter your candidate access code.", 401);
    const digest = hash(store, "candidate-browser", raw);
    const enrollmentId = raw.length === 64
      ? [...store.candidateAccess.entries()].find(([, row]) => row.browserHash === digest)?.[0]
      : raw.slice(0, 36);
    const access = enrollmentId && store.candidateAccess.get(enrollmentId);
    if (!enrollmentId || !access || desktop.session.enrollmentId !== enrollmentId || access.deviceId !== desktop.deviceId
        || !csrfMatch(access.browserHash || "", digest) || (access.browserExpires || 0) <= Date.now()) {
      throw new ApiError("AUTH_DENIED", "Your candidate access expired. Ask your invigilator for a new code.", 401);
    }
    if (write && (!access.csrf || !csrfMatch(access.csrf, req.headers["x-candidate-csrf"]))) throw new ApiError("CSRF_DENIED", "Reload the candidate page and try again.", 403);
    return { enrollmentId, access, closed: desktop.closed };
  }
  const handle = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    try { fn(req, res, next); } catch (error) { next(error); }
  };

  app.get("/api/v1/exams/:id/assessment", handle((req, res) => {
    const { ctx, exam } = adminExam(req);
    const paper = store.assessments.get(exam.id);
    if (!ctx.permissions.has("paper.read")) {
      // Operators without paper.read (lead invigilators) see the paper's shape, never prompts or answers.
      res.json({ assessment: paper ? { durationMinutes: paper.durationMinutes, restrictClipboard: paper.restrictClipboard,
        version: paper.version, questionCount: paper.questions.length, questions: [] } : null, locked: exam.status !== "DRAFT", redacted: true });
      return;
    }
    store.require(ctx, "paper.read"); // full paper with correct answers: recent step-up required
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "assessment.viewed", payload: { examId: exam.id } });
    res.json({ assessment: paper || null, locked: exam.status !== "DRAFT" });
  }));
  app.put("/api/v1/exams/:id/assessment", handle((req, res) => {
    const { ctx, exam } = adminExam(req);
    if (!ctx.permissions.has("paper.read")) store.require(ctx, "paper.read");
    if (exam.status !== "DRAFT") throw assessmentError("The paper locks when enrollment opens.");
    const version = store.assessments.get(exam.id)?.version ?? 0;
    if (req.get("If-Match") !== String(version)) throw assessmentError("The paper changed. Reload before saving.");
    const parsed = paperSchema.safeParse(req.body);
    if (!parsed.success) throw assessmentError(`Check duration, prompts, distinct choices and each correct answer. ${describeIssues(parsed.error)}`, 400);
    const assessment = { ...parsed.data, version: version + 1 };
    store.assessments.set(exam.id, assessment);
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "assessment.saved", payload: { examId: exam.id, version: assessment.version } });
    res.json({ assessment, locked: false });
  }));
  app.post("/api/v1/exams/:id/candidate-codes", handle((req, res) => {
    const { ctx, exam } = adminExam(req);
    store.require(ctx, "roster.import");
    if (exam.status !== "OPEN" || !store.assessments.has(exam.id)) throw assessmentError("Open enrollment for a saved assessment first.");
    const enrollment = store.enrollments.get(req.body?.enrollmentId);
    if (!enrollment || enrollment.examId !== exam.id) throw new ApiError("NOT_FOUND", "Candidate not found for this exam", 404);
    const code = randomBytes(16).toString("hex");
    const codeExpires = Date.now() + 30 * 60_000;
    // Reissuing access is an explicit authorization reset. A browser admitted
    // with the old code must lose access immediately, before a new code is used.
    store.candidateAccess.set(enrollment.id, { codeHash: hash(store, "candidate-code", code), codeExpires });
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "assessment.code_issued", payload: { enrollmentId: enrollment.id } });
    res.status(201).json({ code, expires: codeExpires });
  }));
  app.get("/api/v1/exams/:id/submissions", handle((req, res) => {
    const { exam } = adminExam(req);
    const paper = store.assessments.get(exam.id);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) throw assessmentError("Invalid submission offset.", 400);
    const flagsBySession = new Map<string, CapabilityFlags>();
    const flagsFor = (sessionId: string) => {
      let row = flagsBySession.get(sessionId);
      if (!row) {
        // Signal totals are running counters kept on ingest; the in-memory event list is bounded.
        const c = store.cameraSummary(sessionId);
        row = emptyFlags();
        row.camera = { absence: c.absence, multipleFaces: c.multipleFaces, unavailable: c.unavailable };
        row.screen.unavailable = c.screenUnavailable || 0;
        row.workspace.unavailable = c.workspaceUnavailable || 0;
        row.connection.interrupted = c.connectionInterrupted || 0;
        flagsBySession.set(sessionId, row);
      }
      return row;
    };
    for (const session of store.sessions.values()) {
      if (session.examId !== exam.id) continue;
      for (const event of session.timeline || []) {
        if (event.event_type === "DISCONNECTED") flagsFor(session.id).connection.disconnected++;
        else if (event.event_type === "PHONE_LOST") flagsFor(session.id).phone.lost++;
        else if (event.event_type === "PHONE_UNPAIRED") flagsFor(session.id).phone.unpaired++;
      }
    }
    const items = [...store.enrollments.values()].filter((row) => row.examId === exam.id).map((row) => {
      const attempt = store.examAttempts.get(row.id);
      if (attempt) settle(store, attempt, Date.now());
      const marked = attempt?.receipt ? (paper?.questions || []).flatMap((q, index) =>
        q.type === "choice" ? [Number(attempt.answers[index] === String(q.correct))] : []) : [];
      return { id: row.id, displayName: row.displayName, sessionId: attempt?.sessionId,
        state: attempt?.receipt ? "Submitted" : attempt ? "In progress" : "Waiting",
        answered: Object.keys(attempt?.answers || {}).length, receipt: attempt?.receipt, signals: attempt?.signals,
        camera: (attempt ? flagsFor(attempt.sessionId) : emptyFlags()).camera,
        capabilities: attempt ? flagsFor(attempt.sessionId) : emptyFlags(),
        clock: attempt ? { creditedMinutes: Math.floor((attempt.creditedMs || 0) / 60_000), adjustments: attempt.adjustments?.length || 0 } : undefined,
        score: attempt?.receipt ? { correct: marked.reduce((a, b) => a + b, 0), total: marked.length } : undefined };
    });
    const flags = (row: typeof items[number]) => [...Object.values(row.capabilities).flatMap((group) => Object.values(group) as number[]), ...Object.values(row.signals || {})].reduce((a, b) => a + b, 0);
    items.sort((a, b) => (req.query.order === "review" ? flags(b) - flags(a) : 0) || a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
    res.json({ items: items.slice(offset, offset + 50), total: items.length });
  }));
  // A candidate's written answers (#116): answers need results.mark on this exam; the question
  // prompts need paper.read with a recent step-up, or a closed exam (the paper is no longer secret).
  app.get("/api/v1/exams/:id/submissions/:enrollmentId", handle((req, res) => {
    const staffCtx = staff(req);
    store.require(staffCtx, "results.mark");
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "Exam not found", 404);
    store.assertOrg(staffCtx, exam.orgId);
    const ctx = store.requireOnExam(staffCtx, "results.mark", exam.id);
    const enrollment = store.enrollments.get(String(req.params.enrollmentId));
    if (!enrollment || enrollment.examId !== exam.id) throw new ApiError("NOT_FOUND", "Submission not found", 404);
    const attempt = store.examAttempts.get(enrollment.id);
    if (!attempt?.receipt) throw assessmentError("Written answers are available after submission.");
    const prompts = exam.status === "CLOSED" || (ctx.permissions.has("paper.read") && (ctx.stepUpUntil || 0) >= Date.now());
    const written = (store.assessments.get(exam.id)?.questions || []).flatMap((q, index) =>
      q.type === "written" ? [{ question: index + 1, ...(prompts ? { prompt: q.prompt } : {}), answer: attempt.answers[index] || "" }] : []);
    res.json({ written, prompts_visible: prompts });
  }));

  app.get("/api/v1/exams/:id/submissions/:enrollmentId/verify", async (req, res, next) => {
    try {
      const ctx = staff(req);
      store.require(ctx, "submission.verify");
      const exam = store.exams.get(String(req.params.id));
      if (!exam) throw new ApiError("NOT_FOUND", "Exam not found", 404);
      store.assertOrg(ctx, exam.orgId);
      store.requireOnExam(ctx, "submission.verify", exam.id);
      const enrollment = store.enrollments.get(String(req.params.enrollmentId));
      if (!enrollment || enrollment.examId !== exam.id) throw new ApiError("NOT_FOUND", "Submission not found", 404);
      const attempt = store.examAttempts.get(enrollment.id);
      if (!attempt) throw new ApiError("NOT_FOUND", "This candidate has not started the assessment.", 404);
      res.json(await verifySubmission(store, attempt, enrollment));
    } catch (error) { next(error); }
  });

  app.post("/api/v1/candidate/join", handle((req, res) => {
    const desktop = requireDesktop(store, req, cfg);
    const code = req.body?.code;
    if (typeof code !== "string" || !/^[a-f0-9]{32}$/.test(code)) throw new ApiError("AUTH_DENIED", "The code is invalid or expired.", 401);
    const digest = hash(store, "candidate-code", code);
    const enrollmentId = desktop.session.enrollmentId;
    const row = store.candidateAccess.get(enrollmentId);
    if (!row || !csrfMatch(row.codeHash, digest) || row.codeExpires <= Date.now()) {
      throw new ApiError("AUTH_DENIED", "The code is invalid, expired, used, or issued to a different enrollment.", 401);
    }
    const raw = enrollmentId + "." + randomBytes(32).toString("hex");
    row.codeExpires = 0;
    row.browserHash = hash(store, "candidate-browser", raw);
    row.browserExpires = Date.now() + 12 * 3600_000;
    row.deviceId = desktop.deviceId;
    row.csrf = randomBytes(24).toString("hex");
    const session = desktop.session;
    store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { desktop_ready: store.assessmentReady(session.id) } });
    res.cookie("pp_candidate", raw, { httpOnly: true, secure: cfg.production, sameSite: "strict", path: "/api/v1/candidate", maxAge: 12 * 3600_000 });
    res.json({ ...assessmentView(enrollmentId).payload, csrf: row.csrf });
  }));
  const position = (value: unknown) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 59) throw assessmentError("Invalid question number.", 400);
    return value;
  };
  app.get("/api/v1/candidate/assessment", handle((req, res) => {
    const { enrollmentId, access, closed } = candidate(req);
    if (closed) {
      // Receipt-only view for an ended session: no questions, answers or write token.
      const attempt = store.examAttempts.get(enrollmentId);
      const enrollment = store.enrollments.get(enrollmentId);
      const exam = enrollment && store.exams.get(enrollment.examId);
      const paper = exam && store.assessments.get(exam.id);
      res.json({ state: attempt?.receipt ? "submitted" : "ended", title: exam?.title ?? "", instructions: "", durationMinutes: paper?.durationMinutes ?? 0,
        sessionId: attempt?.sessionId, serverTime: Date.now(), restrictClipboard: false, warnings: [],
        total: paper?.questions.length ?? 0, completed: attempt?.receipt ? attempt.order.flatMap((id, index) => attempt.answers[id] ? [index] : []) : [],
        receipt: attempt?.receipt, result: releasedResult(store, enrollmentId) });
      return;
    }
    const number = req.query.number === undefined ? undefined : position(Number(req.query.number));
    // A released result is shown only to this candidate, and only after staff release it (#88).
    res.json({ ...assessmentView(enrollmentId, number).payload, result: releasedResult(store, enrollmentId), csrf: access.csrf });
  }));
  app.patch("/api/v1/candidate/answer", handle((req, res) => {
    const { enrollmentId } = candidate(req, true);
    const number = position(req.body?.number);
    const { attempt, state, paper, graceOpen } = assessmentView(enrollmentId, number);
    if (!attempt || (state !== "active" && !(state === "closing" && graceOpen))) throw assessmentError("Answer editing is paused. Check your session status.");
    if (req.body?.version !== attempt.version) throw assessmentError("Answers changed in another view. Refresh before editing.");
    const index = attempt.order[number];
    const question = paper.questions[index];
    const input = req.body?.value;
    if (!question || typeof input !== "string" || input.length > 8000) {
      throw assessmentError("Invalid answer.", 400);
    }
    let value = input;
    if (question.type === "choice" && input !== "") {
      const option = question.options.findIndex((_, id) => choiceId(store, enrollmentId, index, id) === input);
      if (option < 0) throw assessmentError("Invalid answer.", 400);
      value = String(option);
    }
    if (value.trim()) attempt.answers[index] = value;
    else delete attempt.answers[index];
    attempt.version++;
    if (attempt.chain && attempt.id) {
      const enrollment = store.enrollments.get(enrollmentId)!;
      const fields = { orgId: enrollment.orgId, examId: enrollment.examId, enrollmentId, attemptId: attempt.id, questionIndex: index,
        version: attempt.chain.length + 1, recordedAt: Date.now(), valueSha256: answerValueHash(attempt.answers[index]), prevHash: attempt.chain.head };
      const revision: AnswerRevision = { ...fields, entryHash: answerEntryHash(fields) };
      store.recordAnswerRevision(revision);
      attempt.chain = { head: revision.entryHash, length: revision.version };
    }
    res.json({ ...assessmentView(enrollmentId, number).payload });
  }));
  app.post("/api/v1/candidate/submit", handle((req, res) => {
    const { enrollmentId, closed } = candidate(req, true, true);
    // A stored receipt is returned before anything else: the session or the whole exam may have
    // closed since (e.g. the first response was lost), and nothing can change any more.
    const stored = store.examAttempts.get(enrollmentId);
    if (closed || stored?.receipt) {
      if (!stored?.receipt) throw new ApiError("DESKTOP_REQUIRED", "This exam has ended.", 403);
      res.json({ receipt: stored.receipt });
      return;
    }
    const { attempt } = assessmentView(enrollmentId);
    if (!attempt) throw assessmentError("This assessment has not started.");
    const now = Date.now();
    settle(store, attempt, now);
    if (!attempt.receipt && req.body?.version !== attempt.version) throw assessmentError("Refresh after the last answer saves before submitting.");
    res.json({ receipt: finalize(store, attempt, now >= effectiveDeadline(store, attempt, now) ? "time_limit" : "submitted") });
  }));
  app.post("/api/v1/candidate/signal", handle((req, res) => {
    const { enrollmentId } = candidate(req, true);
    const { attempt, state } = assessmentView(enrollmentId);
    const kind = req.body?.kind as ExamWindowSignal;
    if (!EXAM_WINDOW_SIGNALS.includes(kind)) throw assessmentError("Unknown browser signal.", 400);
    // "visible" and "fullscreen_entered" only end a period away from the page: they are not counted.
    const counted = kind === "hidden" || kind === "fullscreen_left" || kind === "clipboard_blocked" ? kind : undefined;
    if (counted && state === "active" && attempt && (attempt.lastSignal[counted] || 0) + 15_000 <= Date.now()) {
      attempt.signals[counted]++;
      attempt.lastSignal[counted] = Date.now();
    }
    // Every signal also feeds the triage queue (signals.ts): away beyond a grace period, grouped copy attempts.
    if (attempt && (state === "active" || !counted)) noteExamWindowSignal(store, attempt.sessionId, kind);
    res.status(204).end();
  }));
}

export type VerifyResult = {
  status: "ok" | "broken" | "legacy";
  ok: boolean;
  chain: { length: number; head: string; expectedHead?: string };
  firstBad?: { position: number; version?: number; id?: string | number; reason: string };
  answers: "ok" | "mismatch";
  receipt: "ok" | "mismatch" | "absent" | "unknown_key";
};

/**
 * Recompute an attempt's answer chain and receipt. Revisions come from
 * PostgreSQL when it is configured, otherwise from the in-memory log.
 */
export async function verifySubmission(store: Store, attempt: ExamAttempt,
  enrollment: { id: string; orgId: string; examId: string }): Promise<VerifyResult> {
  if (!attempt.id || !attempt.chain) {
    return { status: "legacy", ok: false, chain: { length: 0, head: "" }, answers: "mismatch",
      receipt: attempt.receipt?.digest ? "mismatch" : "absent" };
  }
  const rows = process.env.DATABASE_URL
    ? (await listAnswerRevisions(enrollment.orgId, attempt.id)) ?? []
    : store.answerRevisions.get(attempt.id) ?? [];
  const walked = walkAnswerChain(rows, { attemptId: attempt.id, enrollmentId: enrollment.id, examId: enrollment.examId, orgId: enrollment.orgId });
  let firstBad = walked.problem;
  if (!firstBad && (rows.length !== attempt.chain.length || walked.head !== attempt.chain.head)) {
    firstBad = { position: rows.length, reason: rows.length < attempt.chain.length ? "chain is missing entries" : "chain head does not match the attempt" };
  }
  // Every answer held now must be what the chain says was last saved for that question.
  let answers: VerifyResult["answers"] = "ok";
  const questions = new Set([...Object.keys(attempt.answers).map(Number), ...walked.finals.keys()]);
  for (const q of questions) {
    if ((walked.finals.get(q) ?? answerValueHash(null)) !== answerValueHash(attempt.answers[q])) { answers = "mismatch"; break; }
  }
  let receipt: VerifyResult["receipt"] = "absent";
  if (attempt.receipt?.digest) {
    const input = receiptInput(store, attempt, attempt.receipt.at);
    input.chainHead = walked.problem ? attempt.chain.head : walked.head;
    const again = computeReceipt(store.keyring, input, attempt.receipt.keyId);
    receipt = !again ? "unknown_key"
      : again.digest === attempt.receipt.digest && attempt.receipt.chainHead === input.chainHead ? "ok" : "mismatch";
  }
  const ok = !firstBad && answers === "ok" && (receipt === "ok" || (receipt === "absent" && !attempt.receipt));
  return { status: ok ? "ok" : "broken", ok, chain: { length: rows.length, head: walked.head, expectedHead: attempt.chain.head },
    ...(firstBad ? { firstBad } : {}), answers, receipt };
}
