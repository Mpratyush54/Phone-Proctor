import type { Express, Request, RequestHandler } from "express";
import { ApiError, type StaffContext, type Store } from "./store.js";
import { paperLeaves, questionPoints, type Assessment, type ExamAttempt } from "./assessment.js";
import { textFingerprint } from "./prechecks.js";
import { autoScored, isV2, manualMax, manuallyMarked, type LeafQuestion } from "./questions/model.js";
import { flatten, negativeFor, scoreLeaf, type Leaf } from "./questions/paper.js";
import { answerSheetImages } from "./answer-sheets.js";

/**
 * The current mark for one manually marked answer (or the manual part of a coding answer). Every
 * change is also appended to answer_mark. `criteria`: points per rubric criterion, when the question has a rubric.
 */
export type ResultMark = { points: number; comment: string; markerId: string; markedAt: number; version: number; criteria?: Record<string, number> };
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

/** The leaves a candidate answers: every question of a v1 paper; the questions picked for this attempt on a v2 paper. */
export function candidateLeaves(paper: Assessment | undefined, attempt: ExamAttempt | undefined): Leaf[] {
  const leaves = paperLeaves(paper);
  if (!paper || !isV2(paper) || !attempt) return leaves;
  const picked = new Set(attempt.order);
  return leaves.filter((leaf) => picked.has(leaf.index));
}

/**
 * One candidate's score from the stored answers, marks and hidden-test gradings. Automatic marks are
 * computed on read (negative marking included); manual marks come from markers; a coding question
 * with a manual part adds both. A question is marked once every part it has is in.
 */
export function candidateResult(store: Store, paper: Assessment | undefined, enrollmentId: string) {
  const attempt = store.examAttempts.get(enrollmentId);
  const marks = store.resultMarks.get(enrollmentId) ?? {};
  const grades = store.codeGrades.get(enrollmentId) ?? {};
  const release = store.resultReleases.get(enrollmentId);
  const submitted = !!attempt?.receipt;
  const flat = paper ? flatten(paper) : undefined;
  const questions = candidateLeaves(paper, attempt).map((leaf) => {
    const { question: q, index } = leaf;
    const max = questionPoints(q);
    const auto = autoScored(q) && submitted ? scoreLeaf(q, attempt!.answers[index], negativeFor(flat!, leaf), grades[index]) : null;
    const mark = manuallyMarked(q) ? marks[index] : undefined;
    if (autoScored(q) && manuallyMarked(q)) {
      return { index, type: q.type, max, points: auto === null && !mark ? null : round((auto ?? 0) + (mark?.points ?? 0)), marked: auto !== null && !!mark, auto };
    }
    if (autoScored(q)) return { index, type: q.type, max, points: auto, marked: submitted && auto !== null, auto };
    return { index, type: q.type, max, points: mark ? mark.points : null, marked: !!mark, auto: null };
  });
  const unmarked = submitted ? questions.filter((q) => !q.marked).length : 0;
  const status: ResultStatus = !attempt ? "not_started" : !submitted ? "in_progress"
    : release ? "released" : unmarked ? "submitted" : "marked";
  const sum = (values: number[]) => round(values.reduce((total, value) => total + value, 0));
  const automatic = questions.filter((q) => autoScored(paperLeaves(paper)[q.index].question));
  return {
    attempt, status, questions, unmarked,
    auto: { points: sum(automatic.map((q) => q.auto ?? 0)), max: sum(automatic.map((q) => q.max)) },
    points: sum(questions.map((q) => q.points ?? 0)),
    max: sum(questions.map((q) => q.max)),
    release,
  };
}

/** A stored answer as a marker reads it (option texts, matched pairs, code, design). Paper text only when `prompts`. */
function answerForMarker(store: Store, examId: string, enrollmentId: string, leaf: Leaf, raw: string | undefined, prompts: boolean): unknown {
  const q = leaf.question;
  if (raw === undefined) return null;
  let v: Record<string, unknown>;
  try { v = JSON.parse(raw); } catch { return raw; }
  if (q.type === "handwritten") {
    return { images: answerSheetImages(raw).map((id) => ({ id, url: `/api/v1/exams/${examId}/results/${enrollmentId}/sheets/${id}` })) };
  }
  if (!prompts && autoScored(q) && q.type !== "coding" && q.type !== "sql") return undefined;
  const options = q.type === "mcq" ? q.options : q.type === "math" && q.mode === "mcq" ? q.options ?? [] : undefined;
  if (options) return { selected: (v.selected as number[]).map((i) => options[i]) };
  if (q.type === "match") return { pairs: Object.entries(v.pairs as Record<string, number>).map(([l, r]) => [q.left[Number(l)], q.right[r]]) };
  if (q.type === "ordering") return { order: (v.order as number[]).map((i) => q.items[i]) };
  return v;
}

/** The answer key a marker with the paper sees (auto-scored types). */
function keyForMarker(q: LeafQuestion): unknown {
  switch (q.type) {
    case "mcq": return { correct: q.correct.map((i) => q.options[i]) };
    case "numeric": return { answer: q.answer, tolerance: q.tolerance, toleranceType: q.toleranceType, range: q.range, unit: q.unit };
    case "short_text": return { accepted: q.accepted, match: q.match };
    case "math": return q.mode === "expression" ? { expression: q.expression } : q.mode === "numeric" ? { answer: q.answer, tolerance: q.tolerance } : q.mode === "mcq" ? { correct: (q.correct ?? []).map((i) => q.options?.[i]) } : undefined;
    case "match": return { pairs: q.pairs.map((r, l) => [q.left[l], q.right[r]]) };
    case "ordering": return { order: q.items };
    case "fill_blanks": return { blanks: q.blanks.map((b) => b.accepted) };
    case "sql": return { expected: q.expected, ...(q.checkQuery ? { checkQuery: q.checkQuery } : {}) };
    default: return undefined;
  }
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
        // Questions a marker marks (written, long answers, manual short answers, coding reviews, designs, handwritten).
        written: result.questions.filter((q) => manuallyMarked(paperLeaves(paper)[q.index].question)).map((q) => ({ index: q.index, type: q.type, max: q.max, points: q.points })),
        submittedAt: result.attempt?.receipt?.at, releasedAt: result.release?.at,
      };
    });
    const similarity = store.codeSimilarity.get(exam.id);
    const counts = Object.fromEntries(Object.keys(STATUS_ORDER).map((key) => [key, rows.filter((row) => row.status === key).length]));
    const filtered = status ? rows.filter((row) => row.status === status) : rows;
    // "unmarked" order puts candidates with answers still to mark first.
    if (req.query.order === "unmarked") filtered.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.unmarked - a.unmarked);
    res.json({
      items: filtered.slice(offset, offset + PAGE), total: filtered.length, counts,
      questions: paperLeaves(paper).map(({ question: q, index, section }) => ({ index, type: q.type, max: questionPoints(q), ...(paper && isV2(paper) ? { section } : {}) })),
      // A v2 paper with question pools: each candidate's own maximum is on their row.
      max: round(paperLeaves(paper).reduce((total, { question: q }) => total + questionPoints(q), 0)),
      ...(similarity ? { similarity: { at: similarity.at, pairs: similarity.pairs.length } } : {}),
      exam: { id: exam.id, code: exam.code, title: exam.title, status: exam.status },
    });
  }));

  app.get("/api/v1/exams/:id/results.csv", handle((req, res) => {
    const { ctx, exam, paper } = examFor(req, "results.export");
    const questions = paperLeaves(paper);
    store.auditAccess({ orgId: exam.orgId, actorId: ctx.userId, action: "results.exported", payload: { examId: exam.id } });
    const name = (exam.code || "exam").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename="${name}-results.csv"`);
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.write(csvRow(["student_external_id", "display_name", ...questions.map((_, i) => `q${i + 1}_points`), "total", "max", "status", "receipt_digest"]));
    for (const enrollment of examEnrollments(exam)) {
      const result = candidateResult(store, paper, enrollment.id);
      // One column per question of the paper; a question not in this candidate's pool is blank.
      const byIndex = new Map(result.questions.map((q) => [q.index, q.points]));
      res.write(csvRow([enrollment.studentExternalId, enrollment.displayName, ...questions.map((leaf) => byIndex.get(leaf.index) ?? ""),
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
      answers: candidateLeaves(paper, attempt).map((leaf) => {
        const { question: q, index } = leaf;
        const raw = attempt.answers[index];
        const scored = result.questions.find((x) => x.index === index)!;
        if (paper && isV2(paper)) {
          const mark = marks[index];
          const grading = store.codeGrades.get(enrollment.id)?.[index];
          const flags = (store.codeSimilarity.get(exam.id)?.pairs ?? []).filter((p) => p.question === index && (p.a === enrollment.id || p.b === enrollment.id))
            .map((p) => ({ other: p.a === enrollment.id ? p.b : p.a, otherName: store.enrollments.get(p.a === enrollment.id ? p.b : p.a)?.displayName ?? "Candidate", score: p.score }));
          const answer = answerForMarker(store, exam.id, enrollment.id, leaf, raw, prompts);
          return { index, type: q.type, max: questionPoints(q), points: scored.points, auto: scored.auto, marked: scored.marked,
            ...(answer !== undefined ? { answer } : {}),
            ...(manuallyMarked(q) ? { manualMax: manualMax(q), mark: mark ? { ...mark, markerName: markerName(mark.markerId) } : null } : {}),
            ...(grading ? { grading: { at: grading.at, points: grading.points, max: grading.max, tests: grading.tests } } : {}),
            ...(flags.length ? { similarity: flags } : {}),
            ...(prompts ? { prompt: q.prompt, ...(q.content ? { content: q.content } : {}), ...(leaf.passage ? { passage: leaf.passage.content } : {}),
              rubric: q.rubric ?? "", ...(q.criteria ? { criteria: q.criteria } : {}), ...(autoScored(q) ? { key: keyForMarker(q) } : {}) } : {}) };
        }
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
    const question = Number.isInteger(index) && index >= 0 ? paperLeaves(paper)[index]?.question : undefined;
    if (!question) throw new ApiError("NOT_FOUND", "Question not found", 404);
    if (!manuallyMarked(question)) throw new ApiError("VALIDATION", question.type === "choice" || question.type === "mcq" ? "Multiple-choice questions are marked automatically." : "This question is marked automatically.", 400);
    const attempt: ExamAttempt | undefined = store.examAttempts.get(enrollment.id);
    if (!attempt?.receipt) throw new ApiError("CONFLICT", "Answers can be marked after the candidate submits.", 409);
    if (!candidateLeaves(paper, attempt).some((leaf) => leaf.index === index)) throw new ApiError("NOT_FOUND", "This candidate did not get this question.", 404);
    if (store.resultReleases.has(enrollment.id)) throw new ApiError("CONFLICT", "This result was released to the candidate. Reopen it before changing marks.", 409);
    const max = manualMax(question);
    const { comment = "", version } = req.body ?? {};
    let { points } = req.body ?? {};
    // Rubric marking: points per criterion (each within its own maximum) add up to the mark.
    let criteria: Record<string, number> | undefined;
    if (req.body?.criteria !== undefined) {
      const given = req.body.criteria;
      if (!question.criteria?.length || !given || typeof given !== "object" || Array.isArray(given)) throw new ApiError("VALIDATION", "This question has no rubric criteria.", 400);
      criteria = {};
      for (const c of question.criteria) {
        const value = given[c.id] ?? 0;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > c.points || round(value) !== value) {
          throw new ApiError("VALIDATION", `Give "${c.label}" from 0 to ${c.points} points.`, 400);
        }
        criteria[c.id] = value;
      }
      if (Object.keys(given).some((id) => !question.criteria!.some((c) => c.id === id))) throw new ApiError("VALIDATION", "Unknown rubric criterion.", 400);
      const sum = round(Object.values(criteria).reduce((a, b) => a + b, 0));
      if (points !== undefined && points !== sum) throw new ApiError("VALIDATION", "The points must equal the criteria's total.", 400);
      points = sum;
    }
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
    const mark: ResultMark = { points, comment: comment.trim(), markerId: ctx.userId, markedAt: Date.now(), version: version + 1, ...(criteria ? { criteria } : {}) };
    marks[index] = mark;
    store.resultMarks.set(enrollment.id, marks);
    const { criteria: _criteria, ...row } = mark;
    store.recordAnswerMark({ orgId: exam.orgId, examId: exam.id, enrollmentId: enrollment.id, attemptId: attempt.id, questionIndex: index, ...row });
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
