import { createHash } from "node:crypto";
import type { Express, Request } from "express";
import type { AppConfig } from "./config.js";
import { ApiError, type Store } from "./store.js";
import { evidenceServices, validateSnapshot } from "./evidence.js";
import { attemptWritable, paperLeaves, recordAnswerChange, sectionAt, sectionOpen, type ExamAttempt } from "./assessment.js";
import type { HandwrittenQuestion } from "./questions/model.js";

/**
 * Handwritten answers (question type `handwritten`): the candidate's paired phone photographs the
 * answer sheet and uploads it here (phone routes under /api/v1/sessions/{id}/…, the phone's device
 * credential, like phone snapshots). Photos are stored encrypted in the evidence storage; the answer
 * is the list of photo ids, saved with a new answer version and answer-chain entry like any answer.
 * The laptop shows how many photos arrived; markers see the photos in Results.
 */
export const SHEET_MAX_BYTES = 1_500_000;
const SHEET_GAP_MS = 2_000;

type MediaRow = NonNullable<ReturnType<Store["media"]["get"]>> & { purpose?: string; receivedAt?: string; sheet?: { enrollmentId: string; question: number } };
const imagesOf = (stored: string | undefined): string[] => { try { return stored ? JSON.parse(stored).images ?? [] : []; } catch { return []; } };

/** Handwritten questions the candidate has reached in an open section: what the phone may photograph now. */
function openSheets(store: Store, attempt: ExamAttempt) {
  const paper = store.assessments.get(store.sessions.get(attempt.sessionId)?.examId ?? "");
  const leaves = paperLeaves(paper);
  const now = Date.now();
  if (!attemptWritable(store, attempt, now)) return [];
  return attempt.order.flatMap((index, number) => {
    const q = leaves[index]?.question;
    if (q?.type !== "handwritten" || number > (attempt.reached ?? 0)) return [];
    if (attempt.layout && (sectionAt(attempt, number) !== (attempt.current ?? 0) || !sectionOpen(store, attempt, paper, sectionAt(attempt, number), now, true))) return [];
    return [{ number, index, max: (q as HandwrittenQuestion).maxImages ?? 4, images: imagesOf(attempt.answers[index]).length, prompt: q.prompt }];
  });
}

export function installAnswerSheets(app: Express, store: Store, cfg: AppConfig) {
  const last = new Map<string, number>();
  function phone(req: Request) {
    const secret = /^Bearer (\S+)$/.exec(String(req.headers.authorization))?.[1];
    const id = req.headers["x-device-credential-id"];
    if (!secret || typeof id !== "string") throw new ApiError("AUTH_DENIED", "phone authentication required", 401);
    const sessionId = String(req.params.id);
    if (!store.authenticateDevice(sessionId, id, secret, "phone")) throw new ApiError("AUTH_DENIED", "invalid phone credential", 401);
    const session = store.sessions.get(sessionId)!;
    const attempt = store.examAttempts.get(session.enrollmentId);
    return { id, session, attempt: attempt?.sessionId === session.id ? attempt : undefined };
  }

  /** The handwritten questions the phone may photograph now (a read). */
  app.get("/api/v1/sessions/:id/answer-sheets", (req, res, next) => {
    try {
      const { attempt } = phone(req);
      res.json({ items: attempt ? openSheets(store, attempt).map(({ number, max, images, prompt }) => ({ number, max_images: max, images, prompt })) : [] });
    } catch (error) { next(error); }
  });

  /** Upload one photo of the answer sheet for question `number` (or remove one with `remove`). */
  app.post("/api/v1/sessions/:id/answer-sheets", async (req, res, next) => {
    try {
      const { id, session, attempt } = phone(req);
      if (!attempt) throw new ApiError("CONFLICT", "The exam has not started.", 409);
      const number = req.body?.number;
      const sheet = typeof number === "number" ? openSheets(store, attempt).find((s) => s.number === number) : undefined;
      if (!sheet) throw new ApiError("CONFLICT", "That question is not open for answer sheets now.", 409);
      const current = imagesOf(attempt.answers[sheet.index]);
      if (typeof req.body?.remove === "string") {
        if (!current.includes(req.body.remove)) throw new ApiError("NOT_FOUND", "photo not found", 404);
        const images = current.filter((x) => x !== req.body.remove);
        if (images.length) attempt.answers[sheet.index] = JSON.stringify({ images }); else delete attempt.answers[sheet.index];
        recordAnswerChange(store, attempt, attempt.enrollmentId, sheet.index);
        res.json({ number, images: images.length, version: attempt.version });
        return;
      }
      if (current.length >= sheet.max) throw new ApiError("QUOTA", `This question takes at most ${sheet.max} photos. Remove one first.`, 409);
      const now = Date.now();
      if (now - (last.get(id) ?? 0) < SHEET_GAP_MS) throw new ApiError("QUOTA", "Send at most one photo every two seconds.", 429);
      const { storage, quotas } = evidenceServices(cfg, store);
      if (!storage) throw new ApiError("UNAVAILABLE", "private evidence storage is not configured", 503);
      const { blob, hash } = await validateSnapshot(req.body, SHEET_MAX_BYTES);
      quotas.check(session.orgId, blob.length);
      const receipt = store.presignUpload(session.id, "image/jpeg", blob.length, hash, "answer_sheet");
      try { await storage.put(receipt.asset_id, blob); }
      catch (error) {
        store.media.delete(receipt.asset_id);
        if (error instanceof ApiError) throw error;
        throw new ApiError("UNAVAILABLE", "answer sheet storage is unavailable; retry later", 503);
      }
      const asset = store.verifyMedia(receipt.asset_id, true, hash, true) as MediaRow;
      asset.purpose = "answer_sheet";
      asset.receivedAt = new Date(now).toISOString();
      asset.sheet = { enrollmentId: attempt.enrollmentId, question: sheet.index };
      quotas.add(session.orgId, blob.length);
      last.set(id, now);
      attempt.answers[sheet.index] = JSON.stringify({ images: [...current, asset.id] });
      recordAnswerChange(store, attempt, attempt.enrollmentId, sheet.index);
      store.audit.push({ orgId: session.orgId, action: "phone.answer_sheet", payload: { session_id: session.id, asset_id: asset.id, question: sheet.index } });
      res.status(201).json({ asset_id: asset.id, number, images: current.length + 1, version: attempt.version });
    } catch (error) { next(error); }
  });

  /** A photo of an answer sheet, for marking (results.mark on the exam; every view is audited). */
  app.get("/api/v1/exams/:id/results/:enrollmentId/sheets/:assetId", async (req, res, next) => {
    try {
      const ctx = req.staff!;
      const exam = store.exams.get(String(req.params.id));
      if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
      store.assertOrg(ctx, exam.orgId);
      store.requireOnExam(ctx, "results.mark", exam.id);
      const asset = store.media.get(String(req.params.assetId)) as MediaRow | undefined;
      if (!asset || asset.status !== "verified" || asset.purpose !== "answer_sheet" || asset.sheet?.enrollmentId !== req.params.enrollmentId
        || store.sessions.get(asset.sessionId)?.examId !== exam.id) throw new ApiError("NOT_FOUND", "answer sheet not found", 404);
      const { storage } = evidenceServices(cfg, store);
      if (!storage) throw new ApiError("UNAVAILABLE", "private evidence storage is not configured", 503);
      let blob: Buffer;
      try { blob = await storage.get(asset.id, SHEET_MAX_BYTES); } catch { throw new ApiError("UNAVAILABLE", "the answer sheet could not be read", 503); }
      if (createHash("sha256").update(blob).digest("hex") !== asset.sha256) throw new ApiError("UNAVAILABLE", "answer sheet digest mismatch", 503);
      store.auditAccess({ orgId: exam.orgId, actorId: ctx.userId, action: "answer_sheet.viewed", payload: { asset_id: asset.id, exam_id: exam.id, enrollment_id: asset.sheet.enrollmentId } });
      res.setHeader("cache-control", "private, no-store");
      res.type("image/jpeg").send(blob);
    } catch (error) { next(error); }
  });
}

export { imagesOf as answerSheetImages };
