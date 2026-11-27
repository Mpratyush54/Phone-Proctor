import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { ApiError, type Store } from "./store.js";
import { requireDesktop } from "./desktop.js";

const questionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    prompt: z.string().trim().min(1).max(3000),
    options: z.array(z.string().trim().min(1).max(600)).min(2).max(8),
    correct: z.number().int().min(0).max(7),
  }).strict().refine((question) => question.correct < question.options.length && new Set(question.options).size === question.options.length),
  z.object({ type: z.literal("written"), prompt: z.string().trim().min(1).max(3000) }).strict(),
]);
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
  enrollmentId: string; sessionId: string; startedAt: number; deadline: number;
  version: number; answers: Record<string, string>; order: number[];
  receipt?: { id: string; at: number; reason: "submitted" | "time_limit" | "session_ended" };
  signals: { hidden: number; fullscreen_left: number; clipboard_blocked: number };
  lastSignal: Partial<Record<"hidden" | "fullscreen_left" | "clipboard_blocked", number>>;
};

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

function finalize(store: Store, attempt: ExamAttempt, reason: NonNullable<ExamAttempt["receipt"]>["reason"]) {
  if (attempt.receipt) return attempt.receipt;
  attempt.receipt = { id: randomUUID(), at: Date.now(), reason };
  store.endSubmittedSession(attempt.sessionId, attempt.receipt.id);
  return attempt.receipt;
}

function settle(store: Store, attempt: ExamAttempt, now: number) {
  const session = store.sessions.get(attempt.sessionId);
  if (attempt.receipt) return;
  if (now >= attempt.deadline) finalize(store, attempt, "time_limit");
  else if (session?.desired === "ENDED" || session?.observed === "ENDED") finalize(store, attempt, "session_ended");
}

export function settleAssessments(store: Store, now = Date.now()) {
  for (const attempt of store.examAttempts.values()) settle(store, attempt, now);
}

export function startAssessmentForSession(store: Store, sessionId: string, covered: boolean) {
  if (!covered) return;
  const session = store.sessions.get(sessionId);
  if (!session || session.desired !== "IN_EXAM" || session.observed !== "IN_EXAM" || store.examAttempts.has(session.enrollmentId)) return;
  const exam = store.exams.get(session.examId);
  const paper = store.assessments.get(session.examId);
  if (!paper || exam?.status !== "OPEN" || !store.capturePolicy(exam.id).camera || !store.assessmentReady(sessionId)) return;
  const startedAt = Date.now();
  store.examAttempts.set(session.enrollmentId, {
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
  const state = attempt?.receipt ? "submitted"
    : attempt && (ended || now >= attempt.deadline) ? "closing"
    : ended ? "ended"
    : session?.desired === "BLOCKED" || session?.observed === "BLOCKED" ? "blocked"
    : session?.desired === "PAUSED" || session?.observed === "PAUSED" ? "paused"
    : readyToOpen && !covered(session.id) ? "awaiting_supervision"
    : readyToOpen && attempt ? "active"
    : session?.desired === "IN_EXAM" ? "reconnecting"
    : session?.connectivity === "online" ? "waiting" : "setup";
  const number = requested ?? 0;
  const questionIndex = attempt?.order[number];
  const question = questionIndex === undefined ? undefined : paper.questions[questionIndex];
  const answer = questionIndex === undefined ? "" : attempt?.answers[questionIndex] || "";
  const options = question?.type === "choice"
    ? shuffledIndexes(store, enrollmentId + ":" + questionIndex, question.options.length).map((index) => ({
      id: choiceId(store, enrollmentId, questionIndex!, index), text: question.options[index],
    }))
    : undefined;
  return {
    enrollment, exam, paper, attempt, state, number,
    payload: {
      state, title: exam.title, instructions: paper.instructions, durationMinutes: paper.durationMinutes,
      sessionId: session?.id, serverTime: now, deadline: attempt?.deadline, version: attempt?.version,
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
    return { ctx, exam };
  }
  function candidate(req: Request, write = false) {
    const desktop = requireDesktop(store, req, cfg);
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
    return { enrollmentId, access };
  }
  const handle = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    try { fn(req, res, next); } catch (error) { next(error); }
  };

  app.get("/api/v1/exams/:id/assessment", handle((req, res) => {
    const { exam } = adminExam(req);
    res.json({ assessment: store.assessments.get(exam.id) || null, locked: exam.status !== "DRAFT" });
  }));
  app.put("/api/v1/exams/:id/assessment", handle((req, res) => {
    const { ctx, exam } = adminExam(req);
    if (exam.status !== "DRAFT") throw assessmentError("The paper locks when enrollment opens.");
    const version = store.assessments.get(exam.id)?.version ?? 0;
    if (req.get("If-Match") !== String(version)) throw assessmentError("The paper changed. Reload before saving.");
    const parsed = paperSchema.safeParse(req.body);
    if (!parsed.success) throw assessmentError("Check duration, prompts, distinct choices and each correct answer.", 400);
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
    const cameraFlags = new Map<string, { absence: number; multipleFaces: number; unavailable: number }>();
    for (const entry of store.events) {
      if (entry.orgId !== exam.orgId || store.sessions.get(entry.sessionId)?.examId !== exam.id) continue;
      const event = (entry.payload as { event_type?: string } | null)?.event_type;
      const kind = event === "FACE_ABSENT" ? "absence" : event === "MULTIPLE_FACES" ? "multipleFaces" :
        event === "OBSERVATION_UNAVAILABLE" ? "unavailable" : undefined;
      if (!kind) continue;
      const count = cameraFlags.get(entry.sessionId) || { absence: 0, multipleFaces: 0, unavailable: 0 };
      count[kind]++;
      cameraFlags.set(entry.sessionId, count);
    }
    const items = [...store.enrollments.values()].filter((row) => row.examId === exam.id).map((row) => {
      const attempt = store.examAttempts.get(row.id);
      if (attempt) settle(store, attempt, Date.now());
      const marked = attempt?.receipt ? (paper?.questions || []).flatMap((q, index) =>
        q.type === "choice" ? [Number(attempt.answers[index] === String(q.correct))] : []) : [];
      return { id: row.id, displayName: row.displayName, sessionId: attempt?.sessionId,
        state: attempt?.receipt ? "Submitted" : attempt ? "In progress" : "Waiting",
        answered: Object.keys(attempt?.answers || {}).length, receipt: attempt?.receipt, signals: attempt?.signals,
        camera: (attempt && cameraFlags.get(attempt.sessionId)) || { absence: 0, multipleFaces: 0, unavailable: 0 },
        score: attempt?.receipt ? { correct: marked.reduce((a, b) => a + b, 0), total: marked.length } : undefined };
    });
    const flags = (row: typeof items[number]) => [...Object.values(row.camera), ...Object.values(row.signals || {})].reduce((a, b) => a + b, 0);
    items.sort((a, b) => (req.query.order === "review" ? flags(b) - flags(a) : 0) || a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
    res.json({ items: items.slice(offset, offset + 50), total: items.length });
  }));
  app.get("/api/v1/exams/:id/submissions/:enrollmentId", handle((req, res) => {
    const { exam } = adminExam(req);
    const enrollment = store.enrollments.get(String(req.params.enrollmentId));
    if (!enrollment || enrollment.examId !== exam.id) throw new ApiError("NOT_FOUND", "Submission not found", 404);
    const attempt = store.examAttempts.get(enrollment.id);
    if (!attempt?.receipt) throw assessmentError("Written answers are available after submission.");
    const written = (store.assessments.get(exam.id)?.questions || []).flatMap((q, index) =>
      q.type === "written" ? [{ prompt: q.prompt, answer: attempt.answers[index] || "" }] : []);
    res.json({ written });
  }));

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
    const { enrollmentId, access } = candidate(req);
    const number = req.query.number === undefined ? undefined : position(Number(req.query.number));
    res.json({ ...assessmentView(enrollmentId, number).payload, csrf: access.csrf });
  }));
  app.patch("/api/v1/candidate/answer", handle((req, res) => {
    const { enrollmentId } = candidate(req, true);
    const number = position(req.body?.number);
    const { attempt, state, paper } = assessmentView(enrollmentId, number);
    if (!attempt || state !== "active") throw assessmentError("Answer editing is paused. Check your session status.");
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
    res.json({ ...assessmentView(enrollmentId, number).payload });
  }));
  app.post("/api/v1/candidate/submit", handle((req, res) => {
    const { enrollmentId } = candidate(req, true);
    const { attempt } = assessmentView(enrollmentId);
    if (!attempt) throw assessmentError("This assessment has not started.");
    settle(store, attempt, Date.now());
    if (!attempt.receipt && req.body?.version !== attempt.version) throw assessmentError("Refresh after the last answer saves before submitting.");
    res.json({ receipt: finalize(store, attempt, "submitted") });
  }));
  app.post("/api/v1/candidate/signal", handle((req, res) => {
    const { enrollmentId } = candidate(req, true);
    const { attempt, state } = assessmentView(enrollmentId);
    const kind = req.body?.kind as keyof ExamAttempt["signals"];
    if (!["hidden", "fullscreen_left", "clipboard_blocked"].includes(kind)) throw assessmentError("Unknown browser signal.", 400);
    if (state === "active" && attempt && (attempt.lastSignal[kind] || 0) + 15_000 <= Date.now()) {
      attempt.signals[kind]++;
      attempt.lastSignal[kind] = Date.now();
    }
    res.status(204).end();
  }));
}
