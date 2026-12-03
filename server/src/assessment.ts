import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { ApiError, enrollmentErasedError, HEARTBEAT_TIMEOUT_MS, type Store } from "./store.js";
import { requireDesktop } from "./desktop.js";
import { redeemHandoff } from "./candidate-login.js";
import { describeIssues } from "./validation.js";
import { answerEntryHash, answerGenesis, answerValueHash, computeReceipt, walkAnswerChain, type AnswerRevision } from "./integrity.js";
import { listAnswerRevisions } from "./db/persist.js";
import { releasedResult } from "./results.js";
import { EXAM_WINDOW_SIGNALS, noteExamWindowSignal, pageReportOwed, parseExamWindowExtra, type ExamWindowSignal } from "./signals.js";
import { checkPassedSince, requireRescan, rescanSteps, textFingerprint, waiveRecheck } from "./prechecks.js";
import { raiseReviewItem } from "./triage.js";
import { noteSupervision, supervisionLapsedAt } from "./supervision.js";
import { AnswerError, flatten, parseAnswer, planAttempt, viewQuestion, type Keyer, type Leaf } from "./questions/paper.js";
import { autoScored, isV2, manuallyMarked, questionMax, type LeafQuestion, type PaperV2 } from "./questions/model.js";
import { scoreLeaf } from "./questions/paper.js";
import { validatePaperV2 } from "./paper-schema.js";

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
/** Marks available for a question (default 1; coding and SQL questions add up their tests). */
export const questionPoints = (question: LeafQuestion | { points?: number }) => "type" in question ? questionMax(question as LeafQuestion) : question.points ?? 1;
const paperSchema = z.object({
  durationMinutes: z.number().int().min(1).max(480),
  instructions: z.string().trim().max(4000),
  restrictClipboard: z.boolean(),
  questions: z.array(questionSchema).min(1).max(60),
}).strict();
/** A saved paper: version 1 (flat choice/written questions) or schemaVersion 2 (sections, every question type). */
export type Assessment = (z.infer<typeof paperSchema> | PaperV2) & { version: number };
/** Every answerable question of a paper in paper order (a v1 paper's leaf index is its question index). */
export const paperLeaves = (paper: Assessment | undefined): Leaf[] => paper ? flatten(paper).leaves : [];
/** Per-attempt keyed hash (server secret + attempt id) for v2 shuffles, pools and option ids. */
export const attemptKey = (store: Store, attempt: Pick<ExamAttempt, "id" | "sessionId">): Keyer =>
  (label) => hash(store, "paper-key", (attempt.id ?? attempt.sessionId) + ":" + label);
/** A section's state in a v2 attempt. `creditedAt`: the attempt's credited time when it started. */
export type SectionState = { startedAt?: number; creditedAt?: number; closedAt?: number; closed?: "submitted" | "time_limit" };
export type CandidateAccess = {
  codeHash: string; codeExpires: number; browserHash?: string; browserExpires?: number; csrf?: string; deviceId?: string;
  /**
   * One-time exam-page handoff minted by a laptop the candidate signed in on (candidate-login.ts):
   * the app passes it to its embedded page, which redeems it at /candidate/join instead of a code.
   * Bound to that laptop's device credential; valid for 60 seconds.
   */
  handoffHash?: string; handoffExpires?: number; handoffDevice?: string;
};
export type ExamAttempt = {
  /** Attempt identity bound into the answer chain and receipt. Absent on attempts started before #77. */
  id?: string;
  enrollmentId: string; sessionId: string; startedAt: number; deadline: number;
  version: number; answers: Record<string, string>; order: number[];
  /** Head and length of the per-attempt answer hash chain (answer_revision). */
  chain?: { head: string; length: number };
  receipt?: {
    /** `removed`: staff removed the candidate (KICK); the answers saved until then were finalized. */
    id: string; at: number; reason: "submitted" | "time_limit" | "session_ended" | "exam_closed" | "removed";
    /** base64url HMAC-SHA256 over the canonical submission (see integrity.ts). */
    digest?: string; keyId?: string; chainHead?: string;
  };
  signals: { hidden: number; fullscreen_left: number; clipboard_blocked: number };
  lastSignal: Partial<Record<"hidden" | "fullscreen_left" | "clipboard_blocked", number>>;
  /** Time not charged to the candidate (staff pause, device or server unavailable). Included in deadline. */
  creditedMs?: number;
  /**
   * An interruption in progress; its time is credited when it ends. A device hold
   * (`device_offline`, `device_interrupted`) is credited automatically only when it is
   * server-confirmed (`confirmed`); otherwise its time waits for staff approval (`pendingCredits`).
   * `reviewAt` / `capAt`: when the staff queue item for a long unconfirmed device hold / a hold
   * past the extension cap was raised. `offline`: the laptop was offline for this whole stretch of
   * another hold (staff pause, phone, re-scan, supervision), whose time then counts like offline
   * time (#121 J1); a hold is split where the laptop goes offline or comes back.
   */
  hold?: { since: number; reason: ClockStopReason; confirmed?: boolean; reviewAt?: number; capAt?: number; offline?: boolean;
    /** `device_interrupted`: staff denied the time up to here while it was in progress (#131); only later time counts. */
    deniedUntil?: number;
    /** `device_interrupted` confirmed by a server outage: only up to here, the end of the reconnect window (#144 C2). */
    confirmedUntil?: number;
    /** A device hold confirmed by a gateway-wide drop: confirmed while the drop lasts, then for the reconnect window (#148). */
    drop?: boolean };
  /**
   * The laptop's loss of connectivity, tracked apart from the top hold (#121 J1): a phone gate or a
   * staff pause may pre-empt `device_offline`, but its time is still offline time, credited only when
   * `confirmed` (gateway-wide outage, #124, or part of a server outage) or approved by staff, and the re-scan
   * threshold runs from `since`. `reviewAt`: when the staff queue item was raised.
   */
  offline?: { since: number; confirmed?: boolean; reviewAt?: number;
    /** Staff denied this outage up to here while it was in progress (#131): only later offline time counts. */
    deniedUntil?: number;
    /** Confirmed by a server outage: only up to here, the end of the reconnect window (#144 C2). */
    confirmedUntil?: number;
    /**
     * Confirmed from here on (#146 item 2): the gateway drop's start, or when the server went down.
     * The laptop's offline time before it is the candidate's own (signals.ts splits LAPTOP_DISCONNECTED there).
     */
    confirmedFrom?: number;
    /** The outage stopped being confirmed here (end of the reconnect window): its review counts from then (#144 C2). */
    reviewFrom?: number;
    /**
     * Confirmed by a gateway-wide drop (#124): confirmed while the drop lasts. Once it is over, a laptop
     * still offline is confirmed only for the reconnect window (`confirmedUntil`), then reviewed (#148).
     */
    drop?: boolean };
  lastAccruedAt?: number;
  adjustments?: { from: number; to: number; creditedMs: number; reason: ClockStopReason; capReached: boolean; pendingMs?: number; approvedBy?: string }[];
  /** Unconfirmed offline or interrupted time that is added back only when staff approve it (#118, #121). */
  pendingCredits?: { from: number; to: number; ms: number; reason: ClockStopReason }[];
  /**
   * Conditions that keep the paper locked (and the clock stopped, credited) until they clear (#118):
   * the phone was lost or unpaired while the policy requires it, or a long outage requires a fresh
   * room scan and placement check. Value: when the condition started.
   */
  gates?: Partial<Record<GateReason, number>>;
  /** Gates staff overrode; the phone gate is not set again until the phone is back (#118). */
  gateWaived?: Partial<Record<GateReason, number>>;
  /** Highest question number served to the candidate: questions open in order, one ahead at most (#118). */
  reached?: number;
  /** schemaVersion 2 papers: where each section's questions sit in `order`, each section's state, and the current one. */
  layout?: { start: number; count: number }[];
  sections?: SectionState[];
  current?: number;
};
export type GateReason = "phone_lost" | "rescan_required";
export type ClockStopReason = "paused_by_staff" | "device_offline" | "device_interrupted" | "server_unavailable" | "supervision_lost" | GateReason;

/** Saves received this long after the deadline (server time) still count. */
export const ANSWER_GRACE_MS = 5_000;
/** Default limit on time added back for pauses and outages. Policy: max_clock_extension_minutes. */
export const DEFAULT_CLOCK_EXTENSION_MINUTES = 30;
/**
 * A gap this long between clock checks across a restart, or between two durable worker ticks
 * without one (a stalled database, #144 C3), means the server was unavailable.
 */
export const OUTAGE_GAP_MS = 10_000;
/**
 * After a server outage, a laptop still offline (or interrupted) is counted as part of the outage
 * only this long after the server is back (#144 C2): laptops reconnect with a full-jitter backoff
 * capped at 30 s (agent/remote.py), so a working laptop retries at least four times in the window.
 * Past it the outage is the candidate's own: unconfirmed, held for staff approval and reviewed as
 * usual, unless a gateway-wide drop (MASS_OUTAGE) still confirms it.
 */
export const RECONNECT_WINDOW_MS = 120_000;
/** An unconfirmed outage (or unconfirmed outages adding up to) this long puts an item in the staff queue. */
export const HOLD_REVIEW_AFTER_MS = 60_000;
/**
 * A device outage is server-confirmed (credited without asking) only on server-side evidence (#124):
 * the server's own outage (a gap in its durable heartbeat, see accrueClock), or an ingress or
 * gateway-wide drop: at least this many started candidates, and this share of them, offline at
 * the same time across the whole organisation or the whole server. One exam's candidates are never
 * the scope: a few colluding candidates in a small exam could otherwise pull their cables together
 * and have the time credited. Below the floor every outage is reviewed per session.
 */
export const MASS_OUTAGE = { minSessions: 20, fraction: 0.5 } as const;
/** Default for policy `rescan_after_offline_seconds`. */
export const DEFAULT_RESCAN_AFTER_OFFLINE_S = 120;
const seenAttempts = new WeakSet<ExamAttempt>();
export const DEFAULT_WARNING = "Your invigilator has sent you a warning. Please follow the exam rules.";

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

function policyNumber(store: Store, examId: string, key: string, fallback: number, max: number) {
  const exam = store.exams.get(examId);
  const body = store.policies.get(exam?.policyId || "")?.body as Record<string, unknown> | undefined;
  const nested = body?.capabilities as Record<string, unknown> | undefined;
  const value = body?.[key] ?? nested?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : fallback;
}

/** Limit on time added back for pauses and outages (policy `max_clock_extension_minutes`). */
export function extensionCapMs(store: Store, examId: string) {
  return policyNumber(store, examId, "max_clock_extension_minutes", DEFAULT_CLOCK_EXTENSION_MINUTES, 240) * 60_000;
}

/** An outage at least this long requires a fresh room scan and placement check (policy `rescan_after_offline_seconds`, 0 = never). */
export function rescanAfterMs(store: Store, examId: string) {
  return policyNumber(store, examId, "rescan_after_offline_seconds", DEFAULT_RESCAN_AFTER_OFFLINE_S, 86_400) * 1000;
}

type SessionRow = NonNullable<ReturnType<Store["sessions"]["get"]>>;
const isEnded = (s: SessionRow | undefined) => s?.desired === "ENDED" || s?.observed === "ENDED";
const isBlocked = (s: SessionRow | undefined) => s?.desired === "BLOCKED" || s?.observed === "BLOCKED";
const inExamNow = (s: SessionRow | undefined) => s?.desired === "IN_EXAM" && s?.observed === "IN_EXAM";

function interruption(store: Store, attempt: ExamAttempt, now = Date.now()): ClockStopReason | undefined {
  const session = store.sessions.get(attempt.sessionId);
  // Coverage is noted before any other hold decides (#131): the supervision grace then runs from
  // the last covered moment, also when that was during a pause, an outage or a gate.
  if (session) noteSupervision(store, session.id, now);
  if (!session || isEnded(session) || isBlocked(session)) return undefined;
  if (session.desired === "PAUSED" || session.observed === "PAUSED") return "paused_by_staff";
  if (attempt.gates?.phone_lost !== undefined) return "phone_lost";
  if (attempt.gates?.rescan_required !== undefined) return "rescan_required";
  if (session.connectivity !== "online") return "device_offline";
  if (session.observed === "DEGRADED") return "device_interrupted";
  // Live coverage gone for longer than the grace period (supervision.ts): stop the clock, credit the time.
  if (supervisionLapsedAt(store, session.id, attempt.startedAt, now) !== undefined) return "supervision_lost";
  return undefined;
}

/**
 * Holds the laptop's own state decides (#118, #121): offline, or interrupted (DEGRADED, reported by
 * the laptop itself). Either can be caused on purpose, so their time is credited automatically only
 * when the server confirms it (a gateway-wide drop, #124, or part of a server outage);
 * otherwise it waits for staff approval through POST /sessions/:id/exam-clock.
 */
const DEVICE_HOLDS = new Set<ClockStopReason>(["device_offline", "device_interrupted"]);
const isDeviceHold = (reason: ClockStopReason | undefined) => reason !== undefined && DEVICE_HOLDS.has(reason);

/**
 * Credit a closed hold without asking anyone: everything but a device hold the server did not
 * confirm. That includes `supervision_lost` (#117): missing live coverage is a server-side
 * condition the candidate cannot cause, so its time comes back automatically (up to the cap).
 */
function automaticCredit(attempt: ExamAttempt, hold: NonNullable<ExamAttempt["hold"]>) {
  if (hold.confirmed === true) return true;
  // Offline time under any hold is credited only when the outage is confirmed (or approved).
  if (hold.reason === "device_offline" || hold.offline) return attempt.offline?.confirmed === true;
  return hold.reason !== "device_interrupted";
}
/** The kind of time a hold stands for when it waits for staff approval. */
const pendingReason = (hold: NonNullable<ExamAttempt["hold"]>): ClockStopReason => hold.offline ? "device_offline" : hold.reason;

function roomLeft(store: Store, attempt: ExamAttempt) {
  const session = store.sessions.get(attempt.sessionId);
  return Math.max(0, extensionCapMs(store, session?.examId || "") - (attempt.creditedMs || 0));
}

/** The hold stands for laptop offline time (a device_offline hold, or another hold while the laptop is offline). */
const offlineHold = (hold: NonNullable<ExamAttempt["hold"]>) => hold.reason === "device_offline" || !!hold.offline;

/**
 * Where a hold's time starts to count (#131): staff who deny device time still in progress deny it
 * up to that moment (`deniedUntil`), so only what comes after can be credited or wait for approval.
 */
function holdFrom(attempt: ExamAttempt, hold: NonNullable<ExamAttempt["hold"]>) {
  const denied = hold.reason === "device_interrupted" ? hold.deniedUntil : offlineHold(hold) ? attempt.offline?.deniedUntil : undefined;
  return denied === undefined ? hold.since : Math.max(hold.since, denied);
}

function openCredit(store: Store, attempt: ExamAttempt, now: number) {
  if (!attempt.hold) return 0;
  return Math.min(Math.max(0, now - holdFrom(attempt, attempt.hold)), roomLeft(store, attempt));
}

/**
 * Deadline including credited time and any interruption still in progress. While a hold is open
 * its time counts provisionally (up to the cap), so nobody is auto-submitted while interrupted; an
 * unconfirmed outage loses that time again when it ends unless staff approve it.
 */
export function effectiveDeadline(store: Store, attempt: ExamAttempt, now = Date.now()) {
  return attempt.deadline + openCredit(store, attempt, now);
}

const pendingTotal = (attempt: ExamAttempt) => (attempt.pendingCredits ?? []).reduce((sum, row) => sum + row.ms, 0);

function closeHold(store: Store, attempt: ExamAttempt, now: number, opts: { finalizing?: boolean } = {}) {
  const hold = attempt.hold;
  if (!hold) return;
  const session = store.sessions.get(attempt.sessionId);
  // Time staff already denied while it was in progress never comes back (#131).
  const from = holdFrom(attempt, hold);
  const span = Math.max(0, now - from);
  const automatic = automaticCredit(attempt, hold);
  const credit = automatic ? openCredit(store, attempt, now) : 0;
  attempt.hold = undefined;
  attempt.creditedMs = (attempt.creditedMs || 0) + credit;
  attempt.deadline += credit;
  const capReached = automatic && credit < span;
  const pendingMs = automatic ? 0 : span;
  if (pendingMs > 0) (attempt.pendingCredits ??= []).push({ from, to: now, ms: pendingMs, reason: pendingReason(hold) });
  (attempt.adjustments ??= []).push({ from: hold.since, to: now, creditedMs: credit, reason: hold.reason, capReached, ...(pendingMs ? { pendingMs } : {}) });
  if (!session) return;
  store.recordServerEvent(session.id, "EXAM_CLOCK_ADJUSTED", {
    reason: hold.reason, stopped_at: hold.since, resumed_at: now, credited_ms: credit,
    total_credited_ms: attempt.creditedMs, cap_reached: capReached, deadline: attempt.deadline,
    ...(pendingMs ? { pending_approval_ms: pendingMs } : {}), ...(hold.offline ? { laptop_offline: true } : {}),
  }, now);
  if (opts.finalizing) return;
  // Repeated short unconfirmed outages add up: staff see them once they reach a minute.
  if (pendingMs > 0 && pendingTotal(attempt) >= HOLD_REVIEW_AFTER_MS) {
    raiseDeviceReview(store, session, attempt, now);
  }
}

/** The laptop is back online: a long outage, measured from the loss of connectivity, needs a fresh room scan. */
function endOffline(store: Store, attempt: ExamAttempt, now: number) {
  const offline = attempt.offline;
  attempt.offline = undefined;
  const session = store.sessions.get(attempt.sessionId);
  if (!offline || !session) return;
  const span = Math.max(0, now - offline.since);
  // A long outage: the room and the phone's placement are checked again before the paper reopens.
  const rescanAfter = rescanAfterMs(store, session.examId);
  if (rescanAfter > 0 && span >= rescanAfter && attempt.gates?.rescan_required === undefined) {
    const steps = requireRescan(store, session, now);
    if (steps.length) {
      (attempt.gates ??= {}).rescan_required = now;
      store.recordServerEvent(session.id, "EXAM_RESCAN_REQUIRED", { offline_ms: span, steps }, now);
    }
  }
}

/** Laptop offline (whatever hold is on top) or interrupted: the device conditions a gateway-wide outage confirms. */
const deviceDown = (attempt: ExamAttempt) => attempt.offline !== undefined || isDeviceHold(attempt.hold?.reason);
const deviceConfirmed = (attempt: ExamAttempt) =>
  (attempt.offline === undefined || attempt.offline.confirmed === true) && (!isDeviceHold(attempt.hold?.reason) || attempt.hold!.confirmed === true);

/** Started candidates in a gateway-drop scope (the whole server, or one organisation) and those down now. */
type DropScope = { active: number; down: ExamAttempt[]; start?: number | null };

/** Every gateway-drop scope at once: the whole server and each organisation. Must not mutate. */
function dropScopes(store: Store) {
  const server: DropScope = { active: 0, down: [] };
  const orgs = new Map<string, DropScope>();
  for (const attempt of store.examAttempts.values()) {
    const session = store.sessions.get(attempt.sessionId);
    if (attempt.receipt || !session || isEnded(session) || isBlocked(session)) continue;
    const down = deviceDown(attempt);
    let org = orgs.get(session.orgId);
    if (!org) orgs.set(session.orgId, org = { active: 0, down: [] });
    for (const scope of [server, org]) {
      scope.active += 1;
      if (down) scope.down.push(attempt);
    }
  }
  return { server, orgs };
}

/**
 * When the gateway-wide drop in this scope began, or undefined when there is none (#147 item 2): at
 * least MASS_OUTAGE of the scope down now whose outages started together, within one heartbeat
 * timeout (HEARTBEAT_TIMEOUT_MS: the laptops a drop takes down are seen to go offline one by one, over
 * up to one timeout). Individual outages minutes apart are never a drop, however many add up. The
 * drop starts at the first outage of the earliest such group. Must not mutate (cached on the scope).
 */
function dropBegan(scope: DropScope | undefined): number | undefined {
  if (!scope) return undefined;
  if (scope.start !== undefined) return scope.start ?? undefined;
  scope.start = null;
  const needed = Math.max(MASS_OUTAGE.minSessions, Math.ceil(MASS_OUTAGE.fraction * scope.active));
  if (scope.down.length < needed) return undefined;
  const sinces = scope.down.map(downSince).sort((a, b) => a - b);
  for (let last = needed - 1; last < sinces.length; last++) {
    if (sinces[last] - sinces[last - needed + 1] <= HEARTBEAT_TIMEOUT_MS) return scope.start = sinces[last - needed + 1];
  }
  return undefined;
}

/**
 * Device conditions (laptop offline under any hold, or interrupted: #121) are server-confirmed on a
 * gateway-wide drop (MASS_OUTAGE, #124): many of the started candidates of the whole server, or of
 * the session's organisation, offline or interrupted together (that started together, #147). The
 * confirmation lasts while the drop does (`drop`, #148): see endGatewayDrops.
 */
function confirmGatewayOutage(store: Store, orgId: string, now: number) {
  const { server, orgs } = dropScopes(store);
  const org = orgs.get(orgId);
  const scope = dropBegan(server) !== undefined ? server : dropBegan(org) !== undefined ? org : undefined;
  if (!scope) return;
  const dropStart = dropBegan(scope)!;
  for (const attempt of scope.down) {
    if (deviceConfirmed(attempt)) continue;
    // A candidate's own earlier outage is not the gateway's: the stretch before the drop stays pending
    // staff approval (the hold is split at the drop); only the time from the drop on is confirmed.
    const hold = attempt.hold;
    if (hold && (isDeviceHold(hold.reason) || offlineHold(hold)) && hold.since < dropStart) splitHold(store, attempt, dropStart);
    if (attempt.offline) {
      attempt.offline.confirmed = true;
      attempt.offline.drop = true;
      delete attempt.offline.confirmedUntil;
      attempt.offline.confirmedFrom = Math.max(attempt.offline.since, dropStart);
    }
    if (isDeviceHold(attempt.hold?.reason)) { attempt.hold!.confirmed = true; attempt.hold!.drop = true; delete attempt.hold!.confirmedUntil; }
    const reason = attempt.offline ? "device_offline" : attempt.hold!.reason;
    // #146 item 4: the session timeline reaches staff and the candidate's export, so a server-wide drop
    // records no counts (they would cover other organisations' candidates); an org drop records its own.
    store.recordServerEvent(attempt.sessionId, "EXAM_OUTAGE_CONFIRMED", { reason,
      ...(scope === org ? { offline: scope.down.length, active: scope.active } : {}),
      scope: scope === server ? "server" : "org", since: Math.max(downSince(attempt), dropStart) }, now);
  }
}

/**
 * A gateway-wide drop's confirmation lasts while the drop does (#148): re-checked on every worker
 * tick. Once neither the server nor the attempt's organisation still has a drop (judged as in
 * confirmGatewayOutage), a laptop still offline or interrupted gets the reconnect window, as after
 * a server outage (#144 C2): it is confirmed up to `confirmedUntil`, after which endReconnectWindow
 * ends the confirmation (EXAM_RECONNECT_WINDOW_ENDED) and the rest is the candidate's own, held for
 * staff approval and reviewed as usual.
 */
function endGatewayDrops(store: Store, now: number) {
  for (const attempt of dropsEnded(store)) {
    const offline = attempt.offline?.drop ? attempt.offline : undefined;
    const hold = attempt.hold?.drop ? attempt.hold : undefined;
    const until = now + RECONNECT_WINDOW_MS;
    if (offline) {
      delete offline.drop;
      if (offline.confirmed) offline.confirmedUntil = until;
    }
    if (hold) {
      delete hold.drop;
      // An offline hold follows the laptop's outage (endReconnectWindow); an interruption has its own window.
      if (hold.reason === "device_interrupted" && hold.confirmed) hold.confirmedUntil = until;
    }
  }
}

/** Attempts confirmed by a gateway-wide drop that is now over (#148). Must not mutate. */
function dropsEnded(store: Store): ExamAttempt[] {
  let scopes: ReturnType<typeof dropScopes> | undefined;
  const out: ExamAttempt[] = [];
  for (const attempt of store.examAttempts.values()) {
    if (attempt.receipt || (!attempt.offline?.drop && !attempt.hold?.drop)) continue;
    scopes ??= dropScopes(store);
    const orgId = store.sessions.get(attempt.sessionId)?.orgId;
    if (dropBegan(scopes.server) !== undefined || (orgId !== undefined && dropBegan(scopes.orgs.get(orgId)) !== undefined)) continue;
    out.push(attempt);
  }
  return out;
}

/** True when a gateway-wide drop that confirmed outages is over (worker tickDue, #148). Must not mutate. */
export const gatewayDropEnded = (store: Store) => dropsEnded(store).length > 0;

/** When the device condition a gateway-wide drop confirms began: the loss of connectivity, else the device hold. */
const downSince = (attempt: ExamAttempt) => attempt.offline?.since ?? attempt.hold!.since;

/**
 * Close the open hold at `at` (credited or left pending by its own rule) and reopen it from there,
 * so the time on each side is settled by its own rule (#144: a gateway drop or the end of the
 * reconnect window falls inside a hold). The reopened hold is unconfirmed.
 */
function splitHold(store: Store, attempt: ExamAttempt, at: number) {
  const hold = attempt.hold!;
  closeHold(store, attempt, at);
  attempt.hold = { since: at, reason: hold.reason, ...(hold.capAt !== undefined ? { capAt: hold.capAt } : {}),
    ...(hold.offline ? { offline: true } : {}), ...(hold.deniedUntil !== undefined && hold.deniedUntil > at ? { deniedUntil: hold.deniedUntil } : {}) };
}

/** The reconnect window after a server outage has ended for the laptop's outage or its interruption (#144 C2). Must not mutate. */
const windowEnded = (attempt: ExamAttempt, now: number) =>
  (attempt.offline?.confirmedUntil !== undefined && now >= attempt.offline.confirmedUntil)
  || (attempt.hold?.reason === "device_interrupted" && attempt.hold.confirmedUntil !== undefined && now >= attempt.hold.confirmedUntil);

/**
 * Past the reconnect window (#144 C2) a laptop still offline or interrupted is no longer part of
 * the server's outage: the time up to the window's end is credited, the rest waits for staff
 * approval and is reviewed as usual, unless a gateway-wide drop still confirms it.
 */
function endReconnectWindow(store: Store, attempt: ExamAttempt, now: number) {
  let ended = false;
  const offline = attempt.offline;
  if (offline?.confirmedUntil !== undefined && now >= offline.confirmedUntil) {
    const at = offline.confirmedUntil;
    const hold = attempt.hold;
    // Settle the hold while the outage is still confirmed, then reopen it unconfirmed.
    if (hold && offlineHold(hold)) {
      if (hold.since < at) splitHold(store, attempt, at);
      else if (hold.reason === "device_offline") delete hold.confirmed;
    }
    delete offline.confirmed;
    offline.reviewFrom = at;
    delete offline.confirmedUntil;
    delete offline.confirmedFrom;
    ended = true;
  }
  const hold = attempt.hold;
  if (hold?.reason === "device_interrupted" && hold.confirmedUntil !== undefined && now >= hold.confirmedUntil) {
    const at = hold.confirmedUntil;
    if (hold.since < at) splitHold(store, attempt, at);
    else { delete hold.confirmed; delete hold.confirmedUntil; }
    ended = true;
  }
  if (ended) {
    store.recordServerEvent(attempt.sessionId, "EXAM_RECONNECT_WINDOW_ENDED", { window_ms: RECONNECT_WINDOW_MS }, now);
    confirmGatewayOutage(store, store.sessions.get(attempt.sessionId)?.orgId ?? "", now);
  }
}

const phonePaired = (store: Store, session: SessionRow) =>
  [...store.devices.values()].some((d) => d.kind === "phone" && !d.revoked && d.enrollmentId === session.enrollmentId);
const phoneUnpaired = (store: Store, session: SessionRow) =>
  !phonePaired(store, session) && [...store.devices.values()].some((d) => d.kind === "phone" && d.revoked && d.enrollmentId === session.enrollmentId);

/** Which gates should be set or cleared now. Must not mutate. */
function gateChanges(store: Store, attempt: ExamAttempt) {
  const session = store.sessions.get(attempt.sessionId);
  const out: { set: GateReason[]; clear: GateReason[] } = { set: [], clear: [] };
  if (!session || attempt.receipt || isEnded(session) || isBlocked(session)) return out;
  const phoneSince = attempt.gates?.phone_lost;
  if (phoneSince === undefined) {
    // Losing or unpairing the phone in the exam, when the policy requires it, locks the paper
    // (unless staff overrode the gate for this loss).
    if (attempt.gateWaived?.phone_lost === undefined && inExamNow(session) && store.capturePolicy(session.examId).phoneEvidence
        && (session.phoneLost || phoneUnpaired(store, session))) out.set.push("phone_lost");
  } else if (phonePaired(store, session) && !session.phoneLost && (session.placementAcceptedAt ?? 0) > phoneSince) {
    // Back once a phone is paired and polling again and staff accepted its placement again.
    out.clear.push("phone_lost");
  }
  const rescanSince = attempt.gates?.rescan_required;
  if (rescanSince !== undefined && rescanSteps(store, session.examId).every((step) => checkPassedSince(session, step, rescanSince))) {
    out.clear.push("rescan_required");
  }
  return out;
}

function applyGates(store: Store, attempt: ExamAttempt, now: number) {
  // A staff override lasts until the phone is back; losing it again after that locks the paper again.
  const session = store.sessions.get(attempt.sessionId);
  if (attempt.gateWaived?.phone_lost !== undefined && session && phonePaired(store, session) && !session.phoneLost) delete attempt.gateWaived.phone_lost;
  const { set, clear } = gateChanges(store, attempt);
  for (const reason of set) {
    (attempt.gates ??= {})[reason] = now;
    store.recordServerEvent(attempt.sessionId, "EXAM_GATE_SET", { reason }, now);
  }
  for (const reason of clear) releaseGate(store, attempt, reason, now);
}

function releaseGate(store: Store, attempt: ExamAttempt, reason: GateReason, now: number, by?: string, note?: string) {
  const since = attempt.gates?.[reason];
  if (since === undefined) return false;
  delete attempt.gates![reason];
  store.recordServerEvent(attempt.sessionId, "EXAM_GATE_CLEARED", { reason, since, ...(by ? { by } : {}), ...(note ? { note } : {}) }, now);
  return true;
}

/**
 * Stop and restart the exam clock as the session is paused, interrupted or restored.
 * `stalledSince` (worker only, #144 C3): the last durable tick before a gap of at least
 * OUTAGE_GAP_MS with none (a stalled database, no restart); the gap is the server's outage.
 */
export function accrueClock(store: Store, attempt: ExamAttempt, now = Date.now(), stalledSince?: number) {
  if (attempt.receipt) return;
  /** The hold that was open when the server went down (its cap review carries over if it resumes). */
  let interrupted: { reason: ClockStopReason; capAt?: number } | undefined;
  const restarted = !seenAttempts.has(attempt);
  // A stall not yet credited (#147 item 1): whoever checks the clock first after it (a worker tick, due
  // work or not, or an API or gateway mutation) credits it in that same write, so a failed write
  // rolls the credit back with it and no check accrues past an uncredited gap.
  const durable = store.lastDurableAt;
  const stall = stalledSince ?? (durable !== undefined && now - durable >= OUTAGE_GAP_MS ? durable : undefined);
  // First check of an attempt that was running when this process started (#154 item 2): the restart
  // dropped its laptop, whether or not the restart was long enough to count as a server outage.
  const acrossRestart = store.restartedAt !== undefined && attempt.lastAccruedAt !== undefined && attempt.lastAccruedAt < store.restartedAt;
  let serverOutage = false;
  if (restarted || stall !== undefined) {
    seenAttempts.add(attempt);
    // First check after a restart: the gap since the last durable check was server downtime.
    // The outage starts when the server was last known alive (its durable heartbeat),
    // not at the last clock check, which may be much older on an idle healthy server.
    // After a stall it starts at the last durable tick (or this attempt's last check, if later): the
    // stall is judged by its own length, so the tail of one a check already credited (that check's
    // write waited out the rest of the stall) is credited too, however short.
    const lastAlive = Math.max(attempt.lastAccruedAt ?? 0, (restarted ? store.serverAliveAt : stall) ?? 0);
    if (attempt.lastAccruedAt !== undefined && (restarted ? now - lastAlive > OUTAGE_GAP_MS : now - stall! >= OUTAGE_GAP_MS && now > lastAlive)) {
      serverOutage = true;
      // A hold open when the server went down (a pause, an outage, a gate) ends there (#131): from
      // then on the time is the server's own outage, credited automatically whatever the hold was.
      if (attempt.hold && attempt.hold.reason !== "server_unavailable") {
        interrupted = { reason: attempt.hold.reason, ...(attempt.hold.capAt !== undefined ? { capAt: attempt.hold.capAt } : {}) };
        closeHold(store, attempt, Math.max(lastAlive, attempt.hold.since));
      }
      if (!attempt.hold) {
        attempt.hold = { since: lastAlive, reason: "server_unavailable" };
        store.recordServerEvent(attempt.sessionId, "EXAM_CLOCK_STOPPED", { reason: "server_unavailable", stopped_at: lastAlive }, now);
      }
      // A laptop that was offline when the server went down and is still offline now: from here on its
      // outage is part of the server's own (as for one that went offline during it), so it is confirmed,
      // for the reconnect window only (#144 C2). The time before the server went down was settled above
      // by the rule of the hold it was under. An outage a gateway-wide drop confirmed stays confirmed.
      if (attempt.offline && (!attempt.offline.confirmed || attempt.offline.confirmedUntil !== undefined)) {
        if (!attempt.offline.confirmed) attempt.offline.confirmedFrom = Math.max(attempt.offline.since, lastAlive);
        attempt.offline.confirmed = true;
        attempt.offline.confirmedUntil = Math.max(attempt.offline.confirmedUntil ?? 0, now + RECONNECT_WINDOW_MS);
      }
    }
  }
  // A restart too short to be a server outage (under OUTAGE_GAP_MS, #154 item 2) has no downtime to
  // credit, but a laptop already offline is still offline when the server comes back: from the restart
  // on it is treated as above, for the reconnect window. The time before the restart stays under the
  // rule of its hold (split here). Laptops the restart itself took offline are confirmed below.
  if (acrossRestart && !serverOutage && attempt.offline && (!attempt.offline.confirmed || attempt.offline.confirmedUntil !== undefined)) {
    const offline = attempt.offline;
    if (!offline.confirmed) {
      const hold = attempt.hold;
      if (hold && offlineHold(hold) && hold.since < now) splitHold(store, attempt, now);
      offline.confirmedFrom = Math.max(offline.since, now);
    }
    offline.confirmed = true;
    offline.confirmedUntil = Math.max(offline.confirmedUntil ?? 0, now + RECONNECT_WINDOW_MS);
    if (attempt.hold?.reason === "device_offline") attempt.hold.confirmed = true;
  }
  endReconnectWindow(store, attempt, now);
  applyGates(store, attempt, now);
  const offlineNow = laptopOffline(store, attempt);
  let reason = interruption(store, attempt, now);
  let closed: ClockStopReason | undefined;
  let carried: { capAt?: number } = {};
  // A hold ends when its reason changes, and a non-device hold is split where the laptop goes
  // offline or comes back, so each stretch is credited by its own rule (#121 J1).
  if (attempt.hold && (attempt.hold.reason !== reason || splitDue(attempt, offlineNow))) {
    closed = attempt.hold.reason;
    if (closed === reason && attempt.hold.capAt !== undefined) carried = { capAt: attempt.hold.capAt };
    closeHold(store, attempt, now);
  }
  // The laptop's connectivity, tracked apart from the top hold (#121 J1).
  let newlyDown = false;
  /** The laptop's outage that ends in this check (it is back), if any. */
  let backFrom: ExamAttempt["offline"];
  if (offlineNow && !attempt.offline) {
    // Still offline when the server comes back (or taken offline by the restart itself, #154 item 2):
    // part of the server's own outage, for the reconnect window.
    attempt.offline = { since: attempt.hold?.reason === "device_offline" ? attempt.hold.since : now,
      ...(closed === "server_unavailable" || acrossRestart ? { confirmed: true, confirmedUntil: now + RECONNECT_WINDOW_MS } : {}) };
    if (attempt.offline.confirmed) attempt.offline.confirmedFrom = attempt.offline.since;
    newlyDown = true;
  } else if (!offlineNow && attempt.offline) {
    backFrom = attempt.offline;
    endOffline(store, attempt, now);
  }
  // A hold that just closed or an outage that just ended (re-scan gate) may change the reason.
  reason = interruption(store, attempt, now);
  if (reason && !attempt.hold) {
    const continuing = closed === reason;
    // The hold the server's outage interrupted resumes: its cap review is not raised twice.
    if (interrupted?.reason === reason && interrupted.capAt !== undefined) carried = { capAt: interrupted.capAt };
    // A laptop still interrupted when the server comes back is part of the server's own outage too.
    attempt.hold = { since: now, reason, ...carried,
      ...(reason === "device_offline" && attempt.offline?.confirmed ? { confirmed: true } : {}),
      ...(reason === "device_interrupted" ? reconnectConfirmation(closed, backFrom, now) : {}),
      ...(!isDeviceHold(reason) && offlineNow ? { offline: true } : {}) };
    if (!continuing) store.recordServerEvent(attempt.sessionId, "EXAM_CLOCK_STOPPED", { reason, stopped_at: now }, now);
    if (isDeviceHold(reason) && !continuing) newlyDown = true;
  }
  // Offline (under any hold) or interrupted: confirmed only by a gateway-wide drop (#124).
  if (newlyDown) confirmGatewayOutage(store, store.sessions.get(attempt.sessionId)?.orgId ?? "", now);
  attempt.lastAccruedAt = now;
}

/**
 * How far a `device_interrupted` hold opened now is server-confirmed. Still interrupted when the server
 * comes back: for the reconnect window (#144 C2). Back from an outage the server confirmed (its own
 * outage or restart, or a gateway-wide drop) and DEGRADED until resumed (#154 item 2): the reconnect is
 * part of that outage, so the interruption inherits its confirmation, for the same reconnect window
 * (`confirmedUntil`), or while the drop lasts (`drop`, then endGatewayDrops gives it the window).
 * An outage confirmed only by staff approval passes nothing on. Must not mutate.
 */
function reconnectConfirmation(closed: ClockStopReason | undefined, back: ExamAttempt["offline"], now: number):
  { confirmed?: true; confirmedUntil?: number; drop?: true } {
  if (closed === "server_unavailable") return { confirmed: true, confirmedUntil: now + RECONNECT_WINDOW_MS };
  if (!back?.confirmed) return {};
  if (back.drop) return { confirmed: true, drop: true };
  if (back.confirmedUntil !== undefined && now < back.confirmedUntil) return { confirmed: true, confirmedUntil: back.confirmedUntil };
  return {};
}

/** The laptop is offline while the candidate's exam is still running. */
function laptopOffline(store: Store, attempt: ExamAttempt) {
  const session = store.sessions.get(attempt.sessionId);
  return !!session && !isEnded(session) && !isBlocked(session) && session.connectivity !== "online";
}

/** A non-device hold whose offline part no longer matches the laptop. Must not mutate. */
const splitDue = (attempt: ExamAttempt, offlineNow: boolean) =>
  !!attempt.hold && !isDeviceHold(attempt.hold.reason) && attempt.hold.reason !== "server_unavailable" && !!attempt.hold.offline !== offlineNow;

/**
 * Holds that wait for a person (staff pause, phone back, re-scan) or for the server's own live
 * coverage (`supervision_lost`, #121: the candidate did not cause it): never auto-submitted on
 * time while they last, and past the cap they raise a CLOCK_HOLD_REVIEW item.
 */
const STAFF_HOLDS = new Set<ClockStopReason>(["paused_by_staff", "phone_lost", "rescan_required", "supervision_lost"]);
const isStaffHold = (attempt: ExamAttempt) => !!attempt.hold && STAFF_HOLDS.has(attempt.hold.reason);

/** Queue items the clock owes staff now: a long unconfirmed device hold, a staff hold past the cap. Must not mutate. */
function reviewsDue(store: Store, attempt: ExamAttempt, now: number) {
  const hold = attempt.hold;
  const out: ("offline" | "interrupted" | "cap")[] = [];
  // Laptop offline, whatever hold is on top (#121 J1).
  const offline = unconfirmedOffline(attempt);
  if (offline && offline.reviewAt === undefined && now - (offline.reviewFrom ?? offline.since) >= HOLD_REVIEW_AFTER_MS) out.push("offline");
  const interrupted = unconfirmedInterruption(attempt);
  if (interrupted && interrupted.reviewAt === undefined && now - interrupted.since >= HOLD_REVIEW_AFTER_MS) out.push("interrupted");
  if (hold && STAFF_HOLDS.has(hold.reason) && hold.capAt === undefined && now - hold.since >= roomLeft(store, attempt)) out.push("cap");
  return out;
}

/** Laptop offline time still in progress that nobody confirmed or approved. */
const unconfirmedOffline = (attempt: ExamAttempt) =>
  attempt.offline && !attempt.offline.confirmed && !(attempt.hold?.reason === "device_offline" && attempt.hold.confirmed) ? attempt.offline : undefined;
/** A self-reported interruption in progress that nobody confirmed or approved. */
const unconfirmedInterruption = (attempt: ExamAttempt) =>
  attempt.hold?.reason === "device_interrupted" && !attempt.hold.confirmed ? attempt.hold : undefined;

/**
 * Unconfirmed device time waiting for staff, as the queue item's facts (#125: the console words the
 * durations, never the reason text): laptop offline time (under any hold, #121 J1) and self-reported
 * interruptions, each pending plus in progress. At least one of the two is always present.
 */
function clockReviewFacts(attempt: ExamAttempt, now: number): { offlineMs?: number; interruptedMs?: number } {
  const pending = (kind: ClockStopReason) => (attempt.pendingCredits ?? []).reduce((sum, row) => sum + (row.reason === kind ? row.ms : 0), 0);
  const offline = unconfirmedOffline(attempt);
  const interrupted = unconfirmedInterruption(attempt);
  const hold = attempt.hold;
  const interruptedMs = pending("device_interrupted") + (interrupted ? Math.max(0, now - holdFrom(attempt, interrupted)) : 0);
  // Offline time in progress is the open hold's (#131): earlier stretches of the same outage, under a
  // hold that already ended (a device hold pre-empted by a pause or a gate), are in pendingCredits.
  const offlineOpen = offline && hold && offlineHold(hold) ? Math.max(0, now - holdFrom(attempt, hold)) : 0;
  // Everything else pending is offline time (pendingReason maps any hold with the laptop offline to it).
  const offlineMs = pendingTotal(attempt) - pending("device_interrupted") + offlineOpen;
  // Both keys are always sent (undefined clears a kind an earlier raise of the same open item reported).
  return { offlineMs: offlineMs > 0 || interruptedMs <= 0 ? offlineMs : undefined, interruptedMs: interruptedMs > 0 ? interruptedMs : undefined };
}

/** Constant reason text (#125): durations travel as facts. Worded for the kind of device time waiting (#121). */
function clockReviewReason(facts: { offlineMs?: number; interruptedMs?: number }) {
  const what = facts.interruptedMs && facts.offlineMs ? "Laptop offline or interrupted"
    : facts.interruptedMs ? "Laptop reported itself interrupted" : "Laptop offline";
  return `${what} with no wider outage: the time is added back only if you approve it`;
}

/** Raise (or refresh) the item for unconfirmed offline or interrupted time, with numeric facts the console renders. */
function raiseDeviceReview(store: Store, session: SessionRow, attempt: ExamAttempt, now: number) {
  const facts = clockReviewFacts(attempt, now);
  raiseReviewItem(store, session, "CLOCK_HOLD_REVIEW", clockReviewReason(facts), "medium", now, facts);
}

function capReviewReason(store: Store, attempt: ExamAttempt, examId: string) {
  const cap = Math.round(extensionCapMs(store, examId) / 60_000);
  if (attempt.hold?.reason === "supervision_lost") {
    return `Live supervision lost past the ${cap}-minute time-back limit: the paper stays locked, the candidate is not submitted automatically and no more time is added back. Restore supervision on the live desk, or end the exam`;
  }
  return `Paused past the ${cap}-minute time-back limit: the paper stays locked and no more time is added back. Resume or end the exam`;
}

function raiseReviews(store: Store, attempt: ExamAttempt, now: number) {
  const session = store.sessions.get(attempt.sessionId);
  if (!session) return;
  for (const due of reviewsDue(store, attempt, now)) {
    if (due === "offline" || due === "interrupted") {
      if (due === "offline") attempt.offline!.reviewAt = now;
      else attempt.hold!.reviewAt = now;
      raiseDeviceReview(store, session, attempt, now);
    } else {
      attempt.hold!.capAt = now;
      // Facts for the console (#125): which hold, since when, and the limit. `holdReason` lets it word
      // lost supervision (#121) apart from a staff pause.
      raiseReviewItem(store, session, "CLOCK_HOLD_REVIEW", capReviewReason(store, attempt, session.examId), "high", now,
        { pausedSince: attempt.hold!.since, capMs: extensionCapMs(store, session.examId), holdReason: attempt.hold!.reason });
    }
  }
}

/** Why the attempt should be finalized now, if it should. Must not mutate. */
function finalizeReason(store: Store, attempt: ExamAttempt, now: number): NonNullable<ExamAttempt["receipt"]>["reason"] | undefined {
  const session = store.sessions.get(attempt.sessionId);
  if (isBlocked(session)) return "removed";
  // A paused attempt is never submitted on time while staff hold it: they resume or end it.
  const held = isStaffHold(attempt);
  if (!held && now >= effectiveDeadline(store, attempt, now) + ANSWER_GRACE_MS) return "time_limit";
  if (isEnded(session)) return "session_ended";
  return undefined;
}

/** True when the exam clock would start or stop if checked now (a worker tick is due). */
export function clockDue(store: Store, attempt: ExamAttempt, now = Date.now()) {
  if (attempt.receipt) return false;
  if (!seenAttempts.has(attempt)) return true;
  if (windowEnded(attempt, now)) return true;
  const gates = gateChanges(store, attempt);
  if (gates.set.length || gates.clear.length) return true;
  const offlineNow = laptopOffline(store, attempt);
  return (attempt.hold?.reason) !== interruption(store, attempt, now) || splitDue(attempt, offlineNow) || !!attempt.offline !== offlineNow;
}

/** True when settling this attempt now would change anything (worker tickDue). Must not mutate. */
export function settleDue(store: Store, attempt: ExamAttempt, now = Date.now()) {
  if (attempt.receipt) return false;
  return clockDue(store, attempt, now) || reviewsDue(store, attempt, now).length > 0 || finalizeReason(store, attempt, now) !== undefined
    || sectionsDue(store, attempt, now).length > 0;
}

const receiptInput = (store: Store, attempt: ExamAttempt, submittedAt: number) => {
  const session = store.sessions.get(attempt.sessionId);
  return { attemptId: attempt.id ?? attempt.sessionId, enrollmentId: attempt.enrollmentId, examId: session?.examId ?? "",
    answers: attempt.answers, chainHead: attempt.chain?.head ?? answerGenesis(attempt.id ?? attempt.sessionId), submittedAt };
};

function finalize(store: Store, attempt: ExamAttempt, reason: NonNullable<ExamAttempt["receipt"]>["reason"], now = Date.now()) {
  if (attempt.receipt) return attempt.receipt;
  // An interruption still open is closed first, so its credit (or pending approval) is on record.
  if (attempt.hold) closeHold(store, attempt, Math.max(now, attempt.hold.since), { finalizing: true });
  const at = Date.now();
  const input = receiptInput(store, attempt, at);
  const signed = computeReceipt(store.keyring, input)!;
  // `id` stays a random reference shown to the candidate; `digest` binds the content.
  attempt.receipt = { id: randomUUID(), at, reason, digest: signed.digest, keyId: signed.keyId, chainHead: input.chainHead };
  // A removed candidate's session stays BLOCKED (what staff decided); every other receipt ends it.
  if (reason !== "removed") store.endSubmittedSession(attempt.sessionId, attempt.receipt.id);
  return attempt.receipt;
}

/** A saved answer changed: bump the attempt version and append it to the answer hash chain. */
export function recordAnswerChange(store: Store, attempt: ExamAttempt, enrollmentId: string, index: number) {
  attempt.version++;
  if (attempt.chain && attempt.id) {
    const enrollment = store.enrollments.get(enrollmentId)!;
    const fields = { orgId: enrollment.orgId, examId: enrollment.examId, enrollmentId, attemptId: attempt.id, questionIndex: index,
      version: attempt.chain.length + 1, recordedAt: Date.now(), valueSha256: answerValueHash(attempt.answers[index]), prevHash: attempt.chain.head };
    const revision: AnswerRevision = { ...fields, entryHash: answerEntryHash(fields) };
    store.recordAnswerRevision(revision);
    attempt.chain = { head: revision.entryHash, length: revision.version };
  }
}

/** Whether the attempt takes answers now (the paper is open, no hold or gate): the phone's answer-sheet check. Must not mutate. */
export function attemptWritable(store: Store, attempt: ExamAttempt, now = Date.now()) {
  const session = store.sessions.get(attempt.sessionId);
  return !attempt.receipt && inExamNow(session) && !attempt.hold && !attempt.gates?.phone_lost && !attempt.gates?.rescan_required
    && now < effectiveDeadline(store, attempt, now) + ANSWER_GRACE_MS;
}

// ---------------------------------------------------------------- sections (schemaVersion 2)

const paperOf = (store: Store, attempt: ExamAttempt) => store.assessments.get(store.sessions.get(attempt.sessionId)?.examId ?? "");

/**
 * A timed section's deadline: when it started plus its limit plus the time credited to the attempt
 * since then (pauses, confirmed outages) and any hold still open, exactly as the exam deadline moves.
 */
export function sectionDeadline(store: Store, attempt: ExamAttempt, paper: Assessment | PaperV2 | undefined, s: number, now = Date.now()): number | undefined {
  if (!paper || !isV2(paper)) return undefined;
  const limit = paper.sections[s]?.timeLimitMinutes;
  const state = attempt.sections?.[s];
  if (!limit || state?.startedAt === undefined) return undefined;
  return state.startedAt + limit * 60_000 + ((attempt.creditedMs || 0) - (state.creditedAt || 0)) + openCredit(store, attempt, now);
}

/** The section holding answer position `number`. */
export const sectionAt = (attempt: ExamAttempt, number: number) => attempt.layout?.findIndex((l) => number >= l.start && number < l.start + l.count) ?? 0;

/**
 * Whether a section takes answers now: started, not submitted, within its own time (plus the save
 * grace when `grace`). Must not mutate.
 */
export function sectionOpen(store: Store, attempt: ExamAttempt, paper: Assessment | PaperV2 | undefined, s: number, now: number, grace = false) {
  if (!attempt.layout) return true;
  const state = attempt.sections?.[s];
  if (state?.startedAt === undefined || state.closed) return false;
  const deadline = sectionDeadline(store, attempt, paper, s, now);
  return deadline === undefined || now < deadline + (grace ? ANSWER_GRACE_MS : 0);
}

function startSection(attempt: ExamAttempt, s: number, now: number) {
  const sections = (attempt.sections ??= []);
  sections[s] ??= {};
  if (sections[s].startedAt === undefined) { sections[s].startedAt = now; sections[s].creditedAt = attempt.creditedMs || 0; }
  attempt.current = s;
  // A section's questions are released when it starts: its first question is the one ahead of what was reached.
  attempt.reached = Math.max(attempt.reached ?? 0, attempt.layout![s].start);
}

function closeSection(store: Store, attempt: ExamAttempt, s: number, why: "submitted" | "time_limit", now: number) {
  const state = (attempt.sections ??= [])[s] ??= {};
  if (state.closed) return;
  state.closed = why; state.closedAt = now;
  store.recordServerEvent(attempt.sessionId, "EXAM_SECTION_CLOSED", { section: s, reason: why }, now);
}

/** Sections whose time ran out (plus the save grace) are closed. Must not mutate. */
function sectionsDue(store: Store, attempt: ExamAttempt, now: number) {
  const paper = paperOf(store, attempt);
  if (!attempt.layout || !paper || !isV2(paper) || isStaffHold(attempt)) return [];
  return attempt.layout.flatMap((_, s) => {
    const state = attempt.sections?.[s];
    const deadline = sectionDeadline(store, attempt, paper, s, now);
    return state?.startedAt !== undefined && !state.closed && deadline !== undefined && now >= deadline + ANSWER_GRACE_MS ? [s] : [];
  });
}

/**
 * Close timed-out sections; a candidate whose current section closed moves on to the next section,
 * else back to an earlier section still open; with none left, the attempt is finalized.
 * Returns true when nothing is left to answer.
 */
function settleSections(store: Store, attempt: ExamAttempt, now: number): boolean {
  if (!attempt.layout) return false;
  for (const s of sectionsDue(store, attempt, now)) closeSection(store, attempt, s, "time_limit", now);
  return moveOffClosed(store, attempt, now);
}
function moveOffClosed(store: Store, attempt: ExamAttempt, now: number): boolean {
  const current = attempt.current ?? 0;
  if (!attempt.sections?.[current]?.closed) return false;
  const paper = paperOf(store, attempt);
  const next = attempt.layout!.findIndex((_, s) => s > current && attempt.sections?.[s]?.startedAt === undefined);
  if (next >= 0) { startSection(attempt, next, now); store.recordServerEvent(attempt.sessionId, "EXAM_SECTION_STARTED", { section: next }, now); return false; }
  const back = attempt.layout!.findIndex((_, s) => sectionOpen(store, attempt, paper, s, now));
  if (back >= 0) { attempt.current = back; return false; }
  return true;
}

/**
 * The candidate moves to section `target` (POST /candidate/section). Forward moves go one section at a
 * time and submit a no-going-back section; going back is allowed only into a section still open.
 */
export function enterSection(store: Store, attempt: ExamAttempt, target: number, now = Date.now()) {
  const paper = paperOf(store, attempt);
  if (!attempt.layout || !paper || !isV2(paper)) throw assessmentError("This paper has no sections.");
  const current = attempt.current ?? 0;
  if (!Number.isInteger(target) || target < 0 || target >= attempt.layout.length) throw assessmentError("Invalid section.", 400);
  if (target === current) return;
  if (target > current) {
    if (target !== current + 1 && attempt.sections?.[target]?.startedAt === undefined) throw assessmentError("Open the sections in order.");
    if (paper.sections[current]?.noGoingBack) closeSection(store, attempt, current, "submitted", now);
    if (attempt.sections?.[target]?.startedAt === undefined) {
      startSection(attempt, target, now);
      store.recordServerEvent(attempt.sessionId, "EXAM_SECTION_STARTED", { section: target }, now);
      return;
    }
  }
  if (!sectionOpen(store, attempt, paper, target, now)) {
    throw assessmentError(attempt.sections?.[target]?.closed === "submitted" ? "That section was submitted: you cannot go back to it." : "That section's time is over.");
  }
  attempt.current = target;
}

/** Sections as the candidate sees them (titles, counts, rules, state; instructions and deadline of the current one only). */
function sectionsView(store: Store, attempt: ExamAttempt, paper: PaperV2, now: number) {
  const current = attempt.current ?? 0;
  return attempt.layout!.map((l, s) => {
    const section = paper.sections[s];
    const state = attempt.sections?.[s];
    const deadline = sectionDeadline(store, attempt, paper, s, now);
    const status = state?.closed ? "closed" : state?.startedAt === undefined ? "not_started"
      : deadline !== undefined && now >= deadline ? "closing" : s === current ? "current" : "open";
    return { index: s, title: section.title, start: l.start, count: l.count, status,
      ...(section.timeLimitMinutes ? { timeLimitMinutes: section.timeLimitMinutes } : {}), ...(section.noGoingBack ? { noGoingBack: true } : {}),
      ...(s === current && section.instructions ? { instructions: section.instructions } : {}),
      ...(s === current && deadline !== undefined ? { deadline } : {}) };
  });
}

function settle(store: Store, attempt: ExamAttempt, now: number, stalledSince?: number) {
  if (attempt.receipt) return;
  // Staff ending an attempt they held (paused) ends it, whatever the clock says: never "time_limit".
  const held = isStaffHold(attempt);
  accrueClock(store, attempt, now, stalledSince);
  raiseReviews(store, attempt, now);
  // Timed sections (v2): close those past their time; with nothing left to answer, submit.
  if (settleSections(store, attempt, now)) { finalize(store, attempt, "time_limit", now); return; }
  // Answers already in flight at the deadline are accepted during a short server-time grace.
  let reason = finalizeReason(store, attempt, now);
  if (reason === "time_limit" && held && isEnded(store.sessions.get(attempt.sessionId))) reason = "session_ended";
  if (reason) finalize(store, attempt, reason, now);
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
    receipts.push(finalize(store, attempt, "exam_closed", now).id);
  }
  return receipts;
}

/**
 * Worker tick: phone supervision, exam clocks, gates, staff queue items and auto-submit.
 * `stalledSince`: the last durable tick, when this one comes at least OUTAGE_GAP_MS after it (#144 C3).
 */
export function settleAssessments(store: Store, now = Date.now(), stalledSince?: number) {
  // Phones first, so a phone found lost in this tick locks its candidate's paper in the same tick.
  store.sweepPhones(now);
  for (const attempt of store.examAttempts.values()) settle(store, attempt, now, stalledSince);
  endGatewayDrops(store, now);
}

export type ClockAction = "approve_credit" | "deny_credit" | "release_phone" | "release_rescan";

/**
 * Staff decisions on an attempt's clock (#118): approve or deny unconfirmed offline or interrupted time, or
 * override a gate (phone back, re-scan done). The caller checks permission and audits.
 */
export function decideClock(store: Store, attempt: ExamAttempt, action: ClockAction, by: string, now = Date.now(), note?: string) {
  /** Staff's reason for the decision, on the timeline event (never in the access log, #142). */
  const noted = note ? { note } : {};
  if (attempt.receipt) throw assessmentError("This attempt is already submitted.");
  accrueClock(store, attempt, now);
  if (action === "approve_credit" || action === "deny_credit") {
    const pending = attempt.pendingCredits ?? [];
    // Still in progress: laptop offline (whatever hold is on top) and a self-reported interruption.
    const offline = unconfirmedOffline(attempt);
    const interrupted = unconfirmedInterruption(attempt);
    const open = offline ?? interrupted;
    if (!pending.length && !open) throw assessmentError("There is no offline or interrupted time waiting for a decision.");
    // What the decision is about: one kind of device time, or "device_offline" for a mix.
    const kinds = new Set<ClockStopReason>([...pending.map((row) => row.reason),
      ...(offline ? ["device_offline" as const] : []), ...(interrupted ? ["device_interrupted" as const] : [])]);
    const reason: ClockStopReason = kinds.size === 1 ? [...kinds][0] : "device_offline";
    const ms = pendingTotal(attempt);
    if (action === "approve_credit") {
      const credit = Math.min(ms, roomLeft(store, attempt));
      if (pending.length) {
        attempt.creditedMs = (attempt.creditedMs || 0) + credit;
        attempt.deadline += credit;
        (attempt.adjustments ??= []).push({ from: pending[0].from, to: pending.at(-1)!.to, creditedMs: credit, reason, capReached: credit < ms, approvedBy: by });
      }
      // An outage still in progress is credited when it ends, like a confirmed one.
      if (offline) {
        offline.confirmed = true;
        delete offline.confirmedUntil;
        delete offline.drop;
        if (attempt.hold?.reason === "device_offline") attempt.hold.confirmed = true;
      }
      if (interrupted) { interrupted.confirmed = true; delete interrupted.confirmedUntil; delete interrupted.drop; }
      store.recordServerEvent(attempt.sessionId, "EXAM_CLOCK_ADJUSTED", { reason, approved_by: by, credited_ms: credit,
        total_credited_ms: attempt.creditedMs, cap_reached: credit < ms, deadline: attempt.deadline, ...(open ? { open_hold_since: open.since } : {}), ...noted }, now);
    } else {
      store.recordServerEvent(attempt.sessionId, "EXAM_CLOCK_CREDIT_DENIED", { denied_by: by, pending_ms: ms, ...(open ? { open_hold_since: open.since } : {}), ...noted }, now);
      // Denying an outage still in progress denies it up to now (#131): that part is never credited
      // or raised again when it ends; only time after the decision can still be.
      if (offline) { offline.reviewAt ??= now; offline.deniedUntil = now; }
      if (interrupted) { interrupted.reviewAt ??= now; interrupted.deniedUntil = now; }
    }
    attempt.pendingCredits = [];
    return { pending_ms: ms };
  }
  const reason: GateReason = action === "release_phone" ? "phone_lost" : "rescan_required";
  if (!releaseGate(store, attempt, reason, now, by, note)) {
    throw assessmentError(reason === "phone_lost" ? "The paper is not waiting for the phone." : "The paper is not waiting for a re-scan.");
  }
  (attempt.gateWaived ??= {})[reason] = now;
  // The re-scan steps staff waived count as approved, so a later pause and resume is not refused.
  const session = store.sessions.get(attempt.sessionId);
  if (reason === "rescan_required" && session) waiveRecheck(store, session, rescanSteps(store, session.examId), by, now);
  accrueClock(store, attempt, now);
  return { released: reason };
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
  const attempt: ExamAttempt = {
    id, chain: { head: answerGenesis(id), length: 0 },
    enrollmentId: session.enrollmentId, sessionId, startedAt, deadline: startedAt + paper.durationMinutes * 60_000,
    version: 0, answers: {}, order: [],
    signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {},
  };
  if (isV2(paper)) {
    // Pools, question order and option order come from the server secret and this attempt's id.
    const plan = planAttempt(paper, attemptKey(store, attempt));
    attempt.order = plan.order;
    attempt.layout = plan.layout;
    attempt.sections = [];
    startSection(attempt, 0, startedAt);
    attempt.reached = 0;
  } else attempt.order = shuffledIndexes(store, session.enrollmentId, paper.questions.length);
  store.examAttempts.set(session.enrollmentId, attempt);
}

/** Highest question number the candidate may already have seen: served or answered. */
function reachedOf(attempt: ExamAttempt) {
  const answered = attempt.order.reduce((max, id, number) => attempt.answers[id] ? Math.max(max, number) : max, 0);
  return Math.max(attempt.reached ?? 0, answered);
}

function viewAttempt(store: Store, enrollmentId: string, requested: number | undefined, covered: (sessionId: string) => boolean, open = false) {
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
  const staffPaused = session?.desired === "PAUSED" || session?.observed === "PAUSED";
  const gate = attempt?.gates?.phone_lost !== undefined ? "phone_lost" : attempt?.gates?.rescan_required !== undefined ? "rescan_required" : undefined;
  const live = ended ? "ended"
    : session?.desired === "BLOCKED" || session?.observed === "BLOCKED" ? "blocked"
    : staffPaused || (attempt && !attempt.receipt && gate) ? "paused"
    // Coverage gates the start. A started attempt keeps going through a coverage gap until the
    // supervision grace runs out; then the clock stops (supervision_lost) until coverage returns.
    : readyToOpen && (attempt ? supervisionLapsedAt(store, session.id, attempt.startedAt, now) !== undefined : !covered(session.id)) ? "awaiting_supervision"
    : readyToOpen && attempt ? "active"
    : session?.desired === "IN_EXAM" ? "reconnecting"
    : session?.connectivity === "online" ? "waiting" : "setup";
  // A hold that is never auto-submitted (staff pause, phone, re-scan, lost supervision) keeps its own
  // state past the time-back limit: the candidate is not "closing" while nobody submits them (#121).
  const state = attempt?.receipt ? "submitted" : attempt && ended ? "finalizing"
    : attempt && now >= deadline! && !isStaffHold(attempt) ? "closing" : live;
  const v2 = isV2(paper) && !!attempt?.layout;
  // v2: only the current section's questions are served. A read for a question elsewhere (the section
  // moved on by itself, or a stale page) gets the current section's first question; a write is refused.
  let number = requested ?? (v2 ? attempt!.layout![attempt!.current ?? 0].start : 0);
  if (v2 && attempt && sectionAt(attempt, number) !== (attempt.current ?? 0)) {
    if (open) throw assessmentError("That question is in another section.");
    number = attempt.layout![attempt.current ?? 0].start;
  }
  const sectionClosing = v2 && !!attempt && !attempt.receipt && !sectionOpen(store, attempt, paper, attempt.current ?? 0, now);
  // Grace covers saves in flight at the deadline from a candidate who was still allowed to
  // write: the session must still be supervised, in exam and connected, exactly as when active.
  const graceOpen = !!attempt && !attempt.receipt && !ended && live === "active" && !attempt.hold
    && deadline !== undefined && now >= deadline && now < deadline + ANSWER_GRACE_MS;
  // Questions open in order (#118): the next one at most, so the paper cannot be fetched ahead of time.
  // Only a write (`open`: POST /candidate/open, an answer save) opens a new question and records how
  // far the candidate got, inside the checkpoint; a read serves questions already reached, so a
  // rolled-back batch or a restart never forgets one the candidate has seen (#121 J3). In the
  // post-deadline grace nothing new opens: only questions already reached take a save (#131).
  if (attempt && (state === "active" || graceOpen) && number > reachedOf(attempt) + (open && state === "active" ? 1 : 0)) {
    throw assessmentError(open ? "Open the questions in order with Next question." : "Open this question with Next question.");
  }
  if (open && state === "active" && attempt && number > (attempt.reached ?? 0)) attempt.reached = number;
  const questionIndex = attempt?.order[number];
  const leaves = paperLeaves(paper);
  const question = questionIndex === undefined ? undefined : leaves[questionIndex]?.question;
  const answer = questionIndex === undefined ? "" : attempt?.answers[questionIndex] || "";
  const options = !v2 && question?.type === "choice"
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
  return {
    enrollment, exam, paper, attempt, state, number, graceOpen,
    payload: {
      state, title: exam.title, instructions: paper.instructions, durationMinutes: paper.durationMinutes,
      sessionId: session?.id, serverTime: now, deadline, version: attempt?.version,
      clockStopped: !!attempt && !attempt.receipt && (!!attempt.hold || !!interruption(store, attempt, now)),
      creditedMinutes: attempt ? Math.floor(((attempt.creditedMs || 0) + (deadline! - attempt.deadline)) / 60_000) : 0,
      // The truth about time back (#118): at most this much in total, and offline time only when confirmed or approved.
      clockCapMinutes: Math.round(extensionCapMs(store, exam.id) / 60_000),
      clockCapReached: !!attempt && !attempt.receipt && !!attempt.hold && openCredit(store, attempt, now) >= roomLeft(store, attempt) && now > attempt.hold.since,
      pendingCreditMinutes: attempt ? Math.floor(((attempt.pendingCredits ?? []).reduce((sum, row) => sum + row.ms, 0)) / 60_000) : 0,
      ...(state === "paused" ? { pauseReason: staffPaused ? "staff" : gate } : {}),
      // Active again, the server waits for the page to say where it stands (#139 G4): it reports on this poll.
      ...(state === "active" && session && pageReportOwed(session) ? { reportState: true } : {}),
      warnings,
      total: attempt ? attempt.order.length : leaves.length, completed: attempt?.order.flatMap((id, index) => attempt.answers[id] ? [index] : []) || [],
      receipt: attempt?.receipt, restrictClipboard: paper.restrictClipboard,
      ...(v2 && attempt && isV2(paper) ? { schemaVersion: 2, section: attempt.current ?? 0, sections: sectionsView(store, attempt, paper, now),
        ...(sectionClosing ? { sectionClosing: true } : {}) } : {}),
      question: state === "active" && question && attempt && !sectionClosing
        ? v2 ? { number, ...viewQuestion(leaves[questionIndex!], { key: attemptKey(store, attempt), flat: flatten(paper), stored: attempt.answers[questionIndex!] }) }
        : { number, type: question.type, prompt: question.prompt, options,
          answer: question.type === "choice" && answer ? choiceId(store, enrollmentId, questionIndex!, Number(answer)) : answer }
        : undefined,
    },
  };
}

export function installAssessments(app: Express, store: Store, cfg: AppConfig, staff: (req: Request) => NonNullable<Request["staff"]>, covered: (sessionId: string) => boolean) {
  const assessmentView = (enrollmentId: string, number?: number, open = false) => viewAttempt(store, enrollmentId, number, covered, open);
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
        version: paper.version, questionCount: paperLeaves(paper).length, questions: [] } : null, locked: exam.status !== "DRAFT", redacted: true });
      return;
    }
    store.require(ctx, "paper.read"); // full paper with correct answers: recent step-up required
    store.auditAccess({ orgId: exam.orgId, actorId: ctx.userId, action: "assessment.viewed", payload: { examId: exam.id } }); // read route (#122)
    res.json({ assessment: paper || null, locked: exam.status !== "DRAFT" });
  }));
  app.put("/api/v1/exams/:id/assessment", handle((req, res) => {
    const { ctx, exam } = adminExam(req);
    if (!ctx.permissions.has("paper.read")) store.require(ctx, "paper.read");
    if (exam.status !== "DRAFT") throw assessmentError("The paper locks when enrollment opens.");
    const version = store.assessments.get(exam.id)?.version ?? 0;
    if (req.get("If-Match") !== String(version)) throw assessmentError("The paper changed. Reload before saving.");
    let assessment: Assessment;
    if (req.body && typeof req.body === "object" && ("schemaVersion" in req.body || "sections" in req.body)) {
      // schemaVersion 2: the contract's JSON Schema, then the shared semantic checks.
      const checked = validatePaperV2(req.body);
      if ("error" in checked) throw assessmentError(`Check the paper. ${checked.error}`, 400);
      assessment = { ...checked.paper, version: version + 1 };
    } else {
      const parsed = paperSchema.safeParse(req.body);
      if (!parsed.success) throw assessmentError(`Check duration, prompts, distinct choices and each correct answer. ${describeIssues(parsed.error)}`, 400);
      assessment = { ...parsed.data, version: version + 1 };
    }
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
    if (enrollment.erasedAt !== undefined) throw enrollmentErasedError();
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
      // Running counters kept as the events are recorded (#118): the timeline keeps only its last
      // 500 entries. Counting the timeline as well covers sessions recorded before the counters.
      const seen = { disconnected: 0, lost: 0, unpaired: 0 };
      for (const event of session.timeline || []) {
        if (event.event_type === "DISCONNECTED") seen.disconnected++;
        else if (event.event_type === "PHONE_LOST") seen.lost++;
        else if (event.event_type === "PHONE_UNPAIRED") seen.unpaired++;
      }
      const c = store.cameraSummary(session.id);
      const row = flagsFor(session.id);
      row.connection.disconnected = Math.max(seen.disconnected, c.disconnected || 0);
      row.phone.lost = Math.max(seen.lost, c.phoneLost || 0);
      row.phone.unpaired = Math.max(seen.unpaired, c.phoneUnpaired || 0);
    }
    const items = [...store.enrollments.values()].filter((row) => row.examId === exam.id).map((row) => {
      const attempt = store.examAttempts.get(row.id);
      if (attempt) settle(store, attempt, Date.now());
      // Questions scored automatically: right (full marks) or not. Coding and SQL count once graded.
      const marked = attempt?.receipt ? paperLeaves(paper).flatMap((leaf) => {
        const q = leaf.question;
        if (q.type === "choice") return [Number(attempt.answers[leaf.index] === String(q.correct))];
        if (!paper || !isV2(paper) || !attempt.order.includes(leaf.index) || !autoScored(q)) return [];
        const points = scoreLeaf(q, attempt.answers[leaf.index], 0, store.codeGrades.get(row.id)?.[leaf.index]);
        return points === null ? [] : [Number(points >= questionMax(q))];
      }) : [];
      return { id: row.id, displayName: row.displayName, sessionId: attempt?.sessionId,
        state: attempt?.receipt ? "Submitted" : attempt ? "In progress" : "Waiting",
        answered: Object.keys(attempt?.answers || {}).length, receipt: attempt?.receipt, signals: attempt?.signals,
        camera: (attempt ? flagsFor(attempt.sessionId) : emptyFlags()).camera,
        capabilities: attempt ? flagsFor(attempt.sessionId) : emptyFlags(),
        clock: attempt ? { creditedMinutes: Math.floor((attempt.creditedMs || 0) / 60_000), adjustments: attempt.adjustments?.length || 0,
          pendingMinutes: Math.floor((attempt.pendingCredits ?? []).reduce((sum, r) => sum + r.ms, 0) / 60_000),
          gates: Object.keys(attempt.gates ?? {}) } : undefined,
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
    // Written answers: v1 written questions, and v2 text answers marked by staff (long, manual short, manual math).
    const written = paperLeaves(store.assessments.get(exam.id)).flatMap(({ question: q, index }) => {
      const raw = attempt.answers[index];
      if (q.type === "written") return [{ question: index + 1, ...(prompts ? { prompt: q.prompt } : {}), answer: raw || "" }];
      if (!attempt.order.includes(index) || !["long_text", "short_text", "math"].includes(q.type) || !manuallyMarked(q)) return [];
      let text = "";
      try { text = raw ? String(JSON.parse(raw).text ?? "") : ""; } catch { /* stored by this server: always JSON */ }
      return [{ question: index + 1, ...(prompts ? { prompt: q.prompt } : {}), answer: text }];
    });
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

  // Staff decisions on a candidate's exam clock (#118): approve or deny offline time the server could
  // not confirm, or override a gate (the phone is back / the re-scan is done) so the paper reopens.
  const clockDecision = z.strictObject({ action: z.enum(["approve_credit", "deny_credit", "release_phone", "release_rescan"]), reason: z.string().trim().max(500).optional() });
  app.post("/api/v1/sessions/:id/exam-clock", handle((req, res) => {
    const ctx = staff(req);
    const session = store.sessions.get(String(req.params.id));
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, session.orgId);
    store.requireOnExam(ctx, "session.command", session.examId);
    const parsed = clockDecision.safeParse(req.body ?? {});
    if (!parsed.success) throw assessmentError(`Choose a clock action. ${describeIssues(parsed.error)}`, 400);
    const attempt = store.examAttempts.get(session.enrollmentId);
    if (!attempt || attempt.sessionId !== session.id) throw new ApiError("NOT_FOUND", "This candidate has not started the assessment.", 404);
    const note = parsed.data.reason || undefined;
    const result = decideClock(store, attempt, parsed.data.action, ctx.userId, Date.now(), note);
    // The reason is on the session timeline (exported, erased with it); the access log has its fingerprint (#142).
    store.audit.push({ orgId: session.orgId, actorId: ctx.userId, action: `exam_clock.${parsed.data.action}`,
      payload: { sessionId: session.id, ...result, ...(note ? textFingerprint("reason", note) : {}) } });
    const now = Date.now();
    res.json({ session_id: session.id, deadline: effectiveDeadline(store, attempt, now), credited_ms: attempt.creditedMs ?? 0,
      pending_ms: (attempt.pendingCredits ?? []).reduce((sum, r) => sum + r.ms, 0), gates: Object.keys(attempt.gates ?? {}) });
  }));

  app.post("/api/v1/candidate/join", handle((req, res) => {
    const desktop = requireDesktop(store, req, cfg);
    const enrollmentId = desktop.session.enrollmentId;
    const handoff = req.body?.handoff;
    let row: CandidateAccess | undefined;
    if (handoff !== undefined) {
      // The app the candidate signed in on hands its page a one-time code (candidate-login.ts).
      if (typeof handoff !== "string") throw new ApiError("AUTH_DENIED", "Your sign-in could not be confirmed. Sign in again in the Phone-Proctor app.", 401);
      if (store.enrollments.get(enrollmentId)?.erasedAt !== undefined) throw enrollmentErasedError();
      row = store.candidateAccess.get(enrollmentId);
      if (!redeemHandoff(store, row, handoff, desktop.deviceId)) {
        throw new ApiError("AUTH_DENIED", "Your sign-in could not be confirmed. Sign in again in the Phone-Proctor app.", 401);
      }
    } else {
      const code = req.body?.code;
      if (typeof code !== "string" || !/^[a-f0-9]{32}$/.test(code)) throw new ApiError("AUTH_DENIED", "The code is invalid or expired.", 401);
      const digest = hash(store, "candidate-code", code);
      if (store.enrollments.get(enrollmentId)?.erasedAt !== undefined) throw enrollmentErasedError();
      row = store.candidateAccess.get(enrollmentId);
      if (!row || !csrfMatch(row.codeHash, digest) || row.codeExpires <= Date.now()) {
        throw new ApiError("AUTH_DENIED", "The code is invalid, expired, used, or issued to a different enrollment.", 401);
      }
      row.codeExpires = 0;
    }
    if (!row) throw new ApiError("AUTH_DENIED", "The code is invalid or expired.", 401);
    const raw = enrollmentId + "." + randomBytes(32).toString("hex");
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
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 199) throw assessmentError("Invalid question number.", 400);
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
      // Honest states (#118): a removed (kicked) candidate is told so, and an attempt not yet finalized
      // is "finalizing" (the worker submits the saved answers within seconds), never "no answers".
      const session = store.sessions.get(attempt?.sessionId ?? "") ?? [...store.sessions.values()].find((row) => row.enrollmentId === enrollmentId);
      const removed = attempt?.receipt?.reason === "removed" || (!attempt?.receipt && (session?.desired === "BLOCKED" || session?.observed === "BLOCKED"));
      const state = removed ? "removed" : attempt?.receipt ? "submitted" : attempt ? "finalizing" : "ended";
      res.json({ state, title: exam?.title ?? "", instructions: "", durationMinutes: paper?.durationMinutes ?? 0,
        sessionId: attempt?.sessionId, serverTime: Date.now(), restrictClipboard: false, warnings: [],
        total: attempt?.order.length ?? paperLeaves(paper).length, completed: attempt?.receipt ? attempt.order.flatMap((id, index) => attempt.answers[id] ? [index] : []) : [],
        receipt: attempt?.receipt, result: releasedResult(store, enrollmentId) });
      return;
    }
    const number = req.query.number === undefined ? undefined : position(Number(req.query.number));
    // A released result is shown only to this candidate, and only after staff release it (#88).
    res.json({ ...assessmentView(enrollmentId, number).payload, result: releasedResult(store, enrollmentId), csrf: access.csrf });
  }));
  // Open a question (Next question): a checkpointed write that records the furthest question reached (#121 J3).
  app.post("/api/v1/candidate/open", handle((req, res) => {
    const { enrollmentId, access } = candidate(req, true);
    const number = position(req.body?.number);
    res.json({ ...assessmentView(enrollmentId, number, true).payload, result: releasedResult(store, enrollmentId), csrf: access.csrf });
  }));
  // Move to another section (v2): forward one at a time (a no-going-back section is submitted on leaving it),
  // back only into a section still open. Releases the section's questions; a checkpointed write.
  app.post("/api/v1/candidate/section", handle((req, res) => {
    const { enrollmentId, access } = candidate(req, true);
    const { attempt, state } = assessmentView(enrollmentId);
    if (!attempt || state !== "active") throw assessmentError("Answer editing is paused. Check your session status.");
    if (!attempt.layout) throw assessmentError("This paper has no sections.");
    const index = req.body?.index;
    if (typeof index !== "number" || !Number.isInteger(index)) throw assessmentError("Choose a section.", 400);
    if (req.body?.version !== attempt.version) throw assessmentError("Refresh after the last answer saves before changing section.");
    enterSection(store, attempt, index);
    const start = attempt.layout[attempt.current ?? 0].start;
    res.json({ ...assessmentView(enrollmentId, start, true).payload, result: releasedResult(store, enrollmentId), csrf: access.csrf });
  }));
  app.patch("/api/v1/candidate/answer", handle((req, res) => {
    const { enrollmentId } = candidate(req, true);
    const number = position(req.body?.number);
    const { attempt, state, paper, graceOpen } = assessmentView(enrollmentId, number, true);
    if (!attempt || (state !== "active" && !(state === "closing" && graceOpen))) throw assessmentError("Answer editing is paused. Check your session status.");
    if (req.body?.version !== attempt.version) throw assessmentError("Answers changed in another view. Refresh before editing.");
    const index = attempt.order[number];
    const leaf = paperLeaves(paper)[index];
    const question = leaf?.question;
    const input = req.body?.value;
    if (attempt.layout) {
      // v2: answers go to an open section (its own time, plus the save grace) and take the type's answer shape.
      if (!question || !sectionOpen(store, attempt, paper, sectionAt(attempt, number), Date.now(), true)) throw assessmentError("This section is closed. Your saved answers were kept.");
      let stored: string | undefined;
      try { stored = parseAnswer(leaf, input, attemptKey(store, attempt)); }
      catch (error) { if (error instanceof AnswerError) throw assessmentError(error.message, 400); throw error; }
      if (stored !== undefined) attempt.answers[index] = stored;
      else delete attempt.answers[index];
    } else {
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
    }
    recordAnswerChange(store, attempt, enrollmentId, index);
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
    // Page-side facts (#135, #136): when it happened on the page's clock, a fresh state report, a batch of brief blurs.
    const extra = parseExamWindowExtra(kind, (req.body ?? {}) as Record<string, unknown>);
    if (!extra) throw assessmentError("Malformed browser signal.", 400);
    // "visible", "fullscreen_entered" and "focus_returned" only end a period away from the page: they are not
    // counted. Focus lost to another window (#133) counts with "hidden" (the page is not what the candidate sees).
    const counted = kind === "focus_lost" ? "hidden" : kind === "hidden" || kind === "fullscreen_left" || kind === "clipboard_blocked" ? kind : undefined;
    if (counted && state === "active" && attempt && (attempt.lastSignal[counted] || 0) + 15_000 <= Date.now()) {
      attempt.signals[counted]++;
      attempt.lastSignal[counted] = Date.now();
    }
    // Every signal also feeds the triage queue (signals.ts): away beyond a grace period, grouped copy attempts.
    // A state report or a batch of brief blurs is fed in any state: signals.ts starts nothing unless the exam is live.
    if (attempt && (state === "active" || !counted)) noteExamWindowSignal(store, attempt.sessionId, kind, Date.now(), extra);
    res.status(204).end();
  }));
  // Code runs and terminals (coding.ts) authenticate candidates and read their view the same way.
  return { candidate, assessmentView };
}
export type CandidateRoutes = ReturnType<typeof installAssessments>;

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
