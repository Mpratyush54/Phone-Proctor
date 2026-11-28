import type { Express, Request, RequestHandler } from "express";
import { ApiError, type StaffContext, type Store } from "./store.js";
import { questionPoints, type Assessment, type ExamAttempt } from "./assessment.js";
import { textFingerprint } from "./prechecks.js";

/** The current mark for one written answer. Every change is also appended to answer_mark. */
export type ResultMark = { points: number; comment: string; markerId: string; markedAt: number; version: number };
/** A result released to the candidate: the score they see on the candidate page. */
export type ResultRelease = { at: number; by: string; points: number; total: number };
export type AnswerMarkRow = {
  orgId: string; examId: string; enrollmentId: string; attemptId?: string; questionIndex: number; version: number;
  points: number; comment: string; markerId: string; markedAt: number;
};
export type ResultStatus = "not_started" | "in_progress" | "submitted" | "marked" | "released";

type Exam = NonNullable<ReturnType<Store["exams"]["get"]>>;
type Enrollment = NonNullable<ReturnType<Store["enrollments"]["get"]>>;

const PAGE = 50;
const COMMENT_LIMIT = 2000;
const REASON_MIN = 5;
const REASON_MAX = 500;
const round = (value: number) => Math.round(value * 100) / 100;

/** One candidate's score from the stored answers and marks. MCQ points are computed on read. */
export function candidateResult(store: Store, paper: Assessment | undefined, enrollmentId: string) {
  const attempt = store.examAttempts.get(enrollmentId);
  const marks = store.resultMarks.get(enrollmentId) ?? {};
  const release = store.resultReleases.get(enrollmentId);
  const questions = (paper?.questions ?? []).map((q, index) => {
    const max = questionPoints(q);
    if (q.type === "choice") {
      const answered = attempt?.answers[index] !== undefined;
      const correct = answered && attempt!.answers[index] === String(q.correct);
      return { index, type: q.type, max, points: attempt?.receipt ? (correct ? max : 0) : null, marked: !!attempt?.receipt };
    }
    const mark = marks[index];
    return { index, type: q.type, max, points: mark ? mark.points : null, marked: !!mark };
  });
  const submitted = !!attempt?.receipt;
  const unmarked = submitted ? questions.filter((q) => !q.marked).length : 0;
  const status: ResultStatus = !attempt ? "not_started" : !submitted ? "in_progress"
    : release ? "released" : unmarked ? "submitted" : "marked";
  const sum = (values: number[]) => round(values.reduce((total, value) => total + value, 0));
  const choice = questions.filter((q) => q.type === "choice");
  return {
    attempt, status, questions, unmarked,
    auto: { points: sum(choice.map((q) => q.points ?? 0)), max: sum(choice.map((q) => q.max)) },
    points: sum(questions.map((q) => q.points ?? 0)),
    max: sum(questions.map((q) => q.max)),
    release,
  };
}

/** The released score for the candidate page, or undefined until results are released. */
export function releasedResult(store: Store, enrollmentId: string) {
  const release = store.resultReleases.get(enrollmentId);
  return release ? { points: release.points, total: release.total, releasedAt: release.at } : undefined;
}

/** A CSV cell with formula-injection protection (cells starting with = + - @ tab or CR are prefixed with '). */
export function csvCell(value: unknown): string {
  let text = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
export const csvRow = (cells: unknown[]) => cells.map(csvCell).join(",") + "\r\n";

const STATUS_ORDER: Record<ResultStatus, number> = { submitted: 0, marked: 1, released: 2, in_progress: 3, not_started: 4 };

export function installResults(app: Express, store: Store, staff: (req: Request) => StaffContext) {
  const handle = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    try { fn(req, res, next); } catch (error) { next(error); }
  };
  function examFor(req: Request, permission: string) {
    const staffCtx = req.staff || staff(req);
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(staffCtx, exam.orgId);
    // Per-exam effective permissions: unassigned staff get 404, assigned roles decide the rest.
    const ctx = store.requireOnExam(staffCtx, permission, exam.id);
    return { ctx, exam, paper: store.assessments.get(exam.id) };
  }
  function enrollmentFor(exam: Exam, id: string): Enrollment {
    const enrollment = store.enrollments.get(id);
    if (!enrollment || enrollment.examId !== exam.id) throw new ApiError("NOT_FOUND", "Candidate not found for this exam", 404);
    return enrollment;
  }
  const examEnrollments = (exam: Exam) => [...store.enrollments.values()].filter((row) => row.examId === exam.id)
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.studentExternalId.localeCompare(b.studentExternalId) || a.id.localeCompare(b.id));
  const markerName = (id?: string) => id ? (store.users.get(id)?.name || store.users.get(id)?.email || "Former staff member") : undefined;

  app.get("/api/v1/exams/:id/results", handle((req, res) => {
    const { exam, paper } = examFor(req, "results.mark");
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new ApiError("VALIDATION", "Invalid offset.", 400);
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    if (status && !(status in STATUS_ORDER)) throw new ApiError("VALIDATION", "Unknown result status.", 400);
    const rows = examEnrollments(exam).map((enrollment) => {
      const result = candidateResult(store, paper, enrollment.id);
      return {
        enrollmentId: enrollment.id, studentExternalId: enrollment.studentExternalId, displayName: enrollment.displayName,
        status: result.status, auto: result.auto, points: result.points, max: result.max, unmarked: result.unmarked,
        written: result.questions.filter((q) => q.type === "written").map((q) => ({ index: q.index, max: q.max, points: q.points })),
        submittedAt: result.attempt?.receipt?.at, releasedAt: result.release?.at,
      };
    });
    const counts = Object.fromEntries(Object.keys(STATUS_ORDER).map((key) => [key, rows.filter((row) => row.status === key).length]));
    const filtered = status ? rows.filter((row) => row.status === status) : rows;
    // "unmarked" order puts candidates with answers still to mark first.
    if (req.query.order === "unmarked") filtered.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.unmarked - a.unmarked);
    res.json({
      items: filtered.slice(offset, offset + PAGE), total: filtered.length, counts,
      questions: (paper?.questions ?? []).map((q, index) => ({ index, type: q.type, max: questionPoints(q) })),
      max: round((paper?.questions ?? []).reduce((total, q) => total + questionPoints(q), 0)),
      exam: { id: exam.id, code: exam.code, title: exam.title, status: exam.status },
    });
  }));

  app.get("/api/v1/exams/:id/results.csv", handle((req, res) => {
    const { ctx, exam, paper } = examFor(req, "results.export");
    const questions = paper?.questions ?? [];
    store.auditAccess({ orgId: exam.orgId, actorId: ctx.userId, action: "results.exported", payload: { examId: exam.id } });
    const name = (exam.code || "exam").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename="${name}-results.csv"`);
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.write(csvRow(["student_external_id", "display_name", ...questions.map((_, i) => `q${i + 1}_points`), "total", "max", "status", "receipt_digest"]));
    for (const enrollment of examEnrollments(exam)) {
      const result = candidateResult(store, paper, enrollment.id);
      res.write(csvRow([enrollment.studentExternalId, enrollment.displayName, ...result.questions.map((q) => q.points ?? ""),
        result.attempt?.receipt ? result.points : "", result.max, result.status, result.attempt?.receipt?.digest ?? ""]));
    }
    res.end();
  }));

  // A candidate's answers for marking. The paper itself (prompts, rubric, option text and which
  // option is correct) follows the submissions rule (#116, #122): shown when the exam is CLOSED,
  // or to staff with paper.read on this exam and a recent step-up. Otherwise markers get question
  // numbers, the written answers and points, with prompts_visible: false.
  app.get("/api/v1/exams/:id/results/:enrollmentId", handle((req, res) => {
    const { ctx, exam, paper } = examFor(req, "results.mark");
    const enrollment = enrollmentFor(exam, String(req.params.enrollmentId));
    const result = candidateResult(store, paper, enrollment.id);
    const attempt = result.attempt;
    if (!attempt?.receipt) throw new ApiError("CONFLICT", "Answers can be marked after the candidate submits.", 409);
    const marks = store.resultMarks.get(enrollment.id) ?? {};
    const prompts = exam.status === "CLOSED" || (ctx.permissions.has("paper.read") && (ctx.stepUpUntil || 0) >= Date.now());
    res.json({
      enrollmentId: enrollment.id, studentExternalId: enrollment.studentExternalId, displayName: enrollment.displayName,
      status: result.status, points: result.points, max: result.max, auto: result.auto, unmarked: result.unmarked,
      submittedAt: attempt.receipt.at, receiptDigest: attempt.receipt.digest, released: result.release,
      prompts_visible: prompts,
      answers: (paper?.questions ?? []).map((q, index) => {
        const raw = attempt.answers[index];
        if (q.type === "choice") {
          // The chosen option's text and its correctness would reveal the paper and its key.
          if (!prompts) return { index, type: q.type, max: questionPoints(q), points: result.questions[index].points };
          const chosen = raw === undefined ? undefined : q.options[Number(raw)];
          return { index, type: q.type, prompt: q.prompt, max: questionPoints(q), answer: chosen ?? null,
            correct: raw !== undefined && raw === String(q.correct), points: result.questions[index].points };
        }
        const mark = marks[index];
        return { index, type: q.type, ...(prompts ? { prompt: q.prompt, rubric: q.rubric ?? "" } : {}), max: questionPoints(q), answer: raw ?? "",
          mark: mark ? { ...mark, markerName: markerName(mark.markerId) } : null };
      }),
    });
  }));

  app.put("/api/v1/exams/:id/results/:enrollmentId/marks/:questionIndex", handle((req, res) => {
    const { ctx, exam, paper } = examFor(req, "results.mark");
    const enrollment = enrollmentFor(exam, String(req.params.enrollmentId));
    const index = Number(req.params.questionIndex);
    const question = Number.isInteger(index) && index >= 0 ? paper?.questions[index] : undefined;
    if (!question) throw new ApiError("NOT_FOUND", "Question not found", 404);
    if (question.type !== "written") throw new ApiError("VALIDATION", "Multiple-choice questions are marked automatically.", 400);
    const attempt: ExamAttempt | undefined = store.examAttempts.get(enrollment.id);
    if (!attempt?.receipt) throw new ApiError("CONFLICT", "Answers can be marked after the candidate submits.", 409);
    if (store.resultReleases.has(enrollment.id)) throw new ApiError("CONFLICT", "This result was released to the candidate. Reopen it before changing marks.", 409);
    const max = questionPoints(question);
    const { points, comment = "", version } = req.body ?? {};
    if (typeof points !== "number" || !Number.isFinite(points) || points < 0 || points > max || round(points) !== points) {
      throw new ApiError("VALIDATION", `Enter points from 0 to ${max} (up to two decimal places).`, 400);
    }
    if (typeof comment !== "string" || comment.length > COMMENT_LIMIT) throw new ApiError("VALIDATION", `Keep the comment under ${COMMENT_LIMIT} characters.`, 400);
    if (!Number.isSafeInteger(version) || version < 0) throw new ApiError("VALIDATION", "Missing mark version. Reload and try again.", 400);
    const marks = store.resultMarks.get(enrollment.id) ?? {};
    const current = marks[index];
    if ((current?.version ?? 0) !== version) {
      res.status(409).json({ code: "CONFLICT", error: "Another marker changed this mark. Review their change before saving yours.",
        current: current ? { ...current, markerName: markerName(current.markerId) } : null });
      return;
    }
    const mark: ResultMark = { points, comment: comment.trim(), markerId: ctx.userId, markedAt: Date.now(), version: version + 1 };
    marks[index] = mark;
    store.resultMarks.set(enrollment.id, marks);
    store.recordAnswerMark({ orgId: exam.orgId, examId: exam.id, enrollmentId: enrollment.id, attemptId: attempt.id, questionIndex: index, ...mark });
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "result.marked",
      // No points (#142): the marking history (answer_mark) holds them and erasure deletes it; the access log is kept for years.
      payload: { examId: exam.id, enrollmentId: enrollment.id, questionIndex: index, version: mark.version } });
    const result = candidateResult(store, paper, enrollment.id);
    res.json({ mark: { ...mark, markerName: markerName(mark.markerId) }, status: result.status, points: result.points, max: result.max, unmarked: result.unmarked });
  }));

  app.post("/api/v1/exams/:id/results/release", handle((req, res) => {
    const { ctx, exam, paper } = examFor(req, "results.release");
    const partial = req.body?.partial === true;
    const ready: { enrollment: Enrollment; points: number; max: number }[] = [];
    const held: { enrollmentId: string; displayName: string; unmarked: number }[] = [];
    let inProgress = 0;
    for (const enrollment of examEnrollments(exam)) {
      const result = candidateResult(store, paper, enrollment.id);
      if (result.status === "marked") ready.push({ enrollment, points: result.points, max: result.max });
      else if (result.status === "submitted") held.push({ enrollmentId: enrollment.id, displayName: enrollment.displayName, unmarked: result.unmarked });
      else if (result.status === "in_progress") inProgress++;
    }
    if (held.length && !partial) {
      res.status(409).json({ code: "CONFLICT", error: `${held.length} submitted ${held.length === 1 ? "candidate has" : "candidates have"} answers still to mark. Finish marking or release the marked results only.`, held });
      return;
    }
    if (!ready.length) throw new ApiError("CONFLICT", "No marked results are waiting to be released.", 409);
    const at = Date.now();
    for (const row of ready) {
      const release: ResultRelease = { at, by: ctx.userId, points: row.points, total: row.max };
      store.resultReleases.set(row.enrollment.id, release);
      store.recordResultRelease({ ...release, orgId: exam.orgId, examId: exam.id, enrollmentId: row.enrollment.id });
    }
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "results.released",
      payload: { examId: exam.id, partial, released: ready.map((row) => row.enrollment.id), held: held.map((row) => row.enrollmentId) } });
    res.json({ released: ready.map((row) => ({ enrollmentId: row.enrollment.id, displayName: row.enrollment.displayName, points: row.points, total: row.max })),
      held, inProgress });
  }));

  /**
   * Reopen a released result (#113). A released result is the only frozen state, so reopening
   * withdraws the release: the candidate stops seeing the score at once, the marks can change again,
   * and the result has to be released again. Needs the release permission (and its step-up) and a reason.
   */
  app.post("/api/v1/exams/:id/results/:enrollmentId/reopen", handle((req, res) => {
    const { ctx, exam, paper } = examFor(req, "results.release");
    const enrollment = enrollmentFor(exam, String(req.params.enrollmentId));
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw new ApiError("VALIDATION", `Give a reason for reopening (${REASON_MIN} to ${REASON_MAX} characters).`, 400);
    }
    const release = store.resultReleases.get(enrollment.id);
    if (!release) throw new ApiError("CONFLICT", "This result hasn't been released, so its marks can already be changed.", 409);
    const at = Date.now();
    store.resultReleases.delete(enrollment.id);
    store.recordResultWithdrawal({ orgId: exam.orgId, examId: exam.id, enrollmentId: enrollment.id, releasedAt: release.at,
      points: release.points, total: release.total, reason, by: ctx.userId, at });
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "result.reopened",
      // The reason and the withdrawn score are on result_withdrawal (erased with the candidate); here only the reason's fingerprint (#142).
      payload: { examId: exam.id, enrollmentId: enrollment.id, ...textFingerprint("reason", reason), release: { at: release.at, by: release.by } } });
    const result = candidateResult(store, paper, enrollment.id);
    res.json({ enrollmentId: enrollment.id, status: result.status, points: result.points, max: result.max, unmarked: result.unmarked, reopenedAt: at });
  }));
}
