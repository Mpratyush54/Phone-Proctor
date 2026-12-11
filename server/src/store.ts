import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { v4 as uuid } from "uuid";
import {
  enqueuePersist,
  flushPersist,
  ping as pingPostgres,
  postgresStatus,
  upsertCommand,
  upsertEnrollment,
  upsertEvent,
  upsertExam,
  upsertOrganization,
  upsertSession,
  insertAnswerRevision,
  insertAnswerMark,
  insertResultRelease,
  insertResultWithdrawal,
} from "./db/persist.js";
import { mutationContext } from "./db/context.js";
import { trackerOf } from "./db/tracking.js";
import { Keyring } from "./keyring.js";
import type { AnswerRevision } from "./integrity.js";
import { accrueClock } from "./assessment.js";
import { assertPrechecksPassed, checksSummary, noteBeaconPlayed } from "./prechecks.js";
import { assertPhoneReady, notePhonePolled, phoneReadiness, publishPhoneReady, sweepPhoneReady } from "./phone-pairing.js";
import type { Assessment, CandidateAccess, ExamAttempt } from "./assessment.js";
import type { SessionAi, SessionRisk, TriageItem, WorkerCredentialRecord } from "./triage.js";
import { aiWorkerStatus, lockdownAssistive, noteIntegrityHint, noteLockdownEvent, notePhoneBack, noteServerSignal, phoneSensorState,
  prepareIntegrityHint, prepareLockdownEvent, type SignalState } from "./signals.js";
import { assertNetworkReady, noteNetworkLock, noteNetworkStatus, prepareNetworkStatus } from "./network.js";
import { emptyPrivacyState, type PrivacyState } from "./privacy-state.js";
import type { SessionBaselines } from "./worker-baselines.js";
import type { ClipState } from "./clips.js";
import type { CandidateCredential } from "./candidate-login.js";
import type { AnswerMarkRow, ResultMark, ResultRelease } from "./results.js";
import type { Grading } from "./questions/paper.js";
import type { CodeRunLog, SimilarityReport } from "./coding.js";

export type Role = "invigilator" | "lead_invigilator" | "exam_admin" | "reviewer" | "platform_ops";

export const ROLE_PERMS: Record<Role, string[]> = {
  invigilator: ["exam.read", "session.read", "session.live_view", "session.warn", "assignment.claim", "queue.handle", "checks.review"],
  lead_invigilator: ["exam.read", "exam.write", "session.read", "session.warn", "session.terminate", "session.live_view", "session.command", "assignment.claim", "queue.handle", "checks.review"],
  exam_admin: ["exam.read", "exam.write", "exam.end", "roster.import", "session.read", "session.command", "session.live_view", "paper.read", "evidence.hold", "submission.verify", "queue.handle", "checks.review",
    "privacy.read", "privacy.manage", "audit.read", "results.mark", "results.release", "results.export"],
  reviewer: ["exam.read", "session.read", "review.annotate", "media.read", "evidence.hold", "submission.verify", "results.mark"],
  platform_ops: ["platform.ops"],
};

export const STEP_UP_ACTIONS = new Set(["exam.end", "session.terminate", "media.read", "policy.live_change", "evidence.delete", "paper.read", "evidence.hold", "privacy.manage", "results.release"]);

/** Roles that can be assigned to an individual exam. */
export const EXAM_ROLES = ["invigilator", "lead_invigilator", "exam_admin", "reviewer"] as const;

function pepperHash(value: string, pepper: string) {
  return createHash("sha256").update(pepper + ":" + value).digest("hex");
}

/** A guardian consent reference: the institution's own record id (form number, ticket), 1-200 printable characters. */
export function guardianRef(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 200 || /[\u0000-\u001f]/.test(value)) {
    throw new ApiError("VALIDATION", "guardian_consent_ref must be 1 to 200 printable characters", 400);
  }
  return value.trim();
}

function nowPlus(ms: number) {
  return Date.now() + ms;
}

/** Retention bounds for checkpointed in-memory history. PostgreSQL is the system of record. */
export const RETENTION = {
  /** Acknowledged events kept in memory per session (dedup window and drawer history). */
  eventsPerSession: 50,
  /**
   * Compaction starts above 2 x eventsPerSession per session that sent events (#127), at least
   * eventsMin and at most eventsHigh, and aims for eventsLow. A fixed 24 000 kept ~8.5 MB of
   * events at 50 seats although only the last eventsPerSession per session are ever read.
   */
  eventsMin: 4_000,
  eventsHigh: 24_000,
  eventsLow: 16_000,
  /** Out-of-order lookahead accepted beyond the contiguous cursor. */
  maxSeqAhead: 1024,
  /**
   * Global budget for out-of-order events held behind a gap (all sessions). Beyond it an
   * out-of-order event is refused with QUOTA (agents replay in order); in-order events are
   * always accepted because they only ever shrink the backlog.
   */
  pendingEvents: 8192,
  pendingBytes: 16 * 1024 * 1024,
  /** Compaction runs at most once per this many retained rows of growth. */
  compactEvery: 1024,
  /** Serialized event payload limit. Live frames use their own message type. */
  eventPayloadBytes: 16 * 1024,
  /** Exam delta stream rows kept (all exams): streamPerSession per session, at least streamMin, at most streamHigh. */
  streamMin: 4_000,
  streamPerSession: 40,
  streamHigh: 20_000,
  rawOutbox: 1000,
  shadows: 2000,
  rejections: 1000,
  windows: 2000,
  deadLetter: 1000,
  /** Settled commands older than this are pruned (pending and the last lifecycle command stay). */
  settledCommandMs: 3600_000,
};

type EventRow = { sessionId: string; seq: number; batchId: string; hash: string; payload: unknown; orgId: string };
type CommandRow = { id: string; sessionId: string; type: string; idempotencyKey: string; status: string; result?: unknown; orgId: string; createdAt: number; body?: unknown; controlGen?: number; expectedObserved?: string };
type StreamRow = { examId: string; seq: number; payload: unknown };
type StaffSessionRow = { id: string; orgId: string; userId: string; sessionHash: string; refreshHash: string; expires: number; revoked?: boolean; replay?: boolean; stepUpUntil?: number; csrf: string; issuer?: string; subject?: string };
export type CameraFlags = { absence: number; multipleFaces: number; unavailable: number;
  screenUnavailable?: number; workspaceUnavailable?: number; connectionInterrupted?: number;
  /** Server-recorded DISCONNECTED / PHONE_LOST / PHONE_UNPAIRED totals (the timeline itself is bounded, #118). */
  disconnected?: number; phoneLost?: number; phoneUnpaired?: number };

/**
 * Derived lookup indexes. They are rebuilt whenever the underlying collection is
 * replaced (checkpoint restore, rollback, tests) or changes size unexpectedly, so
 * they never need to be checkpointed.
 */
interface Indexes {
  events?: { ref: EventRow[]; len: number; bySession: Map<string, Map<number, EventRow>>; byBatch: Map<string, EventRow>;
    /** Out-of-order rows above each session's contiguous cursor, and their serialized bytes. */
    pending: number; pendingBytes: number; sizes: WeakMap<EventRow, number> };
  /** Retained event count right after the last compaction (rate-limits compaction). */
  compactedLen?: number;
  commands?: { ref: Map<string, CommandRow>; size: number; bySession: Map<string, CommandRow[]> };
  refresh?: { ref: Map<string, { hash: string; familyId: string; used?: boolean }>; size: number; byFamily: Map<string, string[]> };
  staff?: { ref: Map<string, StaffSessionRow>; size: number; byHash: Map<string, StaffSessionRow> };
  stream?: { ref: StreamRow[]; len: number; byExam: Map<string, StreamRow[]> };
  staffSweepAt?: number;
}

export const LIFECYCLE_TYPES = new Set(["EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"]);
const commandListeners = new WeakMap<Store, Set<(sessionId: string) => void>>();

/** Subscribe to newly queued commands. Delivery must still read committed state. */
export function onCommandQueued(store: Store, listener: (sessionId: string) => void): () => void {
  let set = commandListeners.get(store);
  if (!set) commandListeners.set(store, set = new Set());
  set.add(listener);
  return () => set!.delete(listener);
}

const streamListeners = new WeakMap<Store, Set<(examId: string, seq: number, payload: unknown) => void>>();
const accessListeners = new WeakMap<Store, Set<() => void>>();

/**
 * Subscribe to exam stream appends (console push, push.ts). A hint only: the row may still be
 * rolled back, so listeners re-read committed state through the read path before sending anything.
 */
export function onStreamAppend(store: Store, listener: (examId: string, seq: number, payload: unknown) => void): () => void {
  let set = streamListeners.get(store);
  if (!set) streamListeners.set(store, set = new Set());
  set.add(listener);
  return () => set!.delete(listener);
}

/** Subscribe to staff access changes (assignments, sign-outs): push subscriptions re-check authorization. */
export function onAccessChange(store: Store, listener: () => void): () => void {
  let set = accessListeners.get(store);
  if (!set) accessListeners.set(store, set = new Set());
  set.add(listener);
  return () => set!.delete(listener);
}

function notifyAccess(store: Store) {
  for (const listener of accessListeners.get(store) || []) {
    try { listener(); } catch { /* hints must never fail a write */ }
  }
}

function eventBytes(payload: unknown) {
  try { return Buffer.byteLength(JSON.stringify(payload) ?? ""); } catch { return 0; }
}

function trimFront<T>(rows: T[], keep: number) {
  // Amortized: trim in chunks so steady-state appends stay O(1).
  if (rows.length > keep + Math.max(1, keep >> 2)) rows.splice(0, rows.length - keep);
}

export class ApiError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

/**
 * The candidate was erased, or the session's evidence purged (#146 item 3, #150 items 3-4): a late
 * finding, still, upload, human finding, appeal or media webhook would recreate data for them that
 * nothing deletes again. Refused for good, whatever the session's state.
 */
export function sessionErased(store: Store, session: { id: string; enrollmentId: string; evidencePurgedAt?: number }) {
  return store.enrollments.get(session.enrollmentId)?.erasedAt !== undefined || session.evidencePurgedAt !== undefined
    || store.privacy.purged[session.id] !== undefined;
}
/** The refusal for an erased or purged session: final (`retryable: false` in a batch; 409 on its own, which the worker drops for good). */
export const erasedError = () => new ApiError("SESSION_ERASED", "This candidate's data was erased or purged: nothing more is stored for them.", 409);
/**
 * The refusal for an erased enrollment (#150 item 2): no token, candidate code, pairing code or
 * device credential is issued or redeemed for it, so an erased candidate is never re-admitted.
 */
export const enrollmentErasedError = () =>
  new ApiError("ENROLLMENT_ERASED", "This candidate's data was erased. Add them to the roster again to admit them.", 409);

export interface StaffContext {
  userId: string;
  orgId: string;
  roles: Role[];
  permissions: Set<string>;
  stepUpUntil?: number;
  csrf?: string;
  staffSessionId?: string;
}

/** One published track as LiveKit webhooks report it (keyed by track SID; removed tracks stay as tombstones). */
export type MediaTrack = { identity: string; participant?: string; kind: "laptop" | "phone"; source: string; live: boolean; at: number; real: boolean; removedAt?: number;
  /** `front`: the phone's room-view camera track (`phone-room`, or `phone-front` from older apps; stream `phone:front`, #115). A legacy value name: the room view is the back camera since 2026-12-11. */
  view?: "front" };
export type SessionMedia = {
  /** Logical stream health per `${kind}:${source}` (the phone's room view: `phone:front`), derived from `tracks`. */
  streams: Record<string, { live: boolean; at: number; lostAt?: number }>;
  seen: string[];
  tracks?: Record<string, MediaTrack>;
  /** Participants (participant SID, or `id:<identity>` without one) that left, and when. */
  left?: Record<string, number>;
};
/** A LiveKit access grant the control plane issued; kept while the holder may still be connected. */
export type MediaGrantRow = {
  room: string; identity: string; examId: string; orgId: string; kind: "staff" | "device" | "worker"; issuedAt: number;
  staffSessionId?: string; userId?: string; sessionId?: string; deviceId?: string;
  /** Worker grants (#122): the credential that requested the token and its refresh chain. */
  credentialId?: string; chain?: string;
  /** Device grants: the track sources the token allows (each needs the candidate's consent, consent-gate.ts). */
  sources?: string[];
  /** When the token stops being accepted for a join (its `exp`), ms (#129). */
  expiresAt?: number;
  /** Signed webhooks: when the participant last joined and left the room (#129). */
  joinedAt?: number; leftAt?: number;
};
/** A revoked identity: a join with its token (still valid until `until`) is evicted again (#129). */
export type MediaTombstone = { room: string; identity: string; examId: string; orgId: string; kind: MediaGrantRow["kind"]; reason: string; at: number; until: number };
/** A participant that must be removed from LiveKit, retried until the media server confirms. */
export type MediaRevocation = {
  id: string; room: string; identity: string; examId: string; orgId: string; reason: string;
  queuedAt: number; attempts: number; nextAt: number; lastError?: string;
};
/** A worker shard's load report (#154 item 4, `/worker/state?behind=&tier0=&tier1=`) as of its poll `at`. */
export type WorkerHealth = { behind: boolean; since?: number; at: number; tier0?: number; tier1?: number };

export type BeaconChirp = { seq: number; at: number; freq_hz: number; fallback_freq_hz: number; duration_ms: number };
export type SessionBeacon = { chirps: BeaconChirp[]; audibleFallback: boolean };
export type ServerTimelineEvent = { id: number; at: number; event_type: string; source: "server"; details?: Record<string, unknown> };

/** Connection and phone events shown to invigilators as alerts. */
export const CONNECTION_EVENTS = new Set(["DISCONNECTED", "RECONNECTED"]);
export const PHONE_EVENTS = new Set(["PHONE_LOST", "PHONE_RESTORED", "PHONE_UNPAIRED"]);
export const PHONE_LOST_AFTER_MS = 20_000;
/** Live media streams (LiveKit webhooks, see media.ts). */
export const STREAM_EVENTS = new Set(["STREAM_LOST", "STREAM_RESTORED"]);
/** A laptop that sends no heartbeat for this long is treated as disconnected. */
export const HEARTBEAT_TIMEOUT_MS = 30_000;
const TIMELINE_LIMIT = 500;
/** Lifecycle spans kept per session (#144 F1); a pause-resume cycle adds one. */
const EXAM_SPANS_KEPT = 50;

/** In the exam for the AI worker and its findings (triage.ts inExam): desired IN_EXAM, laptop in it or DEGRADED. */
export const inExamForFindings = (s: { desired: string; observed: string }) => s.desired === "IN_EXAM" && (s.observed === "IN_EXAM" || s.observed === "DEGRADED");

/** Open or close the session's current in-exam span (#144 F1). Called on every lifecycle change (syncExamClock). */
function noteExamSpan(session: { desired: string; observed: string; examSpans?: { from: number; to?: number }[] }, at: number) {
  const open = session.examSpans?.at(-1);
  const inside = open !== undefined && open.to === undefined;
  if (inExamForFindings(session) === inside) return;
  if (inside) { open.to = Math.max(open.from, at); return; }
  const spans = session.examSpans ??= [];
  spans.push({ from: at });
  if (spans.length > EXAM_SPANS_KEPT) spans.splice(0, spans.length - EXAM_SPANS_KEPT);
}

/** A policy's list of short strings (validated on save; anything else reads as empty). */
const stringList = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean).slice(0, 20) : [];
/** A policy's non-negative whole number, or undefined (the caller's default). */
const wholeNumber = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

export class Store {
  pepper: string;
  /**
   * A non-production server (createApp): a laptop app in development mode may report the network lock
   * unavailable for that reason without it counting against `network_lock_required` (network.ts).
   */
  networkDevelopment = false;
  orgs = new Map<string, { id: string; name: string; slug: string }>();
  users = new Map<string, { id: string; email: string; issuer: string; subject: string; name: string }>();
  memberships = new Map<string, { orgId: string; userId: string }>();
  roles: { orgId: string; userId: string; role: Role; examId?: string }[] = [];
  staffSessions = new Map<string, StaffSessionRow>();
  oidcTx = new Map<string, { nonce: string; pkce: string; used?: boolean; expires: number }>();
  audit: { orgId: string; actorId?: string; action: string; payload: unknown }[] = [];
  exams = new Map<string, { id: string; orgId: string; code: string; title: string; status: string; version: number; policyId?: string;
    /** When the exam was closed; retention periods count from here (retention.ts). */
    closedAt?: number }>();
  policies = new Map<string, { id: string; examId: string; version: number; body: unknown; immutable: boolean }>();
  groups = new Map<string, { id: string; orgId: string; examId: string; name: string }>();
  enrollments = new Map<string, { id: string; orgId: string; examId: string; studentExternalId: string; displayName: string;
    /** Under 18: the exam cannot start until staff record the guardian consent reference. */
    minor?: boolean; guardianConsentRef?: string; guardianConsentAt?: number;
    /** Set when the candidate's data was erased (privacy.ts); the row stays as an anonymous tombstone. */
    erasedAt?: number }>();
  tokens = new Map<string, { id: string; enrollmentId: string; hash: string; expires: number; redeemed?: boolean; revoked?: boolean }>();
  devices = new Map<string, { id: string; enrollmentId: string; kind: "laptop" | "phone"; familyId: string; revoked?: boolean; managedFingerprint?: string;
    /** The candidate signed in on this laptop with User ID and password (candidate-login.ts): it may hand its exam page access. */
    signIn?: boolean }>();
  refreshTokens = new Map<string, { hash: string; familyId: string; used?: boolean }>();
  consents = new Map<string, unknown>();
  sessions = new Map<string, {
    id: string; orgId: string; examId: string; enrollmentId: string;
    desired: string; observed: string; controlGen: number; connGen: number;
    connectivity: string; attention: string; claimOwner?: string; claimUntil?: number;
    observationSignal?: { kind: string; at: number };
    /** Server-recorded timeline (connection, phone, exam clock). Never client-reported. */
    timeline?: ServerTimelineEvent[];
    connectionSignal?: { kind: string; at: number };
    phoneSignal?: { kind: string; at: number };
    phoneSeenAt?: number;
    phoneLost?: boolean;
    streamSignal?: { kind: string; at: number; stream?: string };
    /** Live media stream state from signed LiveKit webhooks (media.ts). */
    media?: SessionMedia;
    /** Audio beacon schedule issued to the laptop (media.ts). */
    beacon?: SessionBeacon;
    /** AI worker findings and the derived risk score (triage.ts). */
    ai?: SessionAi;
    risk?: SessionRisk;
    /** Laptop hints, exam-page signals and server-observed loss as triage conditions (signals.ts). */
    signals?: SignalState;
    /** Staff accepted the phone's current view; the AI worker re-baselines its placement reference. */
    placementAcceptedAt?: number;
    /**
     * When retention or an erasure deleted this session's evidence (#131). privacy.purged keeps the
     * batch for the retention horizon only; this keeps the session from being selected again after.
     */
    evidencePurgedAt?: number;
    /**
     * #127: the gateway moved this running session from IN_EXAM to DEGRADED because the laptop
     * reconnected. While set, a clean reconnect (the same device credential, the journal replayed
     * through `walThrough`, the agent healthy) resumes it without an invigilator (autoResume()).
     */
    autoResume?: { deviceId: string; since: number; walThrough?: number };
    /**
     * #144 F1: when the session was in the exam for the AI (desired IN_EXAM, laptop IN_EXAM or
     * DEGRADED), from the lifecycle transitions (syncExamClock); the last span is open while it still
     * is. A finding delivered late counts if it was observed in one of them (triage.ts findingProblem).
     */
    examSpans?: { from: number; to?: number }[];
  }>();
  /** LiveKit grants issued, keyed by `${room}|${identity}` (media.ts, media-revoke.ts). */
  mediaGrants = new Map<string, MediaGrantRow>();
  /** LiveKit participants awaiting removal because their control-plane access ended. */
  mediaRevocations = new Map<string, MediaRevocation>();
  /** Revoked LiveKit identities, `${room}|${identity}`, kept until their token can no longer join (#129). */
  mediaTombstones = new Map<string, MediaTombstone>();
  /** Invigilator triage queue (triage.ts). */
  triageItems = new Map<string, TriageItem>();
  /** Last random spot check per exam (triage.ts). */
  triageSampledAt = new Map<string, number>();
  attempts = new Map<string, { enrollmentId: string; terminal: boolean }>();
  events: { sessionId: string; seq: number; batchId: string; hash: string; payload: unknown; orgId: string }[] = [];
  rejections: { sessionId: string; seq: number; code: string }[] = [];
  cursors = new Map<string, number>();
  commands = new Map<string, { id: string; sessionId: string; type: string; idempotencyKey: string; status: string; result?: unknown; orgId: string; createdAt: number; body?: unknown; controlGen?: number; expectedObserved?: string }>();
  examStream: { examId: string; seq: number; payload: unknown }[] = [];
  streamCursors = new Map<string, number>();
  media = new Map<string, { id: string; orgId: string; sessionId: string; key: string; type: string; bytes: number; sha256: string; status: string; attempts: number }>();
  deadLetter: { assetId: string; reason: string }[] = [];
  manifests = new Map<string, { id: string; sessionId: string; frozen: boolean; body: unknown }>();
  findings = new Map<string, { id: string; sessionId: string; orgId: string; label: string; status: string; actorId?: string;
    createdAt?: number; decidedBy?: string; decidedAt?: number; decisionNote?: string;
    /** Increments on every decision (review or appeal outcome); appeals bind to one revision. */
    revision?: number }>();
  revisions: { findingId: string; actorId: string; label: string }[] = [];
  reviewAssign: { findingId: string; reviewerId: string; role?: "original" | "reviewer" }[] = [];
  appeals = new Map<string, { id: string; findingId: string; original: string; appealReviewer?: string; outcome?: string;
    rationale?: string; decidedBy?: string; decidedAt?: number; requestedAt?: number;
    /** Server-derived people who authored or decided the finding; never the appeal reviewer. */
    excluded?: string[]; findingRevision?: number; findingStatus?: string }>();
  modelRegistry = new Map<string, { version: string; body: unknown }>();
  /** Raw event export buffer; `sessionId` lets erasure and retention remove a candidate's rows (#123). */
  rawOutbox: { eventId: number; offset: number; sessionId?: string; payload: unknown }[] = [];
  redisDown = false;
  leases = new Map<string, { owner: string; until: number }>();
  presence = new Map<string, { online: boolean; ts: number }>();
  /** In-memory signal clocks (signals.ts): AI worker polls and when watching began. Never checkpointed. */
  liveSignals = { workerSeen: new Map<string, number>(), workerWatch: new Map<string, number>(), hintWatch: new Map<string, number>(),
    /** When this session's phone was first expected to send sensor telemetry (signals.ts, phone lockdown mode). */
    sensorWatch: new Map<string, number>(),
    /**
     * Sharded AI workers (#127): per exam, one generation per shard count, with when it began (its
     * first poll, #144 S1) and each shard's last poll.
     */
    workerShards: new Map<string, Map<number, { since: number; seen: Map<number, number> }>>(),
    /**
     * #154 item 4: each shard's load report from its last poll, per exam, keyed `<shards>:<shard>`:
     * behind (since when), its Tier 0 sample ratio and its Tier 1 share.
     */
    workerHealth: new Map<string, Map<string, WorkerHealth>>(),
    /** Per exam, when a LiveKit room listing last failed (#146 item 1): server-side evidence of a media outage. */
    mediaFaults: new Map<string, number>() };
  agentCapabilities = new Map<string, { allowed: string[]; observationMode: string; deviceId?: string }>();
  assessments = new Map<string, Assessment>();
  candidateAccess = new Map<string, CandidateAccess>();
  /** Candidate sign-in credentials by `${orgId}|${userKey}` (candidate-login.ts): a salted scrypt hash, never the password. */
  candidateCredentials = new Map<string, CandidateCredential>();
  examAttempts = new Map<string, ExamAttempt>();
  /** Marks for written answers: enrollment id -> paper question index -> current mark (#88). */
  resultMarks = new Map<string, Record<string, ResultMark>>();
  /** Results released to candidates, by enrollment id (#88). */
  resultReleases = new Map<string, ResultRelease>();
  /** Hidden-test (coding) and hidden-variant (SQL) grading after submission: enrollment id -> leaf index -> grading. */
  codeGrades = new Map<string, Record<string, Grading>>();
  /** Every code or SQL run and terminal session of a candidate, with its input and output (evidence for staff), by enrollment id. */
  codeRuns = new Map<string, CodeRunLog[]>();
  /** The latest code-similarity check of an exam (review items for staff, never a verdict), by exam id. */
  codeSimilarity = new Map<string, SimilarityReport>();
  legalHold = new Set<string>();
  /** Retention policies, retention runs and pending erasure confirmations (retention.ts, privacy.ts). */
  privacy: PrivacyState = emptyPrivacyState();
  /** AI worker baselines per session, sealed with the worker-baseline key (worker-baselines.ts). Never on the session row. */
  workerBaselines = new Map<string, SessionBaselines>();
  /** Live AI worker credentials by id (#116): a credential is accepted only while it is recorded here and not revoked. */
  workerCredentials = new Map<string, WorkerCredentialRecord>();
  /** Evidence clip jobs (LiveKit egress) and planning marks (clips.ts). */
  clips: ClipState = { jobs: {}, planned: {} };
  pairingTokens = new Map<string, { sessionId: string; hash: string; expires: number; redeemed?: boolean; canRegisterAgent: false }>();
  staffAssignments: { examId: string; userId: string; role: string }[] = [];
  shadows: { sessionId: string; seq: number; scores: unknown }[] = [];
  windows: { sessionId: string; start: number; features: Record<string, number> }[] = [];
  inventory: { keys: string[]; missing: string[] } = { keys: [], missing: [] };
  healthSnap: { ts: number; checks: Record<string, string> } | null = null;
  liveViewers = new Map<string, Set<string>>();
  eventPartitioning = false;
  kafkaEnabled = false;

  /** Total events accepted since creation (monotonic; the in-memory list is bounded). */
  eventsIngested = 0;
  /** Running camera-signal counters per session, so review never needs full history in memory. */
  cameraFlags = new Map<string, CameraFlags>();
  /** Audit rows already copied into audit_action by the durable checkpoint. */
  auditFlushed = 0;
  declare private ix: Indexes;
  /** Per-purpose keys (receipts, evidence, desktop proofs). Never checkpointed. */
  declare keyring: Keyring;
  /**
   * Answer revisions kept in memory when there is no database (development and
   * unit tests). With PostgreSQL they live only in answer_revision.
   */
  declare answerRevisions: Map<string, AnswerRevision[]>;
  /**
   * Audit rows recorded outside a write transaction (for example a thumbnail
   * view on the read path). The durable store moves them into the audit log in
   * its next transaction, so a concurrent rollback can never discard them.
   */
  declare auditInbox: { orgId: string; actorId?: string; action: string; payload: unknown }[];
  /** Set by the durable store: read-path audit rows wait in auditInbox. */
  declare deferReadAudit: boolean;
  /** Last time the previous process was known to be alive (restored at startup). */
  declare serverAliveAt: number | undefined;
  /**
   * In-process (#154 item 2): when this process restored the checkpoint and forced every laptop
   * offline. An attempt last checked before it was running across the restart: the restart dropped
   * its laptop, so that outage is the server's (see accrueClock), however short the restart was.
   */
  declare restartedAt: number | undefined;
  /**
   * In-process, set by the worker (#147): when durable work last completed, or the start of a stall
   * (a gap of at least OUTAGE_GAP_MS with none) that no committed write has credited yet. Every exam
   * clock check (worker tick, API or gateway mutation) credits that gap before accruing past it.
   */
  declare lastDurableAt: number | undefined;

  constructor(pepper = "dev-pepper", keyring?: Keyring) {
    this.pepper = pepper;
    // Non-enumerable: excluded from checkpoints and structured clones.
    Object.defineProperty(this, "ix", { value: {}, enumerable: false, writable: true });
    Object.defineProperty(this, "keyring", { value: keyring ?? Keyring.fromSecret("dev-session-secret-change-me", pepper), enumerable: false, writable: true });
    Object.defineProperty(this, "answerRevisions", { value: new Map(), enumerable: false, writable: true });
    Object.defineProperty(this, "auditInbox", { value: [], enumerable: false, writable: true });
    Object.defineProperty(this, "deferReadAudit", { value: false, enumerable: false, writable: true });
    Object.defineProperty(this, "serverAliveAt", { value: undefined, enumerable: false, writable: true });
    Object.defineProperty(this, "restartedAt", { value: undefined, enumerable: false, writable: true });
    Object.defineProperty(this, "lastDurableAt", { value: undefined, enumerable: false, writable: true });
  }

  /**
   * Audit a read (evidence view, thumbnail). Inside a write transaction the row
   * joins that transaction; otherwise it waits in auditInbox for the next one.
   */
  auditAccess(row: { orgId: string; actorId?: string; action: string; payload: unknown }) {
    if (this.deferReadAudit && !mutationContext.getStore()) this.auditInbox.push(row);
    else this.audit.push(row);
  }

  /** Durable answer history: same transaction as the answer change when PostgreSQL is configured. */
  recordAnswerRevision(row: AnswerRevision) {
    if (process.env.DATABASE_URL || mutationContext.getStore()) {
      enqueuePersist(() => insertAnswerRevision(row));
      return;
    }
    const rows = this.answerRevisions.get(row.attemptId) ?? [];
    rows.push(row);
    this.answerRevisions.set(row.attemptId, rows);
  }

  /** Append a mark to the durable marking history (answer_mark). The current mark lives in resultMarks. */
  recordAnswerMark(row: AnswerMarkRow) {
    if (process.env.DATABASE_URL || mutationContext.getStore()) enqueuePersist(() => insertAnswerMark(row));
  }

  recordResultRelease(row: ResultRelease & { orgId: string; examId: string; enrollmentId: string }) {
    if (process.env.DATABASE_URL || mutationContext.getStore()) enqueuePersist(() => insertResultRelease(row));
  }

  /** Durable record of a withdrawn release (result_withdrawal); the reopen is also in the audit chain. */
  recordResultWithdrawal(row: { orgId: string; examId: string; enrollmentId: string; releasedAt: number; points: number; total: number; reason: string; by: string; at: number }) {
    if (process.env.DATABASE_URL || mutationContext.getStore()) enqueuePersist(() => insertResultWithdrawal(row));
  }

  /** Stop or restart the exam clock at the moment the session's state changed. */
  syncExamClock(sessionId: string, at = Date.now()) {
    const session = this.sessions.get(sessionId);
    if (session) noteExamSpan(session, at);
    const attempt = session && this.examAttempts.get(session.enrollmentId);
    if (attempt && attempt.sessionId === sessionId && !attempt.receipt) accrueClock(this, attempt, at);
  }

  /**
   * Called after a checkpoint restore replaces collections (every derived index is dropped), or after
   * a rolled-back job with the store fields it touched (#131): only the indexes over those fields are
   * dropped, so one failed job does not make the next write rebuild every index.
   */
  afterRestore(fields?: ReadonlySet<string>) {
    if (!fields) this.ix = {};
    else {
      const touched = (...names: string[]) => names.some((name) => fields.has(name));
      // The event index also counts rows above each session's cursor.
      if (touched("events", "cursors")) { this.ix.events = undefined; this.ix.compactedLen = undefined; }
      if (touched("commands")) this.ix.commands = undefined;
      if (touched("refreshTokens")) this.ix.refresh = undefined;
      if (touched("staffSessions")) this.ix.staff = undefined;
      if (touched("examStream")) this.ix.stream = undefined;
    }
    if (!this.cameraFlags.size) for (const event of this.plain(this.events)) this.countCamera(event.sessionId, event.payload);
  }

  /**
   * The plain collection behind write tracking's proxy (db/tracking.ts). Derived indexes are built
   * from it: reading every row through the proxy inside a job would record (snapshot) all of them,
   * and the incremental checkpoint would then compare them all (#131). An index only reads; rows it
   * hands out that callers change are resolved through the tracked collection (see sessionCommands).
   */
  private plain<T>(value: T): T {
    return trackerOf(this)?.plain(value) ?? value;
  }

  private eventIndex() {
    const cur = this.ix.events;
    if (cur && cur.ref === this.events && cur.len === this.events.length) return cur;
    const bySession = new Map<string, Map<number, EventRow>>();
    const byBatch = new Map<string, EventRow>();
    const sizes = new WeakMap<EventRow, number>();
    let pending = 0, pendingBytes = 0;
    const cursors = this.plain(this.cursors);
    for (const event of this.plain(this.events)) {
      let seqs = bySession.get(event.sessionId);
      if (!seqs) bySession.set(event.sessionId, seqs = new Map());
      seqs.set(event.seq, event);
      byBatch.set(event.batchId, event);
      if (event.seq > (cursors.get(event.sessionId) || 0)) {
        const bytes = eventBytes(event.payload);
        sizes.set(event, bytes);
        pending += 1;
        pendingBytes += bytes;
      }
    }
    return this.ix.events = { ref: this.events, len: this.events.length, bySession, byBatch, pending, pendingBytes, sizes };
  }

  /** Out-of-order events currently held behind a gap, across all sessions. */
  pendingEventCount() {
    return this.eventIndex().pending;
  }

  private commandIndex() {
    const cur = this.ix.commands;
    if (cur && cur.ref === this.commands && cur.size === this.commands.size) return cur;
    const bySession = new Map<string, CommandRow[]>();
    for (const command of this.plain(this.commands).values()) {
      let rows = bySession.get(command.sessionId);
      if (!rows) bySession.set(command.sessionId, rows = []);
      rows.push(command);
    }
    return this.ix.commands = { ref: this.commands, size: this.commands.size, bySession };
  }

  /** Commands for one session in creation order. */
  sessionCommands(sessionId: string): CommandRow[] {
    // Resolved through the map: callers change these rows, and a write job must see that it read them (db/tracking.ts).
    return (this.commandIndex().bySession.get(sessionId) || []).map((row) => this.commands.get(row.id) ?? row);
  }

  private refreshIndex() {
    const cur = this.ix.refresh;
    if (cur && cur.ref === this.refreshTokens && cur.size === this.refreshTokens.size) return cur;
    // Keys, not records: an overwritten key is re-read from the live map.
    const byFamily = new Map<string, string[]>();
    for (const [key, record] of this.plain(this.refreshTokens)) {
      let keys = byFamily.get(record.familyId);
      if (!keys) byFamily.set(record.familyId, keys = []);
      keys.push(key);
    }
    return this.ix.refresh = { ref: this.refreshTokens, size: this.refreshTokens.size, byFamily };
  }

  private staffIndex() {
    const cur = this.ix.staff;
    if (cur && cur.ref === this.staffSessions && cur.size === this.staffSessions.size) return cur;
    const byHash = new Map<string, StaffSessionRow>();
    for (const session of this.plain(this.staffSessions).values()) byHash.set(session.sessionHash, session);
    return this.ix.staff = { ref: this.staffSessions, size: this.staffSessions.size, byHash };
  }

  private streamIndex() {
    const cur = this.ix.stream;
    if (cur && cur.ref === this.examStream && cur.len === this.examStream.length) return cur;
    const byExam = new Map<string, StreamRow[]>();
    for (const row of this.plain(this.examStream)) {
      let rows = byExam.get(row.examId);
      if (!rows) byExam.set(row.examId, rows = []);
      rows.push(row);
    }
    return this.ix.stream = { ref: this.examStream, len: this.examStream.length, byExam };
  }

  /** Remove expired staff sessions and sign-in transactions. Returns removed count. */
  pruneStaffSessions(now = Date.now()) {
    let removed = 0;
    for (const [id, session] of this.staffSessions) {
      if (session.expires <= now) { this.staffSessions.delete(id); removed++; }
    }
    for (const [state, tx] of this.oidcTx) {
      if (tx.expires <= now) { this.oidcTx.delete(state); removed++; }
    }
    this.ix.staffSweepAt = now;
    return removed;
  }

  /**
   * Drop settled commands older than the retention window. Pending commands and the
   * newest lifecycle command of each session (used for retry decisions) are kept.
   */
  pruneSettledCommands(now = Date.now(), maxAgeMs = RETENTION.settledCommandMs) {
    const prunable = this.prunableCommands(now, maxAgeMs);
    for (const command of prunable) this.commands.delete(command.id);
    return prunable.length;
  }

  private prunableCommands(now: number, maxAgeMs: number) {
    const out: CommandRow[] = [];
    for (const rows of this.commandIndex().bySession.values()) {
      let lastLifecycle: CommandRow | undefined;
      for (const command of rows) if (LIFECYCLE_TYPES.has(command.type)) lastLifecycle = command;
      for (const command of rows) {
        if (command === lastLifecycle || command.status === "accepted" || command.status === "dispatched") continue;
        if (now - command.createdAt > maxAgeMs) out.push(command);
      }
    }
    return out;
  }

  /** True when a worker tick would change durable state. Pure read. */
  maintenanceDue(now = Date.now(), ttlMs = 120_000) {
    for (const rows of this.commandIndex().bySession.values()) {
      for (const cmd of rows) {
        if (["accepted", "dispatched"].includes(cmd.status) && !["EXAM_END", "END"].includes(cmd.type) && now - cmd.createdAt > ttlMs) return true;
      }
    }
    if ((this.ix.staffSweepAt ?? 0) + 60_000 <= now) {
      for (const session of this.staffSessions.values()) if (session.expires <= now) return true;
      for (const tx of this.oidcTx.values()) if (tx.expires <= now) return true;
      if (this.prunableCommands(now, RETENTION.settledCommandMs).length) return true;
      this.ix.staffSweepAt = now;
    }
    return false;
  }

  private memKey(orgId: string, userId: string) {
    return `${orgId}:${userId}`;
  }

  seedDev() {
    const orgId = "00000000-0000-0000-0000-000000000001";
    const userId = "00000000-0000-0000-0000-000000000002";
    this.orgs.set(orgId, { id: orgId, name: "Demo Org", slug: "demo" });
    this.users.set(userId, { id: userId, email: "staff@example.com", issuer: "http://127.0.0.1:5556", subject: "staff-1", name: "Demo Staff" });
    this.memberships.set(this.memKey(orgId, userId), { orgId, userId });
    for (const role of ["exam_admin", "lead_invigilator", "reviewer", "platform_ops"] as Role[]) {
      if (!this.roles.some((r) => r.orgId === orgId && r.userId === userId && r.role === role)) this.roles.push({ orgId, userId, role });
    }
    this.persist(() => upsertOrganization({ id: orgId, name: "Demo Org", slug: "demo" }));
    return { orgId, userId };
  }

  private persist(work: () => Promise<void>) {
    if (!process.env.DATABASE_URL) return;
    enqueuePersist(work);
  }

  /** Gateway waits for this before sending ACK so commit precedes ACK. */
  awaitDurable(): Promise<void> {
    return flushPersist();
  }

  pendingCommands(sessionId: string) {
    return this.sessionCommands(sessionId).filter((c) => c.status === "accepted" || c.status === "dispatched");
  }

  /**
   * #127: a laptop reconnected to a running exam. The reconnect still records the interruption
   * (IN_EXAM -> DEGRADED, the exam clock holds as `device_interrupted`), but the session may come
   * back without an invigilator if the reconnect turns out to be clean (noteResumeReport).
   * A session already DEGRADED for another reason is left for staff.
   */
  noteReconnect(sessionId: string, deviceId: string, at = Date.now()) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.observed === "IN_EXAM") {
      session.observed = "DEGRADED";
      session.autoResume = { deviceId, since: at };
    } else if (session.autoResume) {
      // Dropped again before it resumed: the same laptop keeps its claim (the agent reports again).
      if (session.autoResume.deviceId === deviceId && session.observed === "DEGRADED") delete session.autoResume.walThrough;
      else delete session.autoResume;
    }
  }

  /**
   * #127: the laptop's status after a reconnect. `resume_ready` means the agent's only problem is
   * the lost connection (camera, display and exam window are fine); `wal_through` is the highest
   * journal sequence it holds, which must be acknowledged before the session resumes. Any other
   * report (older agent, a real problem) cancels the automatic resume for this outage.
   */
  noteResumeReport(sessionId: string, deviceId: string, ready: unknown, walThrough: unknown, at = Date.now()) {
    const session = this.sessions.get(sessionId);
    const claim = session?.autoResume;
    if (!session || !claim) return;
    if (ready !== true || claim.deviceId !== deviceId || typeof walThrough !== "number" || !Number.isSafeInteger(walThrough) || walThrough < 0) {
      delete session.autoResume;
      return;
    }
    claim.walThrough = walThrough;
    this.autoResume(sessionId, at);
  }

  /**
   * #127: resume a cleanly reconnected session (store.noteReconnect / noteResumeReport), the
   * same EXAM_RESUME an invigilator sends for recovery, queued by the server. Called again as the
   * journal replay is acknowledged (ingestEvent). The DEGRADED stretch stays on record: the
   * LAPTOP_DEGRADED signal opens after 30 s as before, and the time waits for staff approval like
   * any unconfirmed interruption.
   */
  autoResume(sessionId: string, at = Date.now()) {
    const session = this.sessions.get(sessionId);
    const claim = session?.autoResume;
    if (!session || !claim || claim.walThrough === undefined) return;
    if ((this.cursors.get(sessionId) || 0) < claim.walThrough) return;
    if (session.desired !== "IN_EXAM" || session.observed !== "DEGRADED") { delete session.autoResume; return; }
    if (session.connectivity !== "online" || this.agentCapabilities.get(sessionId)?.deviceId !== claim.deviceId || !this.assessmentReady(sessionId)) return;
    const attempt = this.examAttempts.get(session.enrollmentId);
    if (!attempt || attempt.sessionId !== sessionId || attempt.receipt) return;
    if (this.pendingCommands(sessionId).some((c) => LIFECYCLE_TYPES.has(c.type))) return;
    delete session.autoResume;
    const expected = session.controlGen;
    this.enqueueControl(session, "EXAM_RESUME", `auto-resume:${sessionId}:${session.connGen}:${expected}`,
      { expected_control_generation: expected, source: "auto_resume" }, true);
    this.recordServerEvent(sessionId, "LAPTOP_AUTO_RESUMED", { degraded_ms: Math.max(0, at - claim.since), connection_generation: session.connGen,
      wal_through: claim.walThrough }, at);
  }

  markDispatched(commandId: string) {
    const cmd = this.commands.get(commandId);
    if (cmd && cmd.status === "accepted") cmd.status = "dispatched";
    return cmd;
  }

  expireStaleCommands(now = Date.now(), ttlMs = 120_000) {
    let n = 0;
    for (const cmd of [...this.commands.values()]) {
      if (["EXAM_END", "END"].includes(cmd.type)) continue;
      if (["accepted", "dispatched"].includes(cmd.status) && now - cmd.createdAt > ttlMs) {
        cmd.status = "expired";
        cmd.result = { reason: "delivery deadline exceeded" };
        this.persist(() => upsertCommand(cmd));
        const session = this.sessions.get(cmd.sessionId);
        if (session) this.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { last_command_status: "expired" } });
        n += 1;
      }
    }
    return n;
  }

  createOrg(name: string, slug: string) {
    if ([...this.orgs.values()].some((o) => o.slug === slug)) throw new ApiError("CONFLICT", "slug exists", 409);
    const id = uuid();
    this.orgs.set(id, { id, name, slug });
    return this.orgs.get(id)!;
  }

  upsertUser(email: string, issuer: string, subject: string, name: string) {
    const emailN = email.trim().toLowerCase();
    for (const u of this.users.values()) {
      if (u.email === emailN && (u.issuer !== issuer || u.subject !== subject)) {
        throw new ApiError("CONFLICT", "email already bound", 409);
      }
      if (u.issuer === issuer && u.subject === subject) return u;
    }
    const id = uuid();
    const user = { id, email: emailN, issuer, subject, name };
    this.users.set(id, user);
    return user;
  }

  startOidc(state: string, nonce: string, verifier: string) {
    if (this.oidcTx.has(state)) throw new ApiError("CONFLICT", "state replay", 409);
    this.oidcTx.set(state, { nonce, pkce: pepperHash(verifier, this.pepper), expires: nowPlus(5 * 60_000) });
  }

  consumeOidc(state: string, nonce: string, verifier: string) {
    const tx = this.oidcTx.get(state);
    if (!tx) throw new ApiError("AUTH_DENIED", "unknown state", 401);
    if (tx.used) throw new ApiError("AUTH_DENIED", "state replay", 401);
    if (Date.now() > tx.expires) throw new ApiError("AUTH_DENIED", "state expired", 401);
    if (tx.nonce !== nonce) throw new ApiError("AUTH_DENIED", "nonce mismatch", 401);
    const hashed = pepperHash(verifier, this.pepper);
    if (hashed !== tx.pkce) throw new ApiError("AUTH_DENIED", "pkce mismatch", 401);
    tx.used = true;
    return true;
  }

  /** `identity` binds an OIDC session to the provider issuer and subject that signed in. */
  createStaffSession(orgId: string, userId: string, identity?: { issuer: string; subject: string }) {
    const raw = randomBytes(32).toString("hex");
    const refresh = randomBytes(32).toString("hex");
    const id = uuid();
    const csrf = randomBytes(16).toString("hex");
    if ((this.ix.staffSweepAt ?? 0) + 60_000 <= Date.now()) this.pruneStaffSessions();
    this.staffSessions.set(id, {
      id, orgId, userId,
      sessionHash: pepperHash(raw, this.pepper),
      refreshHash: pepperHash(refresh, this.pepper),
      expires: nowPlus(8 * 3600_000),
      csrf,
      ...(identity ? { issuer: identity.issuer, subject: identity.subject } : {}),
    });
    return { id, raw, refresh, csrf };
  }

  lookupStaff(raw: string): StaffContext | null {
    const hashed = pepperHash(raw, this.pepper);
    const session = this.staffIndex().byHash.get(hashed);
    return session ? this.lookupStaffSession(session.id) : null;
  }

  lookupStaffSession(id: string): StaffContext | null {
    const session = this.staffSessions.get(id);
    if (!session || session.revoked || session.expires <= Date.now()) return null;
    if (session.issuer !== undefined) {
      // An OIDC session stays valid only while the account is still bound to the identity that signed in.
      const user = this.users.get(session.userId);
      if (!user || user.issuer.replace(/\/$/, "") !== session.issuer || user.subject !== session.subject) return null;
    }
    // Exam-scoped assignments must never become organization-wide privileges.
    const roles = this.roles.filter((r) => r.orgId === session.orgId && r.userId === session.userId && !r.examId).map((r) => r.role);
    const permissions = new Set(roles.flatMap((r) => ROLE_PERMS[r] || []));
    return { staffSessionId: id, userId: session.userId, orgId: session.orgId, roles, permissions, stepUpUntil: session.stepUpUntil, csrf: session.csrf };
  }

  logout(raw: string) {
    const hashed = pepperHash(raw, this.pepper);
    for (const s of this.staffSessions.values()) {
      if (s.sessionHash === hashed) s.revoked = true;
    }
    notifyAccess(this);
  }

  markStepUp(raw: string, ms = 5 * 60_000) {
    const hashed = pepperHash(raw, this.pepper);
    for (const s of this.staffSessions.values()) {
      if (s.sessionHash === hashed) s.stepUpUntil = Date.now() + ms;
    }
  }

  require(ctx: StaffContext, perm: string, examId?: string) {
    if (!ctx.permissions.has(perm)) {
      this.auditAccess({ orgId: ctx.orgId, actorId: ctx.userId, action: "deny:" + perm, payload: { examId } });
      throw new ApiError("TENANT_DENIED", "You do not have access to this action.", 403);
    }
    if (STEP_UP_ACTIONS.has(perm) && (ctx.stepUpUntil || 0) < Date.now()) {
      throw new ApiError("STEP_UP_REQUIRED", "recent auth required", 403);
    }
  }

  assertOrg(ctx: StaffContext, orgId: string) {
    // Uniform 404: a resource in another organization is indistinguishable from a missing one.
    if (ctx.orgId !== orgId) throw new ApiError("NOT_FOUND", "not found", 404);
  }

  createExam(ctx: StaffContext, code: string, title: string, policyBody: unknown) {
    this.require(ctx, "exam.write");
    if (typeof code !== "string" || !code.trim() || code.length > 64 || typeof title !== "string" || !title.trim() || title.length > 200) throw new ApiError("VALIDATION", "exam code and title are required", 400);
    code = code.trim(); title = title.trim();
    if ([...this.exams.values()].some((e) => e.orgId === ctx.orgId && e.code === code)) {
      throw new ApiError("CONFLICT", "exam code exists", 409);
    }
    const id = uuid();
    const policyId = uuid();
    this.exams.set(id, { id, orgId: ctx.orgId, code, title, status: "DRAFT", version: 1, policyId });
    this.policies.set(policyId, { id: policyId, examId: id, version: 1, body: policyBody, immutable: false });
    this.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "exam.create", payload: { id, code } });
    const exam = this.exams.get(id)!;
    const policy = this.policies.get(policyId);
    this.persist(() => upsertExam(exam, policy));
    return exam;
  }

  openExam(ctx: StaffContext, examId: string) {
    const exam = this.exams.get(examId);
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, exam.orgId);
    this.require(ctx, "exam.write");
    this.requireOnExam(ctx, "exam.write", exam.id);
    if (exam.status !== "DRAFT") throw new ApiError("CONFLICT", "only a draft exam can be opened", 409);
    exam.status = "OPEN";
    exam.version += 1;
    const pol = [...this.policies.values()].find((p) => p.examId === examId);
    if (pol) pol.immutable = true;
    this.persist(() => upsertExam(exam, pol));
    return exam;
  }

  /** Sessions still taking the exam (started or paused, not ended). */
  activeExamSessions(examId: string) {
    const taking = new Set(["IN_EXAM", "PAUSED"]);
    return [...this.sessions.values()].filter((s) => s.examId === examId && s.desired !== "ENDED" && s.observed !== "ENDED"
      && (taking.has(s.desired) || taking.has(s.observed)));
  }

  /**
   * Close an open exam: no new enrollments, laptop tokens, phone pairing or starts. Results stay
   * readable. Refuses while candidates are still taking it unless `force`, which ends their
   * sessions through the normal EXAM_END path (each command is audited).
   */
  closeExam(ctx: StaffContext, examId: string, force = false) {
    const exam = this.exams.get(examId);
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, exam.orgId);
    this.require(ctx, "exam.end");
    this.requireOnExam(ctx, "exam.end", exam.id);
    if (exam.status !== "OPEN") throw new ApiError("CONFLICT", "Only an open exam can be closed.", 409);
    const active = this.activeExamSessions(examId);
    if (active.length && !force) {
      throw new ApiError("CONFLICT", `${active.length} ${active.length === 1 ? "candidate is" : "candidates are"} still taking this exam. End their exams first, or close with force.`, 409);
    }
    const ended = active.map((s) => this.acceptCommand(ctx, s.id, "EXAM_END", `exam-close:${examId}:${s.id}`, { source: "exam_closed" }).id);
    exam.status = "CLOSED";
    exam.closedAt = Date.now();
    exam.version += 1;
    for (const token of this.tokens.values()) {
      if (!token.redeemed && this.enrollments.get(token.enrollmentId)?.examId === examId) token.revoked = true;
    }
    this.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "exam.close", payload: { examId, force, ended_sessions: active.length } });
    const pol = [...this.policies.values()].find((p) => p.examId === examId);
    this.persist(() => upsertExam(exam, pol));
    return { ...exam, ended_sessions: active.length, end_commands: ended };
  }

  updatePolicy(ctx: StaffContext, examId: string, body: unknown) {
    this.require(ctx, "exam.write");
    const exam = this.exams.get(examId);
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, exam.orgId);
    this.requireOnExam(ctx, "exam.write", exam.id);
    const pol = [...this.policies.values()].find((p) => p.examId === examId);
    if (exam.status !== "DRAFT" || pol?.immutable) {
      throw new ApiError("CONFLICT", "policy immutable after OPEN", 409);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("VALIDATION", "policy must be an object", 400);
    if (pol) { pol.body = body; pol.version += 1; }
    this.persist(() => upsertExam(exam, pol));
    return pol;
  }

  importRoster(ctx: StaffContext, examId: string, rows: { student_external_id: string; display_name: string; minor?: boolean; guardian_consent_ref?: string }[]) {
    this.require(ctx, "roster.import");
    const exam = this.exams.get(examId);
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, exam.orgId);
    this.requireOnExam(ctx, "roster.import", exam.id);
    if (exam.status === "CLOSED") throw new ApiError("CONFLICT", "This exam is closed.", 409);
    const results = [];
    for (const row of rows) {
      try {
        if (typeof row?.student_external_id !== "string" || !row.student_external_id.trim() || row.student_external_id.length > 200 || typeof row?.display_name !== "string" || !row.display_name.trim() || row.display_name.length > 200) throw new ApiError("VALIDATION", "student identifier and name are required", 400);
        if ([...this.enrollments.values()].some((e) => e.examId === examId && e.studentExternalId === row.student_external_id)) {
          throw new ApiError("CONFLICT", "duplicate student", 409);
        }
        const id = uuid();
        if (row.minor !== undefined && typeof row.minor !== "boolean") throw new ApiError("VALIDATION", "minor must be true or false", 400);
        const guardian = guardianRef(row.guardian_consent_ref);
        const enrollment = { id, orgId: ctx.orgId, examId, studentExternalId: row.student_external_id, displayName: row.display_name,
          ...(row.minor ? { minor: true } : {}), ...(row.minor && guardian ? { guardianConsentRef: guardian, guardianConsentAt: Date.now() } : {}) };
        this.enrollments.set(id, enrollment);
        if (enrollment.guardianConsentRef) this.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "guardian_consent.recorded", payload: { enrollment_id: id, exam_id: examId, source: "roster_import" } });
        this.persist(() => upsertEnrollment(enrollment));
        results.push({ ok: true, id, student_external_id: row.student_external_id });
      } catch (err) {
        const e = err as ApiError;
        results.push({ ok: false, student_external_id: row.student_external_id, error: e.code || "VALIDATION" });
      }
    }
    return results;
  }

  issueToken(ctx: StaffContext, enrollmentId: string) {
    this.require(ctx, "roster.import");
    const en = this.enrollments.get(enrollmentId);
    if (!en) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, en.orgId);
    this.requireOnExam(ctx, "roster.import", en.examId);
    if (en.erasedAt !== undefined) throw enrollmentErasedError();
    if (this.exams.get(en.examId)?.status === "CLOSED") throw new ApiError("CONFLICT", "This exam is closed.", 409);
    const session = [...this.sessions.values()].find((s) => s.enrollmentId === en.id);
    if (session?.desired === "ENDED" || session?.observed === "ENDED") throw new ApiError("CONFLICT", "ended enrollment cannot issue new credentials", 409);
    for (const earlier of this.tokens.values()) {
      if (earlier.enrollmentId === enrollmentId && !earlier.redeemed) earlier.revoked = true;
    }
    const raw = randomBytes(24).toString("hex");
    const id = uuid();
    this.tokens.set(id, { id, enrollmentId, hash: pepperHash(raw, this.pepper), expires: nowPlus(7 * 86400_000) });
    return { id, token: raw, expires_s: 7 * 86400, expires_at: new Date(this.tokens.get(id)!.expires).toISOString() };
  }

  capturePolicy(examId: string) {
    const exam = this.exams.get(examId);
    const body = this.policies.get(exam?.policyId || "")?.body as Record<string, unknown> | undefined;
    const nested = body?.capabilities;
    const capabilities = nested && typeof nested === "object" && !Array.isArray(nested)
      ? nested as Record<string, unknown> : body;
    return {
      open: exam?.status === "OPEN",
      camera: capabilities?.camera === true,
      screen: capabilities?.screen === true,
      phoneEvidence: capabilities?.phone_evidence === true,
      microphone: capabilities?.microphone === true,
      audioBeacon: capabilities?.audio_beacon === true,
      /** Play the beacon's 2-4 kHz fallback tones instead of near-ultrasonic ones (server policy only). */
      audioBeaconAudible: capabilities?.audio_beacon_audible === true,
      /** Block every other app's internet traffic on the (Windows) laptop while the exam runs; refuse a start where it cannot (network.ts). */
      networkLockRequired: capabilities?.network_lock_required === true,
      /** The laptop must be on the paired phone's Wi-Fi hotspot (network.ts). */
      hotspotRequired: capabilities?.hotspot_required === true,
      /** Hotspot exams: allowed network names (empty: any verified hotspot), devices allowed, data spike thresholds (network.ts applies the defaults). */
      hotspotAllowedSsids: stringList(capabilities?.hotspot_allowed_ssids ?? body?.hotspot_allowed_ssids),
      hotspotMaxDevices: wholeNumber(capabilities?.hotspot_max_devices ?? body?.hotspot_max_devices),
      dataSpikeTxKbps: wholeNumber(capabilities?.data_spike_tx_kbps ?? body?.data_spike_tx_kbps),
      dataSpikeRxKbps: wholeNumber(capabilities?.data_spike_rx_kbps ?? body?.data_spike_rx_kbps),
      livekit: body?.media_transport === "livekit",
      /** Windows exam lockdown in the desktop app, and the assistive tools it leaves available (absent: all). */
      lockdown: capabilities?.lockdown === true,
      lockdownAssistive: lockdownAssistive(capabilities?.lockdown_assistive ?? body?.lockdown_assistive),
    };
  }

  /**
   * A candidate under 18 needs the parent or guardian consent reference before anything about them
   * is captured (#123): consent recording, pairing, media, snapshots, the pre-exam checks and the
   * exam start all call this. Throws GUARDIAN_CONSENT_REQUIRED (409).
   */
  requireGuardianConsent(enrollmentId: string) {
    const enrollment = this.enrollments.get(enrollmentId);
    if (enrollment?.minor && !enrollment.guardianConsentRef) {
      throw new ApiError("GUARDIAN_CONSENT_REQUIRED", "This candidate is under 18. Staff must record the parent or guardian consent reference before the checks, the phone or the exam can start.", 409);
    }
  }

  assessmentReady(sessionId: string) {
    return this.assessmentBlocker(sessionId) === undefined;
  }

  /**
   * Why a session with a paper cannot start or resume yet, in words staff can act on; undefined when it can.
   * Same conditions as before, checked in order so the first missing one is named.
   */
  assessmentBlocker(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return "The candidate's session was not found.";
    if (!this.assessments.has(session.examId)) return undefined;
    const capabilities = this.agentCapabilities.get(sessionId);
    const policy = this.capturePolicy(session.examId);
    const access = this.candidateAccess.get(session.enrollmentId);
    if (!policy.open) return "Enrollment for this exam is not open yet. Open the exam first.";
    if (!policy.camera) return "This exam's policy has the laptop camera turned off, which a paper exam requires.";
    if (session.connectivity !== "online") return "The candidate's laptop app is not connected right now.";
    if (capabilities?.observationMode !== "desktop-v1") return "The candidate has not joined from the installed exam app yet.";
    if (!capabilities.allowed.includes("camera")) return "The candidate has not allowed the laptop camera.";
    if (policy.screen && !capabilities.allowed.includes("screen")) return "The candidate has not allowed screen sharing.";
    // Live microphone travels only over LiveKit; when the policy asks for it, the candidate's consent is required.
    if (policy.microphone && policy.livekit && !capabilities.allowed.includes("microphone")) return "The candidate has not allowed the laptop microphone.";
    if (!access?.deviceId || access.deviceId !== capabilities.deviceId) return "The candidate's laptop has not finished signing in to this exam.";
    if (!access.browserHash || (access.browserExpires ?? 0) <= Date.now()) return "The candidate's exam window sign-in has expired. Ask them to reopen the exam app.";
    const device = this.devices.get(access.deviceId);
    if (!(device?.kind === "laptop" && !device.revoked && device.enrollmentId === session.enrollmentId)) return "The candidate's laptop is no longer registered for this exam.";
    return undefined;
  }

  /** Enrollment a live (unrevoked, unexpired) token belongs to; used only to scope rate limits. */
  tokenEnrollment(token: unknown): string | undefined {
    if (typeof token !== "string" || !token || token.length > 256) return;
    const hash = pepperHash(token, this.pepper);
    const tok = [...this.tokens.values()].find((t) => t.hash === hash);
    return tok && !tok.revoked && tok.expires > Date.now() ? tok.enrollmentId : undefined;
  }

  redeemEnrollment(token: string, fingerprint: string, kind: "laptop" | "phone" = "laptop") {
    if (typeof token !== "string" || !token || typeof fingerprint !== "string" || !fingerprint || kind !== "laptop") throw new ApiError("VALIDATION", "laptop enrollment requires a token and fingerprint; use phone pairing for phones", 400);
    const hash = pepperHash(token, this.pepper);
    const tok = [...this.tokens.values()].find((t) => t.hash === hash);
    if (!tok || tok.revoked || Date.now() > tok.expires) throw new ApiError("AUTH_DENIED", "The enrollment code is invalid or expired.", 401);
    if (tok.redeemed) throw new ApiError("CONFLICT", "The enrollment code was already used.", 409);
    void fingerprint;
    return this.enrollLaptop(tok.enrollmentId, () => { tok.redeemed = true; });
  }

  /**
   * Enroll a laptop for an enrollment: a new device credential (any earlier laptop of the candidate is
   * revoked) and the candidate's session, created on first use. Shared by the laptop token (above) and
   * the User ID and password sign-in (candidate-login.ts), so both follow the same rules.
   */
  enrollLaptop(enrollmentId: string, redeem?: () => void) {
    const kind = "laptop" as const;
    const en = this.enrollments.get(enrollmentId)!;
    if (en.erasedAt !== undefined) throw enrollmentErasedError();
    if (this.exams.get(en.examId)?.status !== "OPEN") throw new ApiError("CONFLICT", "Enrollment for this exam is not open.", 409);
    const previous = [...this.sessions.values()].find((s) => s.enrollmentId === en.id);
    if (previous?.desired === "ENDED" || previous?.observed === "ENDED") throw new ApiError("CONFLICT", "ended enrollment cannot be resumed", 409);
    if (!previous && [...this.attempts.values()].some((a) => a.enrollmentId === en.id && !a.terminal)) throw new ApiError("CONFLICT", "active attempt exists", 409);
    redeem?.();
    for (const d of this.devices.values()) {
      if (d.enrollmentId === en.id && d.kind === kind) d.revoked = true;
    }
    const deviceId = uuid();
    const familyId = uuid();
    this.devices.set(deviceId, { id: deviceId, enrollmentId: en.id, kind, familyId });
    const refresh = randomBytes(24).toString("hex");
    this.refreshTokens.set(familyId, { hash: pepperHash(refresh, this.pepper), familyId });
    const existing = [...this.sessions.values()].find((s) => s.enrollmentId === en.id);
    let session = existing;
    if (!session) {
      if ([...this.attempts.values()].some((a) => a.enrollmentId === en.id && !a.terminal)) {
        throw new ApiError("CONFLICT", "active attempt exists", 409);
      }
      const sid = uuid();
      session = {
        id: sid, orgId: en.orgId, examId: en.examId, enrollmentId: en.id,
        desired: "READY", observed: "READY", controlGen: 0, connGen: 0,
        connectivity: "offline", attention: "unknown",
      };
      this.sessions.set(sid, session);
      this.attempts.set(sid, { enrollmentId: en.id, terminal: false });
      this.cursors.set(sid, 0);
      this.appendStream(en.examId, { op: "upsert", session_id: sid });
    }
    this.persist(() => upsertSession(session));
    return {
      session_id: session.id,
      device_credential_id: deviceId,
      refresh_token: refresh,
      family_id: familyId,
    };
  }

  issuePairingToken(ctx: StaffContext, sessionId: string) {
    this.require(ctx, "session.command");
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, session.orgId);
    this.requireOnExam(ctx, "session.command", session.examId);
    return this.issueSessionPairingToken(sessionId);
  }

  /**
   * A phone pairing code for a session (5 minutes, single use; earlier unused codes stop working).
   * Callers authorise first: staff with session.command (above), or the session's own laptop
   * (phone-pairing.ts).
   */
  issueSessionPairingToken(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    if (this.enrollments.get(session.enrollmentId)?.erasedAt !== undefined) throw enrollmentErasedError();
    if (session.desired === "ENDED" || session.observed === "ENDED") throw new ApiError("CONFLICT", "ended sessions cannot pair devices", 409);
    if (this.exams.get(session.examId)?.status === "CLOSED") throw new ApiError("CONFLICT", "This exam is closed.", 409);
    this.requireGuardianConsent(session.enrollmentId);
    for (const earlier of this.pairingTokens.values()) {
      if (earlier.sessionId === sessionId) earlier.redeemed = true;
    }
    const raw = randomBytes(16).toString("hex");
    const id = uuid();
    this.pairingTokens.set(id, {
      sessionId,
      hash: pepperHash(raw, this.pepper),
      expires: nowPlus(5 * 60_000),
      canRegisterAgent: false,
    });
    return { id, token: raw, expires_s: 300, can_register_agent: false };
  }

  revokePhonePairing(ctx: StaffContext, sessionId: string, deviceCredentialId?: string) {
    this.require(ctx, "session.command");
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, session.orgId);
    this.requireOnExam(ctx, "session.command", session.examId);
    for (const t of this.pairingTokens.values()) {
      if (t.sessionId === sessionId) t.redeemed = true;
    }
    const revoked: string[] = [];
    for (const d of this.devices.values()) {
      if (d.kind !== "phone" || d.enrollmentId !== session.enrollmentId) continue;
      if (deviceCredentialId && d.id !== deviceCredentialId) continue;
      d.revoked = true;
      revoked.push(d.id);
    }
    publishPhoneReady(this, session);
    return { revoked: true, device_credential_ids: revoked, can_register_agent: false };
  }

  redeemPhonePairing(sessionId: string, pairingToken: string) {
    if (typeof pairingToken !== "string" || !pairingToken) throw new ApiError("VALIDATION", "pairing token is required", 400);
    const hash = pepperHash(pairingToken, this.pepper);
    const tok = [...this.pairingTokens.values()].find((t) => t.hash === hash);
    if (!tok || Date.now() > tok.expires || tok.sessionId !== sessionId || tok.canRegisterAgent) {
      throw new ApiError("AUTH_DENIED", "The pairing code is invalid or expired.", 401);
    }
    if (tok.redeemed) throw new ApiError("CONFLICT", "The pairing code was already used.", 409);
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    if (this.enrollments.get(session.enrollmentId)?.erasedAt !== undefined) throw enrollmentErasedError();
    if (session.desired === "ENDED" || session.observed === "ENDED") throw new ApiError("CONFLICT", "ended sessions cannot pair devices", 409);
    if (this.exams.get(session.examId)?.status === "CLOSED") throw new ApiError("CONFLICT", "This exam is closed.", 409);
    this.requireGuardianConsent(session.enrollmentId);
    tok.redeemed = true;
    // One active phone per session: pairing a new phone revokes the previous phone credential.
    for (const d of this.devices.values()) {
      if (d.kind === "phone" && d.enrollmentId === session.enrollmentId) d.revoked = true;
    }
    const deviceId = uuid();
    const familyId = uuid();
    this.devices.set(deviceId, { id: deviceId, enrollmentId: session.enrollmentId, kind: "phone", familyId });
    const refresh = randomBytes(16).toString("hex");
    this.refreshTokens.set(familyId, { hash: pepperHash(refresh, this.pepper), familyId });
    publishPhoneReady(this, session);
    return { session_id: sessionId, device_credential_id: deviceId, refresh_token: refresh, kind: "phone", can_register_agent: false };
  }

  rotateRefresh(familyId: string, presented: string) {
    const rec = this.refreshTokens.get(familyId);
    if (!rec) throw new ApiError("AUTH_DENIED", "unknown family", 401);
    const hash = pepperHash(presented, this.pepper);
    if (rec.used) {
      for (const d of this.devices.values()) if (d.familyId === familyId) d.revoked = true;
      throw new ApiError("AUTH_DENIED", "refresh replay — family revoked", 401);
    }
    if (rec.hash !== hash) throw new ApiError("AUTH_DENIED", "bad refresh", 401);
    rec.used = true;
    const next = randomBytes(24).toString("hex");
    this.refreshTokens.set(familyId + ":next", { hash: pepperHash(next, this.pepper), familyId });
    return next;
  }

  authenticateDevice(sessionId: string, deviceId: string, secret: string, kind?: "laptop" | "phone"): boolean {
    if (typeof secret !== "string" || !secret) return false;
    const session = this.sessions.get(sessionId);
    const device = this.devices.get(deviceId);
    if (!session || !device || device.revoked || device.enrollmentId !== session.enrollmentId || (kind && device.kind !== kind)) return false;
    const hash = pepperHash(secret, this.pepper);
    return (this.refreshIndex().byFamily.get(device.familyId) || []).map((key) => this.refreshTokens.get(key)).some((record) => !!record && !record.used && record.familyId === device.familyId &&
      record.hash.length === hash.length && timingSafeEqual(Buffer.from(record.hash), Buffer.from(hash)));
  }

  ingestEvent(sessionId: string, seq: number, batchId: string, hash: string, payload: unknown) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "session", 404);
    if (!Number.isSafeInteger(seq) || seq < 1 || typeof batchId !== "string" || !batchId || batchId.length > 200 || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new ApiError("SCHEMA_REJECT", "invalid event envelope", 400);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new ApiError("SCHEMA_REJECT", "event payload must be an object", 400);
    // Integrity hints: consent and data minimisation before anything is stored (#123). Replays
    // compare the client's hash, never the payload, so the reduced payload stays consistent.
    let applyHint = false;
    if ((payload as { event_type?: unknown }).event_type === "LOCKDOWN") {
      const prepared = prepareLockdownEvent(this, sessionId, payload as Record<string, unknown>);
      payload = prepared.payload;
      applyHint = prepared.apply;
    }
    if ((payload as { event_type?: unknown }).event_type === "INTEGRITY_HINT") {
      const prepared = prepareIntegrityHint(this, sessionId, payload as Record<string, unknown>);
      payload = prepared.payload;
      applyHint = prepared.apply;
    }
    // Network status (network.ts): names hashed, addresses reduced to a subnet class, before storing.
    let applyNetwork = false;
    if ((payload as { event_type?: unknown }).event_type === "NETWORK_STATUS") {
      const prepared = prepareNetworkStatus(this, sessionId, payload as Record<string, unknown>);
      payload = prepared.payload;
      applyNetwork = prepared.apply;
    }
    const index = this.eventIndex();
    const seen = index.bySession.get(sessionId);
    const dup = seen?.get(seq);
    if (dup) {
      if (dup.hash !== hash) {
        this.nack(sessionId, seq, "HASH_MISMATCH");
        throw new ApiError("HASH_MISMATCH", "same seq different hash", 409);
      }
      return { duplicate: true, acked_through: this.cursors.get(sessionId) || 0 };
    }
    const acked = this.cursors.get(sessionId) || 0;
    // Everything at or below the contiguous cursor was received. Rows older than the
    // in-memory window live only in PostgreSQL, which keeps the original bytes: the
    // replay is checked against that durable row inside the same transaction, so a
    // different payload under a compacted seq is refused (EVENT_CONFLICT) before any ACK.
    if (seq <= acked) {
      this.persist(() => upsertEvent({ sessionId, seq, batchId, hash, payload, orgId: session.orgId, ackedThrough: acked }));
      return { duplicate: true, acked_through: acked };
    }
    if (seq > acked + RETENTION.maxSeqAhead) throw new ApiError("SEQ_GAP", "sequence is too far ahead of the acknowledged cursor; resend from the cursor", 409);
    if (index.byBatch.has(batchId)) throw new ApiError("CONFLICT", "batch", 409);
    let bytes: number;
    try { bytes = Buffer.byteLength(JSON.stringify(payload)); } catch { throw new ApiError("SCHEMA_REJECT", "event payload must be JSON", 400); }
    if (bytes > RETENTION.eventPayloadBytes) throw new ApiError("SCHEMA_REJECT", `event payload exceeds ${RETENTION.eventPayloadBytes} bytes`, 413);
    // Out-of-order rows are retained until their gap closes; bound them across all sessions.
    if (seq > acked + 1 && (index.pending + 1 > RETENTION.pendingEvents || index.pendingBytes + bytes > RETENTION.pendingBytes)) {
      throw new ApiError("QUOTA", "too many out-of-order events are waiting; resend from the acknowledged cursor in order", 429);
    }
    const event = { sessionId, seq, batchId, hash, payload, orgId: session.orgId };
    this.events.push(event);
    index.len = this.events.length;
    let seqs = seen;
    if (!seqs) index.bySession.set(sessionId, seqs = new Map());
    seqs.set(seq, event);
    index.byBatch.set(batchId, event);
    this.eventsIngested += 1;
    this.rawOutbox.push({ eventId: this.eventsIngested, offset: this.eventsIngested, sessionId, payload });
    trimFront(this.rawOutbox, RETENTION.rawOutbox);
    this.shadowScore(sessionId, seq, payload);
    let cursor = acked;
    while (seqs.has(cursor + 1)) cursor += 1;
    this.cursors.set(sessionId, cursor);
    if (seq > cursor) {
      index.pending += 1;
      index.pendingBytes += bytes;
      index.sizes.set(event, bytes);
    } else {
      // The gap closed: rows between the old and new cursor are no longer pending.
      for (let s = acked + 1; s <= cursor; s++) {
        const row = seqs.get(s);
        if (!row || row === event) continue;
        index.pending -= 1;
        index.pendingBytes -= index.sizes.get(row) ?? eventBytes(row.payload);
      }
    }
    this.countCamera(sessionId, payload);
    // Rate limited: if compaction cannot get below eventsHigh (many sessions at the
    // per-session floor), it must not run again for every new event.
    const high = Math.min(RETENTION.eventsHigh, Math.max(RETENTION.eventsMin, 2 * RETENTION.eventsPerSession * index.bySession.size));
    if (this.events.length > Math.max(high, (this.ix.compactedLen ?? 0) + RETENTION.compactEvery)) this.compactEvents();
    this.appendStream(session.examId, { op: "event", session_id: sessionId, seq });
    const kind = (payload as { event_type?: string }).event_type;
    if (kind === "BEACON_PLAYED") noteBeaconPlayed(this, sessionId);
    if (kind === "INTEGRITY_HINT" && applyHint) noteIntegrityHint(this, sessionId, seq, payload);
    if (kind === "NETWORK_LOCK") noteNetworkLock(this, sessionId, seq, payload);
    if (kind === "NETWORK_STATUS" && applyNetwork) noteNetworkStatus(this, sessionId, seq, payload);
    if (kind === "LOCKDOWN" && applyHint) noteLockdownEvent(this, sessionId, payload);
    if (kind && ["FACE_ABSENT", "MULTIPLE_FACES", "OBSERVATION_UNAVAILABLE"].includes(kind)) {
      session.observationSignal = { kind, at: Date.now() };
      this.appendStream(session.examId, { op: "upsert", session_id: sessionId, patch: { observation_signal: session.observationSignal } });
    }
    this.persist(() => upsertEvent({ ...event, ackedThrough: this.cursors.get(sessionId) || 0 }));
    // #127: the replay after a clean reconnect may now be complete.
    if (session.autoResume?.walThrough !== undefined) this.autoResume(sessionId);
    return { duplicate: false, acked_through: this.cursors.get(sessionId) || 0 };
  }

  private countCamera(sessionId: string, payload: unknown) {
    const row = payload as { event_type?: unknown; capability?: unknown } | null;
    const type = row?.event_type;
    const capability = row?.capability;
    const kind: keyof CameraFlags | undefined = type === "FACE_ABSENT" ? "absence" : type === "MULTIPLE_FACES" ? "multipleFaces"
      : type !== "OBSERVATION_UNAVAILABLE" ? undefined
      : capability === "screen" ? "screenUnavailable" : capability === "workspace" ? "workspaceUnavailable"
      : capability === "connection" ? "connectionInterrupted" : "unavailable";
    if (!kind) return;
    let flags = this.cameraFlags.get(sessionId);
    if (!flags) this.cameraFlags.set(sessionId, flags = { absence: 0, multipleFaces: 0, unavailable: 0 });
    flags[kind] = (flags[kind] || 0) + 1;
  }

  /**
   * Bound the checkpointed event list. Unacknowledged rows (above the contiguous
   * cursor) are always kept so gaps can still close; acknowledged rows are already
   * committed to PostgreSQL and only a recent window per session stays in memory.
   */
  compactEvents() {
    const bySession = new Map<string, EventRow[]>();
    for (const event of this.events) {
      let rows = bySession.get(event.sessionId);
      if (!rows) bySession.set(event.sessionId, rows = []);
      rows.push(event);
    }
    let keepAcked = RETENTION.eventsPerSession;
    const unacked = this.events.filter((event) => event.seq > (this.cursors.get(event.sessionId) || 0)).length;
    if (unacked + bySession.size * keepAcked > RETENTION.eventsLow) {
      keepAcked = Math.max(4, Math.floor(Math.max(0, RETENTION.eventsLow - unacked) / Math.max(1, bySession.size)));
    }
    const keep = new Set<EventRow>();
    for (const [sessionId, rows] of bySession) {
      const cursor = this.cursors.get(sessionId) || 0;
      const ackedRows = rows.filter((event) => event.seq <= cursor).sort((a, b) => a.seq - b.seq);
      for (const event of ackedRows.slice(-keepAcked)) keep.add(event);
      for (const event of rows) if (event.seq > cursor) keep.add(event);
    }
    this.events = this.events.filter((event) => keep.has(event));
    this.ix.compactedLen = this.events.length;
  }

  /** Camera-signal totals for review, maintained on ingest. */
  cameraSummary(sessionId: string): CameraFlags {
    return { absence: 0, multipleFaces: 0, unavailable: 0, ...this.cameraFlags.get(sessionId) };
  }

  /** Recent in-memory events for one session (newest last). */
  recentEvents(sessionId: string, limit = RETENTION.eventsPerSession) {
    const rows = [...(this.eventIndex().bySession.get(sessionId)?.values() || [])].sort((a, b) => a.seq - b.seq);
    return rows.slice(-limit);
  }

  nack(sessionId: string, seq: number, code: string) {
    this.rejections.push({ sessionId, seq, code });
    trimFront(this.rejections, RETENTION.rejections);
  }

  acceptCommand(ctx: StaffContext, sessionId: string, type: string, idempotencyKey: string, body: unknown) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, session.orgId);
    const perm = type === "EXAM_END" || type === "END" ? "exam.end" : type === "WARN" ? "session.warn" : type === "KICK" ? "session.terminate" : "session.command";
    this.require(ctx, perm);
    this.requireOnExam(ctx, perm, session.examId);
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200) throw new ApiError("VALIDATION", "idempotency key is required", 400);
    const commandTypes = ["EXAM_START", "EXAM_PAUSE", "EXAM_RESUME", "EXAM_END", "WARN", "REQUEST_CLIP", "UPDATE_POLICY", "KICK", "STOP_LIVE", "START", "PAUSE", "RESUME", "END"];
    if (!commandTypes.includes(type)) throw new ApiError("VALIDATION", "unknown command type", 400);
    const existing = this.sessionCommands(sessionId).find((c) => c.idempotencyKey === idempotencyKey);
    if (existing) {
      if (existing.type !== type || JSON.stringify(existing.body || {}) !== JSON.stringify(body || {})) throw new ApiError("CONFLICT", "idempotency key reused for another command", 409);
      return { ...existing, replay: true };
    }
    if (["EXAM_START", "START", "EXAM_RESUME", "RESUME"].includes(type) && this.exams.get(session.examId)?.status === "CLOSED") {
      throw new ApiError("CONFLICT", "This exam is closed.", 409);
    }
    if (["EXAM_START", "START"].includes(type)) this.requireGuardianConsent(session.enrollmentId);
    if (["EXAM_START", "START", "EXAM_RESUME", "RESUME"].includes(type)) {
      const blocker = this.assessmentBlocker(sessionId);
      if (blocker) throw new ApiError("CONFLICT", blocker, 409);
    }
    if (session.desired === "ENDED" || session.observed === "ENDED") throw new ApiError("CONFLICT", "ended sessions cannot be changed", 409);
    const lifecycleTypes = ["EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"];
    const lifecycleCommand = lifecycleTypes.includes(type);
    const matching = this.sessionCommands(sessionId).filter((command) => command.expectedObserved === session.desired && lifecycleTypes.includes(command.type));
    const retryable = matching.length > 0 && ["failed", "expired"].includes(matching.at(-1)!.status)
      && !this.pendingCommands(sessionId).some((command) => lifecycleTypes.includes(command.type));
    const startRetry = session.desired === "IN_EXAM" && ["READY", "DEGRADED"].includes(session.observed) && retryable;
    const pauseRetry = session.desired === "PAUSED" && session.observed === "IN_EXAM" && retryable;
    const resumeRetry = session.desired === "IN_EXAM" && session.observed === "PAUSED" && retryable;
    const proof = body && typeof body === "object" ? (body as { expected_control_generation?: unknown }).expected_control_generation : undefined;
    const recovery = session.desired === "IN_EXAM" && ["IN_EXAM", "DEGRADED"].includes(session.observed) && proof === session.controlGen;
    // Pre-exam checks (#101): every required step must have passed before the exam starts or
    // resumes. Recovering an interrupted, running session is not a new start and is not gated.
    // The phone the policy requires must be paired and talking to the server before a start (phone-pairing.ts).
    // In the exam, losing it is the phone gate's business (assessment.ts), not a start rule.
    if (["EXAM_START", "START"].includes(type)) assertPhoneReady(this, session);
    if (["EXAM_START", "START"].includes(type) || (["EXAM_RESUME", "RESUME"].includes(type) && !recovery)) assertPrechecksPassed(this, sessionId);
    // The phone's hotspot and the network lock, when the policy requires them (network.ts).
    if (["EXAM_START", "START"].includes(type) || (["EXAM_RESUME", "RESUME"].includes(type) && !recovery)) assertNetworkReady(this, sessionId);
    if (["EXAM_START", "START"].includes(type) && !["READY", "DEGRADED"].includes(session.desired) && !startRetry) throw new ApiError("CONFLICT", "session is not ready to start; pending commands cannot be duplicated", 409);
    if (["EXAM_PAUSE", "PAUSE"].includes(type) && session.desired !== "IN_EXAM" && !pauseRetry) throw new ApiError("CONFLICT", "only an active session can pause", 409);
    if (["EXAM_RESUME", "RESUME"].includes(type) && session.desired !== "PAUSED" && !resumeRetry && !recovery) throw new ApiError("CONFLICT", "resume requires a paused session or the current control generation for explicit recovery", 409);
    if (type === "UPDATE_POLICY") throw new ApiError("CONFLICT", "exam policy cannot be changed by session command", 409);
    if (type === "WARN") {
      const message = body && typeof body === "object" ? (body as { message?: unknown }).message : undefined;
      if (message !== undefined && (typeof message !== "string" || message.length > 500)) throw new ApiError("VALIDATION", "The warning message must be text of at most 500 characters.", 400);
    }
    return this.enqueueControl(session, type, idempotencyKey, body, lifecycleCommand, ctx.userId);
  }

  endSubmittedSession(sessionId: string, receipt: string) {
    const session = this.sessions.get(sessionId);
    if (!session || session.desired === "ENDED" || session.observed === "ENDED") return;
    this.enqueueControl(session, "EXAM_END", "submission:" + receipt, { source: "assessment_finalized" }, true);
  }

  private enqueueControl(session: NonNullable<ReturnType<Store["sessions"]["get"]>>, type: string,
    idempotencyKey: string, body: unknown, lifecycleCommand: boolean, actorId?: string) {
    const sessionId = session.id;
    if (lifecycleCommand) {
      for (const pending of this.pendingCommands(sessionId)) {
        if (!["EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"].includes(pending.type)) continue;
        pending.status = "expired";
        pending.result = { reason: "superseded by a newer authorized control command" };
        this.persist(() => upsertCommand(pending));
      }
    }
    if (type === "EXAM_START" || type === "START") session.desired = "IN_EXAM";
    if (type === "PAUSE" || type === "EXAM_PAUSE") session.desired = "PAUSED";
    if (type === "RESUME" || type === "EXAM_RESUME") session.desired = "IN_EXAM";
    if (type === "EXAM_END" || type === "END") session.desired = "ENDED";
    if (type === "KICK") session.desired = "BLOCKED";
    if (lifecycleCommand) { session.controlGen += 1; delete session.autoResume; this.syncExamClock(sessionId); }
    const id = uuid();
    const cmd = { id, sessionId, type, idempotencyKey, status: "accepted", orgId: session.orgId, createdAt: Date.now(), body, controlGen: session.controlGen, expectedObserved: session.desired };
    const index = this.commandIndex();
    this.commands.set(id, cmd);
    let rows = index.bySession.get(sessionId);
    if (!rows) index.bySession.set(sessionId, rows = []);
    rows.push(cmd);
    index.size = this.commands.size;
    for (const listener of commandListeners.get(this) || []) {
      try { listener(sessionId); } catch { /* delivery hints must never fail a command */ }
    }
    this.appendStream(session.examId, { op: "upsert", session_id: sessionId, patch: { last_command: type, desired: session.desired } });
    this.audit.push({ orgId: session.orgId, actorId, action: "command:" + type, payload: { sessionId, id, source: actorId ? "staff" : (body as { source?: unknown } | undefined)?.source === "auto_resume" ? "auto_resume" : "assessment" } });
    this.persist(async () => {
      await upsertSession(session);
      await upsertCommand({ ...cmd, body });
    });
    return cmd;
  }

  commandResult(sessionId: string, commandId: string, ok: boolean, observed: string, detail?: { displayed_at?: unknown }) {
    const cmd = this.commands.get(commandId);
    if (!cmd || cmd.sessionId !== sessionId) throw new ApiError("NOT_FOUND", "not found", 404);
    if (typeof ok !== "boolean") throw new ApiError("VALIDATION", "command result must be boolean", 400);
    const states = ["NEW", "ENROLLING", "PRECHECK", "READY", "DEGRADED", "IN_EXAM", "PAUSED", "BLOCKED", "ENDED"];
    if (!states.includes(observed)) throw new ApiError("VALIDATION", "unknown observed lifecycle", 400);
    if (cmd.status === "expired") throw new ApiError("CONFLICT", "expired command cannot be acknowledged", 409);
    if (["acked", "failed"].includes(cmd.status)) {
      const result = cmd.result as { ok: boolean; observed: string };
      if (result.ok !== ok || result.observed !== observed) throw new ApiError("CONFLICT", "command result is terminal", 409);
      return cmd;
    }
    const session = this.sessions.get(sessionId)!;
    const lifecycleCommand = ["EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"].includes(cmd.type);
    if (ok && lifecycleCommand && observed !== (cmd.expectedObserved || session.desired)) throw new ApiError("CONFLICT", "observed lifecycle disagrees with command target", 409);
    if (session.observed === "ENDED" && observed !== "ENDED") throw new ApiError("CONFLICT", "ended session is terminal", 409);
    cmd.status = ok ? "acked" : "failed";
    cmd.result = { ok, observed };
    if (cmd.type === "WARN" && ok) {
      // The device reports when the candidate was shown the warning; the server records when it heard.
      const displayedAt = typeof detail?.displayed_at === "number" && Number.isFinite(detail.displayed_at) ? detail.displayed_at : undefined;
      cmd.result = { ok, observed, displayed_at: displayedAt, received_at: Date.now() };
    }
    if (ok && lifecycleCommand && (cmd.controlGen === undefined || cmd.controlGen === session.controlGen)) {
      session.observed = observed;
      this.syncExamClock(sessionId);
    }
    this.appendStream(session.examId, { op: "upsert", session_id: sessionId, patch: { last_command_status: cmd.status, lifecycle: session.observed } });
    this.persist(async () => { await upsertSession(session); await upsertCommand(cmd); });
    return cmd;
  }

  appendStream(examId: string, payload: unknown) {
    const index = this.streamIndex();
    let rows = index.byExam.get(examId);
    const retainedMaximum = rows?.length ? rows[rows.length - 1].seq : 0;
    const seq = Math.max(this.streamCursors.get(examId) || 0, retainedMaximum) + 1;
    this.streamCursors.set(examId, seq);
    const row = { examId, seq, payload };
    this.examStream.push(row);
    if (!rows) index.byExam.set(examId, rows = []);
    rows.push(row);
    index.len = this.examStream.length;
    // Console delta history (#127): scaled to the seats like the events, 20 000 rows at most. A
    // console further behind gets SNAPSHOT_REQUIRED and reloads (deltas()).
    const streamHigh = Math.min(RETENTION.streamHigh, Math.max(RETENTION.streamMin, RETENTION.streamPerSession * this.sessions.size));
    if (this.examStream.length > streamHigh) this.examStream = this.examStream.slice(-Math.floor(streamHigh * 0.8));
    for (const listener of streamListeners.get(this) || []) {
      try { listener(examId, seq, payload); } catch { /* hints must never fail a write */ }
    }
    return seq;
  }

  snapshot(examId: string, opts?: { cursor?: number; limit?: number }) {
    const withThumbnail = new Set<string>();
    // Pre-exam check stills (ID card, placement) are never a live tile thumbnail.
    for (const m of this.media.values()) if (m.status === "verified" && !(m as { purpose?: string }).purpose) withThumbnail.add(m.sessionId);
    const sessions = [...this.sessions.values()].filter((s) => s.examId === examId).map((s) => {
      const en = this.enrollments.get(s.enrollmentId);
      return {
        session_id: s.id,
        display_name: en?.displayName,
        lifecycle: s.observed,
        desired: s.desired,
        connectivity: s.connectivity,
        attention: s.attention,
        observation_signal: s.observationSignal,
        connection_signal: s.connectionSignal,
        phone_signal: s.phoneSignal,
        stream_signal: s.streamSignal,
        /** Phone lockdown mode: the open sensor conditions (moved, to_ear, covered, magnetic, unavailable), signals.ts. */
        phone_sensors: phoneSensorState(s),
        desktop_ready: this.assessmentReady(s.id),
        /** False while the policy requires a phone that is not paired and connected: the start is refused. */
        phone_ready: phoneReadiness(this, s).ready,
        claim_owner: (s.claimUntil ?? 0) > Date.now() ? s.claimOwner ?? null : null,
        thumbnail_available: withThumbnail.has(s.id),
        /** Server-side risk score from AI findings (triage.ts); 0 when nothing was flagged. */
        risk: s.risk?.score ?? 0,
        /** Pre-exam checks (prechecks.ts): required, passed, needing review, ready. */
        checks: checksSummary(this, s),
      };
    });
    sessions.sort((a, b) => Number(b.lifecycle === "BLOCKED") - Number(a.lifecycle === "BLOCKED"));
    const cursor = Math.max(0, opts?.cursor || 0);
    const limit = Math.min(Math.max(opts?.limit || 200, 1), 500);
    const page = sessions.slice(cursor, cursor + limit);
    const seq = this.streamCursors.get(examId) || (this.streamIndex().byExam.get(examId)?.at(-1)?.seq ?? 0);
    return {
      exam_id: examId,
      stream_seq: seq,
      readiness: this.readiness(examId),
      /** Whether the AI checks are running (signals.ts): "down" is an exam-wide alarm. */
      ai_worker: aiWorkerStatus(this, examId),
      sessions: page,
      next_cursor: cursor + page.length,
      total: sessions.length,
    };
  }

  deltas(examId: string, afterSeq: number) {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new ApiError("VALIDATION", "invalid stream cursor", 400);
    const rows = this.streamIndex().byExam.get(examId) || [];
    const first = rows[0]?.seq;
    const current = this.streamCursors.get(examId) || 0;
    if (afterSeq > current || (current > afterSeq && (first === undefined || afterSeq < first - 1))) throw new ApiError("SNAPSHOT_REQUIRED", "stream history is no longer retained; reload the snapshot", 409);
    // Rows are in ascending seq order: binary search for the first newer row.
    let lo = 0, hi = rows.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid].seq > afterSeq) hi = mid; else lo = mid + 1; }
    return rows.slice(lo)
      .map((r) => {
        const p = (r.payload || {}) as { op?: string; session_id?: string; patch?: Record<string, unknown>; seq?: number };
        const op = p.op === "remove" || p.op === "heartbeat" || p.op === "event" || p.op === "upsert" ? p.op : "upsert";
        return {
          exam_id: examId,
          stream_seq: r.seq,
          op,
          session_id: p.session_id,
          patch: p.patch,
        };
      });
  }

  readiness(examId: string): "Incident" | "Blocked" | "Degraded" | "Ready" {
    const sess = [...this.sessions.values()].filter((s) => s.examId === examId);
    if (!sess.length) return "Blocked";
    if (sess.some((s) => s.observed === "BLOCKED")) return "Blocked";
    if (this.findings.size && [...this.findings.values()].some((f) => f.status !== "cleared" && sess.some((s) => s.id === f.sessionId))) return "Incident";
    if (sess.some((s) => s.desired !== "ENDED" && s.observed !== "ENDED" &&
        (s.connectivity !== "online" || s.observed === "DEGRADED" || !this.assessmentReady(s.id)))) return "Degraded";
    return "Ready";
  }

  claim(ctx: StaffContext, sessionId: string, ttlMs = 30_000) {
    this.require(ctx, "assignment.claim");
    const s = this.sessions.get(sessionId);
    if (!s) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, s.orgId);
    this.requireOnExam(ctx, "assignment.claim", s.examId);
    if (s.claimOwner && s.claimOwner !== ctx.userId && (s.claimUntil || 0) > Date.now()) {
      throw new ApiError("CONFLICT", "claimed", 409);
    }
    s.claimOwner = ctx.userId;
    s.claimUntil = Date.now() + ttlMs;
    this.leases.set(sessionId, { owner: ctx.userId, until: s.claimUntil });
    this.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "claim", payload: { sessionId } });
    return s;
  }

  handoff(ctx: StaffContext, sessionId: string, toUserId: string) {
    this.require(ctx, "assignment.claim");
    const s = this.sessions.get(sessionId);
    if (!s) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, s.orgId);
    this.requireOnExam(ctx, "assignment.claim", s.examId);
    if (!this.memberships.has(this.memKey(s.orgId, toUserId))) throw new ApiError("TENANT_DENIED", "handoff target is outside organization", 403);
    if (typeof toUserId !== "string" || !this.canOnExam(s.orgId, toUserId, "assignment.claim", s.examId)) {
      throw new ApiError("TENANT_DENIED", "Hand over only to staff who can handle candidates on this exam.", 403);
    }
    if (s.claimOwner !== ctx.userId || (s.claimUntil || 0) < Date.now()) throw new ApiError("CONFLICT", "an active claim is required for handoff", 409);
    s.claimOwner = toUserId;
    s.claimUntil = Date.now() + 30_000;
    this.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "handoff", payload: { sessionId, toUserId } });
    return s;
  }

  presignUpload(sessionId: string, contentType: string, bytes: number, sha256: string, kind: string) {
    if (bytes <= 0 || bytes > 5_000_000) throw new ApiError("VALIDATION", "size", 400);
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    // Nothing is stored for an erased or purged session (#150 item 3): retention never selects it again.
    if (sessionErased(this, session)) throw erasedError();
    const id = uuid();
    const key = `${session.orgId}/${sessionId}/${id}`;
    this.media.set(id, { id, orgId: session.orgId, sessionId, key, type: contentType, bytes, sha256, status: "pending_verification", attempts: 0 });
    return { asset_id: id, object_key: key, url: `/internal/object/${key}`, expires_s: 300 };
  }

  verifyMedia(assetId: string, headOk: boolean, hash: string, decodable: boolean) {
    const m = this.media.get(assetId);
    if (!m) throw new ApiError("NOT_FOUND", "not found", 404);
    if (!headOk || hash !== m.sha256 || !decodable) {
      m.status = "quarantined";
      this.deadLetter.push({ assetId, reason: "verification failed" });
      trimFront(this.deadLetter, RETENTION.deadLetter);
      return m;
    }
    m.status = "verified";
    return m;
  }

  signedThumbnail(ctx: StaffContext, sessionId: string) {
    this.require(ctx, "session.read");
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, session.orgId);
    this.requireOnExam(ctx, "session.read", session.examId);
    const asset = [...this.media.values()].reverse().find((m) => m.sessionId === sessionId && m.status === "verified" && !(m as { purpose?: string }).purpose);
    if (!asset) return { available: false };
    return { available: true, url: `/api/v1/media/${asset.id}/thumbnail`, expires_s: 0,
      received_at: (asset as typeof asset & { receivedAt?: string }).receivedAt };
  }

  livekitToken(ctx: StaffContext, sessionId: string, role: "publish" | "subscribe") {
    if (role !== "subscribe") throw new ApiError("AUTH_DENIED", "staff can only subscribe", 403);
    this.require(ctx, "session.live_view");
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, session.orgId);
    this.requireOnExam(ctx, "session.live_view", session.examId);
    const watched = [...this.sessions.values()].filter((s) => s.claimOwner === ctx.userId).length;
    if (role === "subscribe" && watched > 1) throw new ApiError("QUOTA", "one watched student", 507);
    this.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "livekit:" + role, payload: { sessionId } });
    return { room: `session-${sessionId}`, token: "lk_" + randomBytes(8).toString("hex"), role };
  }

  addFinding(ctx: StaffContext, sessionId: string, label: string, eventSeq?: number) {
    this.require(ctx, "review.annotate");
    const session = this.sessions.get(sessionId);
    if (!session) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, session.orgId);
    this.requireOnExam(ctx, "review.annotate", session.examId);
    // A human finding about an erased or purged session would be kept forever (#150 item 3).
    if (sessionErased(this, session)) throw erasedError();
    if (typeof label !== "string" || !label.trim() || label.length > 2000) throw new ApiError("VALIDATION", "finding note is required", 400);
    const id = uuid();
    this.findings.set(id, { id, sessionId, orgId: session.orgId, label, status: "provisional", actorId: ctx.userId, createdAt: Date.now() });
    this.revisions.push({ findingId: id, actorId: ctx.userId, label });
    // The author is the original reviewer of record, so an appeal can name them.
    this.reviewAssign.push({ findingId: id, reviewerId: ctx.userId, role: "original" });
    return this.findings.get(id)!;
  }

  assignReviewers(findingId: string, a: string, b: string) {
    if (a === b) throw new ApiError("VALIDATION", "two reviewers cannot be the same actor", 400);
    this.reviewAssign = this.reviewAssign.filter((row) => row.findingId !== findingId || row.role === "original");
    this.reviewAssign.push({ findingId, reviewerId: a, role: "reviewer" }, { findingId, reviewerId: b, role: "reviewer" });
  }

  findingReviewers(findingId: string) {
    const original = this.reviewAssign.find((row) => row.findingId === findingId && row.role === "original")?.reviewerId
      ?? this.findings.get(findingId)?.actorId;
    const assigned = [...new Set(this.reviewAssign.filter((row) => row.findingId === findingId && row.role !== "original").map((row) => row.reviewerId))];
    return { original, assigned };
  }

  /** A reviewer confirms or clears a provisional finding. */
  decideFinding(ctx: StaffContext, findingId: string, decision: unknown, note: unknown) {
    this.require(ctx, "review.annotate");
    const finding = this.findings.get(findingId);
    if (!finding) throw new ApiError("NOT_FOUND", "finding", 404);
    this.assertOrg(ctx, finding.orgId);
    this.requireOnExam(ctx, "review.annotate", this.findingExam(findingId));
    if (decision !== "confirmed" && decision !== "cleared") throw new ApiError("VALIDATION", "Choose confirm or clear.", 400);
    if (note !== undefined && (typeof note !== "string" || note.length > 2000)) throw new ApiError("VALIDATION", "The review note must be at most 2000 characters.", 400);
    if (finding.status !== "provisional") throw new ApiError("CONFLICT", "This finding has already been reviewed.", 409);
    // Only the two assigned reviewers decide (#116), and never whoever recorded the finding.
    const { assigned, original } = this.findingReviewers(findingId);
    if (!assigned.length) throw new ApiError("TENANT_DENIED", "Assign two reviewers before this finding is decided.", 403);
    if (!assigned.includes(ctx.userId)) throw new ApiError("TENANT_DENIED", "Only an assigned reviewer can decide this finding.", 403);
    if (ctx.userId === finding.actorId || ctx.userId === original) throw new ApiError("TENANT_DENIED", "The person who recorded this finding cannot decide it.", 403);
    finding.status = decision;
    finding.decidedBy = ctx.userId;
    finding.decidedAt = Date.now();
    finding.decisionNote = typeof note === "string" && note.trim() ? note.trim() : undefined;
    finding.revision = (finding.revision ?? 0) + 1;
    this.revisions.push({ findingId, actorId: ctx.userId, label: "decision:" + decision });
    this.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "finding." + decision, payload: { findingId } });
    return finding;
  }

  /** Only the assigned appeal reviewer, who is never the original reviewer, records the outcome. */
  decideAppeal(ctx: StaffContext, appealId: string, outcome: unknown, rationale: unknown) {
    this.require(ctx, "review.annotate");
    const appeal = this.appeals.get(appealId);
    const finding = appeal && this.findings.get(appeal.findingId);
    if (!appeal || !finding) throw new ApiError("NOT_FOUND", "appeal", 404);
    this.assertOrg(ctx, finding.orgId);
    this.requireOnExam(ctx, "review.annotate", this.findingExam(finding.id));
    if (outcome !== "upheld" && outcome !== "overturned" && outcome !== "modified") throw new ApiError("VALIDATION", "Choose upheld, overturned or modified.", 400);
    if (typeof rationale !== "string" || !rationale.trim() || rationale.length > 4000) throw new ApiError("VALIDATION", "Explain the decision in at most 4000 characters.", 400);
    if (!appeal.appealReviewer || appeal.appealReviewer !== ctx.userId) throw new ApiError("TENANT_DENIED", "Only the assigned appeal reviewer can record this decision.", 403);
    // Independence is re-derived from server records at decision time, not trusted from the appeal row.
    if (appeal.outcome) throw new ApiError("CONFLICT", "This appeal already has a decision.", 409);
    const excluded = new Set([...this.findingDecisionMakers(finding.id), ...(appeal.excluded || []), appeal.original]);
    if (excluded.has(ctx.userId)) throw new ApiError("TENANT_DENIED", "The original reviewer cannot decide the appeal.", 403);
    if ((finding.revision ?? 0) !== (appeal.findingRevision ?? 0) || (appeal.findingStatus !== undefined && finding.status !== appeal.findingStatus)
        || !Store.APPEALABLE.has(finding.status)) {
      throw new ApiError("CONFLICT", "The finding changed after this appeal was opened. Open a new appeal for the current decision.", 409);
    }
    appeal.outcome = outcome;
    appeal.rationale = rationale.trim();
    appeal.decidedBy = ctx.userId;
    appeal.decidedAt = Date.now();
    finding.status = outcome;
    finding.revision = (finding.revision ?? 0) + 1;
    this.revisions.push({ findingId: finding.id, actorId: ctx.userId, label: "appeal:" + outcome });
    this.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "appeal." + outcome, payload: { appealId, findingId: finding.id } });
    return appeal;
  }

  /** Staff in the organization holding a role, for people pickers. */
  staffWithRole(orgId: string, role: Role) {
    const ids = [...new Set(this.roles.filter((r) => r.orgId === orgId && r.role === role && !r.examId).map((r) => r.userId))];
    return ids.flatMap((id) => {
      const user = this.users.get(id);
      return user ? [{ user_id: id, name: user.name || user.email, email: user.email }] : [];
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Decided states an appeal may contest. Appeal outcomes are final. */
  static readonly APPEALABLE = new Set(["confirmed", "cleared"]);

  /** Everyone who authored or decided a finding, from server records only. */
  findingDecisionMakers(findingId: string): Set<string> {
    const finding = this.findings.get(findingId);
    const people = new Set<string>();
    if (finding?.actorId) people.add(finding.actorId);
    if (finding?.decidedBy) people.add(finding.decidedBy);
    for (const row of this.reviewAssign) if (row.findingId === findingId && row.role === "original") people.add(row.reviewerId);
    for (const row of this.revisions) if (row.findingId === findingId) people.add(row.actorId);
    return people;
  }

  /**
   * Open an appeal against the finding's current decision. `original` is an optional
   * client hint; it must name someone the server already records as author or decider.
   */
  appeal(findingId: string, original: string | undefined, appealReviewer: string) {
    const f = this.findings.get(findingId);
    if (!f) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertNotErased(f.sessionId);
    if (typeof appealReviewer !== "string" || !appealReviewer) throw new ApiError("VALIDATION", "Choose an appeal reviewer.", 400);
    const excluded = this.findingDecisionMakers(findingId);
    if (original !== undefined && original !== null && !excluded.has(original)) {
      throw new ApiError("VALIDATION", "The original reviewer does not match the finding's recorded author or decision.", 400);
    }
    if (excluded.has(appealReviewer)) throw new ApiError("VALIDATION", "appeal reviewer cannot be the original reviewer or a decider of this finding", 400);
    if (!Store.APPEALABLE.has(f.status)) throw new ApiError("CONFLICT", "Only a confirmed or cleared finding can be appealed.", 409);
    const revision = f.revision ?? 0;
    for (const other of this.appeals.values()) {
      if (other.findingId === findingId && (!other.outcome || (other.findingRevision ?? 0) === revision)) {
        throw new ApiError("CONFLICT", "This finding decision already has an appeal.", 409);
      }
    }
    const man = [...this.manifests.values()].find((m) => m.sessionId === f.sessionId);
    if (man) man.frozen = true;
    const id = uuid();
    this.appeals.set(id, { id, findingId, original: f.actorId ?? [...excluded][0] ?? "", appealReviewer, requestedAt: Date.now(),
      excluded: [...excluded], findingRevision: revision, findingStatus: f.status });
    return this.appeals.get(id)!;
  }

  /** Throws SESSION_ERASED (409) when the session's candidate was erased or its evidence purged (#150 item 3). */
  assertNotErased(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (session ? sessionErased(this, session) : this.privacy.purged[sessionId] !== undefined) throw erasedError();
  }

  /** The exam a finding belongs to, through its session. */
  findingExam(findingId: string): string {
    const finding = this.findings.get(findingId);
    const examId = finding && this.sessions.get(finding.sessionId)?.examId;
    if (!examId) throw new ApiError("NOT_FOUND", "not found", 404);
    return examId;
  }

  /** Whether the caller is an exam admin or lead invigilator on this exam (they choose reviewers and appeal reviewers). */
  isReviewLead(ctx: StaffContext, examId: string) {
    if (!this.hasExamScope(ctx, examId)) return false;
    const roles = this.examContext(ctx, examId).roles;
    return roles.includes("exam_admin") || roles.includes("lead_invigilator");
  }

  /** Reviewer and appeal-reviewer choices belong to an exam admin or lead invigilator on the finding's exam. */
  private requireReviewLead(ctx: StaffContext, examId: string) {
    this.assertExamScope(ctx, examId);
    if (this.isReviewLead(ctx, examId)) return;
    this.auditAccess({ orgId: ctx.orgId, actorId: ctx.userId, action: "deny:review.assign", payload: { examId } });
    throw new ApiError("TENANT_DENIED", "Only an exam administrator or lead invigilator on this exam can choose reviewers.", 403);
  }

  /**
   * Choose a finding's two reviewers (#116): the caller is an exam admin or lead on its exam and
   * names neither themselves nor the finding's author; both are reviewers on that exam.
   */
  assignFindingReviewers(ctx: StaffContext, findingId: string, a: unknown, b: unknown) {
    const finding = this.findings.get(findingId);
    if (!finding) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, finding.orgId);
    const examId = this.findingExam(findingId);
    this.requireReviewLead(ctx, examId);
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) throw new ApiError("VALIDATION", "Choose two reviewers.", 400);
    if (a === ctx.userId || b === ctx.userId) throw new ApiError("TENANT_DENIED", "You cannot assign yourself to review this finding.", 403);
    const { original } = this.findingReviewers(findingId);
    if ([finding.actorId, original].some((author) => author && (author === a || author === b))) {
      throw new ApiError("VALIDATION", "The person who recorded this finding cannot review it.", 400);
    }
    for (const user of [a, b]) {
      if (!this.canOnExam(finding.orgId, user, "review.annotate", examId)) throw new ApiError("TENANT_DENIED", "Each reviewer must be a reviewer on this exam.", 403);
    }
    if (finding.status !== "provisional") throw new ApiError("CONFLICT", "This finding has already been reviewed.", 409);
    this.assignReviewers(findingId, a, b);
    this.audit.push({ orgId: finding.orgId, actorId: ctx.userId, action: "finding.reviewers_assigned", payload: { findingId, reviewers: [a, b] } });
    return { ok: true };
  }

  /** Open an appeal (#116): an exam admin or lead on the finding's exam names a reviewer on that exam, never themselves. */
  openAppeal(ctx: StaffContext, findingId: string, original: unknown, appealReviewer: unknown) {
    const finding = this.findings.get(findingId);
    if (!finding) throw new ApiError("NOT_FOUND", "not found", 404);
    this.assertOrg(ctx, finding.orgId);
    const examId = this.findingExam(findingId);
    this.requireReviewLead(ctx, examId);
    // An appeal would block retention and erasure of a session that is already gone (#150 item 3).
    this.assertNotErased(finding.sessionId);
    if (original !== undefined && typeof original !== "string") throw new ApiError("VALIDATION", "invalid original reviewer", 400);
    if (typeof appealReviewer !== "string" || !appealReviewer) throw new ApiError("VALIDATION", "Choose an appeal reviewer.", 400);
    if (appealReviewer === ctx.userId) throw new ApiError("TENANT_DENIED", "You cannot name yourself as the appeal reviewer.", 403);
    if (!this.canOnExam(finding.orgId, appealReviewer, "review.annotate", examId)) {
      throw new ApiError("TENANT_DENIED", "The appeal reviewer must be a reviewer on this exam.", 403);
    }
    const appeal = this.appeal(findingId, original, appealReviewer);
    this.audit.push({ orgId: finding.orgId, actorId: ctx.userId, action: "appeal.opened", payload: { appealId: appeal.id, findingId, appealReviewer } });
    return appeal;
  }

  setAlias(alias: string, version: string, body: unknown) {
    this.modelRegistry.set(alias, { version, body });
  }

  /**
   * Exam scope: exam_admin covers every exam in the organisation; lead_invigilator, invigilator and
   * reviewer only see exams they are assigned to (staffAssignments).
   */
  hasExamScope(ctx: StaffContext, examId: string) {
    const exam = this.exams.get(examId);
    if (!exam || exam.orgId !== ctx.orgId) return false;
    return ctx.roles.includes("exam_admin") || this.staffAssignments.some((row) => row.examId === examId && row.userId === ctx.userId);
  }

  /**
   * The caller's permissions on one exam. exam_admin (an organisation role) keeps its
   * organisation-wide permissions; everyone else gets only the roles they are assigned on
   * that exam (and still hold in the organisation). Someone who is an invigilator and a
   * reviewer in the organisation but assigned to this exam only as reviewer cannot watch it.
   */
  examContext(ctx: StaffContext, examId: string): StaffContext {
    if (ctx.roles.includes("exam_admin")) return ctx;
    const exam = this.exams.get(examId);
    const held = new Set(ctx.roles);
    const roles = !exam || exam.orgId !== ctx.orgId ? [] : [...new Set(this.staffAssignments
      .filter((row) => row.examId === examId && row.userId === ctx.userId && held.has(row.role as Role))
      .map((row) => row.role as Role))];
    return { ...ctx, roles, permissions: new Set(roles.flatMap((role) => ROLE_PERMS[role] || [])) };
  }

  /** Exam scope plus `perm` from the roles that apply to this exam; returns the exam-scoped context. */
  requireOnExam(ctx: StaffContext, perm: string, examId: string): StaffContext {
    this.assertExamScope(ctx, examId);
    const scoped = this.examContext(ctx, examId);
    this.require(scoped, perm, examId);
    return scoped;
  }

  /** A staff member's organisation roles as a context without a sign-in, to check what they may do on an exam. */
  staffMember(orgId: string, userId: string): StaffContext {
    const roles = [...new Set(this.roles.filter((r) => r.orgId === orgId && r.userId === userId && !r.examId).map((r) => r.role))];
    return { userId, orgId, roles, permissions: new Set(roles.flatMap((role) => ROLE_PERMS[role] || [])) };
  }

  /** Whether a member of the organisation holds `perm` through the roles that apply on this exam. */
  canOnExam(orgId: string, userId: string, perm: string, examId: string) {
    if (!this.memberships.has(this.memKey(orgId, userId))) return false;
    const member = this.staffMember(orgId, userId);
    return this.hasExamScope(member, examId) && this.examContext(member, examId).permissions.has(perm);
  }

  /** Uniform 404 for exams outside the caller's organisation or assignments. */
  assertExamScope(ctx: StaffContext, examId: string) {
    if (this.hasExamScope(ctx, examId)) return;
    this.auditAccess({ orgId: ctx.orgId, actorId: ctx.userId, action: "deny:exam.scope", payload: { examId } });
    throw new ApiError("NOT_FOUND", "not found", 404);
  }

  private assignmentTarget(ctx: StaffContext, examId: string, userId: unknown, role: unknown) {
    this.require(ctx, "exam.write");
    const exam = this.exams.get(examId);
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    this.requireOnExam(ctx, "exam.write", examId);
    if (typeof role !== "string" || !(EXAM_ROLES as readonly string[]).includes(role)) {
      throw new ApiError("VALIDATION", `role must be one of ${EXAM_ROLES.join(", ")}`, 400);
    }
    if (typeof userId !== "string" || !this.memberships.has(this.memKey(exam.orgId, userId))) throw new ApiError("TENANT_DENIED", "staff not in org", 403);
    return { exam, userId, role };
  }

  /** Idempotent: assigning the same user and role twice keeps one row. */
  assignStaff(ctx: StaffContext, examId: string, userId: unknown, role: unknown) {
    const target = this.assignmentTarget(ctx, examId, userId, role);
    if (!this.roles.some((r) => r.orgId === target.exam.orgId && r.userId === target.userId && r.role === target.role && !r.examId)) {
      throw new ApiError("VALIDATION", "staff member does not hold this role in the organization", 400);
    }
    if (!this.staffAssignments.some((row) => row.examId === examId && row.userId === target.userId && row.role === target.role)) {
      this.staffAssignments.push({ examId, userId: target.userId, role: target.role });
      this.audit.push({ orgId: target.exam.orgId, actorId: ctx.userId, action: "exam.staff_assigned", payload: { examId, userId: target.userId, role: target.role } });
      notifyAccess(this);
    }
    return { examId, userId: target.userId, role: target.role };
  }

  unassignStaff(ctx: StaffContext, examId: string, userId: unknown, role: unknown) {
    const target = this.assignmentTarget(ctx, examId, userId, role);
    const before = this.staffAssignments.length;
    this.staffAssignments = this.staffAssignments.filter((row) => !(row.examId === examId && row.userId === target.userId && row.role === target.role));
    if (this.staffAssignments.length === before) throw new ApiError("NOT_FOUND", "assignment not found", 404);
    this.audit.push({ orgId: target.exam.orgId, actorId: ctx.userId, action: "exam.staff_unassigned", payload: { examId, userId: target.userId, role: target.role } });
    notifyAccess(this);
    return { examId, userId: target.userId, role: target.role, removed: true };
  }

  examStaff(examId: string) {
    return this.staffAssignments.filter((row) => row.examId === examId).map((row) => {
      const user = this.users.get(row.userId);
      return { user_id: row.userId, role: row.role, name: user?.name || user?.email };
    });
  }

  bulkCommands(ctx: StaffContext, sessionIds: string[], type: string, idempotencyKey: string, body: Record<string, unknown> = {}) {
    // Bulk recovery is still an explicit staff action. The server supplies each
    // session's current control generation so stale authorizations stay unusable.
    const recover = type === "RECOVER";
    const results = sessionIds.map((id, i) => {
      try {
        const session = this.sessions.get(id);
        if (recover && session && !(session.desired === "IN_EXAM" && ["IN_EXAM", "DEGRADED"].includes(session.observed))) {
          throw new ApiError("CONFLICT", "session is not interrupted", 409);
        }
        const commandBody = recover ? { expected_control_generation: session?.controlGen } : body;
        const cmd = this.acceptCommand(ctx, id, recover ? "EXAM_RESUME" : type, `${idempotencyKey}:${i}`, commandBody);
        return { session_id: id, ok: true, status: cmd.status, replay: !!(cmd as { replay?: boolean }).replay, command_id: cmd.id };
      } catch (err) {
        const e = err as ApiError & { steps?: string[] };
        return { session_id: id, ok: false, error: e.code || "UNAVAILABLE", ...(e.code ? { message: e.message } : {}), ...(e.steps ? { steps: e.steps } : {}) };
      }
    });
    return { results, all_ok: results.every((r) => r.ok) };
  }

  shadowScore(sessionId: string, seq: number, payload: unknown) {
    try {
      const p = (payload || {}) as Record<string, number>;
      const scores = {
        look_away: Number(Math.abs(p.gaze_h || 0) > 0.45),
        multi_face: Number((p.face_count || 1) > 1),
      };
      this.shadows.push({ sessionId, seq, scores });
      trimFront(this.shadows, RETENTION.shadows);
      return scores;
    } catch {
      return null;
    }
  }

  windowFeatures(sessionId: string, events: { t: number; gaze_h?: number; face_count?: number }[]) {
    const stride = 5;
    const win = 10;
    const out = [];
    for (let start = 0; start <= 60 - win; start += stride) {
      const slice = events.filter((e) => e.t >= start && e.t < start + win);
      const features = {
        gaze_h_mean: slice.length ? slice.reduce((a, e) => a + (e.gaze_h || 0), 0) / slice.length : 0,
        face_count_max: slice.reduce((a, e) => Math.max(a, e.face_count || 0), 0),
      };
      if ("fused_score" in features) throw new Error("leakage");
      this.windows.push({ sessionId, start, features });
      trimFront(this.windows, RETENTION.windows);
      out.push({ start, features });
    }
    return out;
  }

  /** Append a server-generated, timestamped event to the session timeline. */
  recordServerEvent(sessionId: string, eventType: string, details?: Record<string, unknown>, at = Date.now()) {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const timeline = session.timeline ??= [];
    const event: ServerTimelineEvent = { id: (timeline.at(-1)?.id ?? 0) + 1, at, event_type: eventType, source: "server", ...(details ? { details } : {}) };
    timeline.push(event);
    if (timeline.length > TIMELINE_LIMIT) timeline.splice(0, timeline.length - TIMELINE_LIMIT);
    const counter = eventType === "DISCONNECTED" ? "disconnected" : eventType === "PHONE_LOST" ? "phoneLost" : eventType === "PHONE_UNPAIRED" ? "phoneUnpaired" : undefined;
    if (counter) {
      let flags = this.cameraFlags.get(sessionId);
      if (!flags) this.cameraFlags.set(sessionId, flags = { absence: 0, multipleFaces: 0, unavailable: 0 });
      flags[counter] = (flags[counter] || 0) + 1;
    }
    const patch: Record<string, unknown> = {};
    if (CONNECTION_EVENTS.has(eventType)) patch.connection_signal = session.connectionSignal = { kind: eventType, at };
    if (PHONE_EVENTS.has(eventType)) patch.phone_signal = session.phoneSignal = { kind: eventType, at };
    if (STREAM_EVENTS.has(eventType)) {
      patch.stream_signal = session.streamSignal = { kind: eventType, at, ...(typeof details?.stream === "string" ? { stream: details.stream } : {}) };
    }
    if (Object.keys(patch).length) this.appendStream(session.examId, { op: "upsert", session_id: sessionId, patch });
    // Stream, phone and laptop loss become triage findings (signals.ts); AI_FLAG is a finding's own record.
    if (eventType !== "AI_FLAG") noteServerSignal(this, sessionId, eventType, details, at);
    return event;
  }

  /** Laptop connection opened or dropped, as seen by the gateway. */
  noteConnection(sessionId: string, online: boolean, reason?: string, at = Date.now(), details?: Record<string, unknown>) {
    const session = this.sessions.get(sessionId);
    if (!session || session.desired === "ENDED" || session.observed === "ENDED") return;
    const last = session.connectionSignal?.kind;
    if (online) {
      // A new socket (connGen > 1) or recovery from a recorded disconnect. A heartbeat
      // that resumes on the same socket only counts after a DISCONNECTED.
      if ((reason !== "heartbeat_resumed" && session.connGen > 1) || last === "DISCONNECTED") {
        this.recordServerEvent(sessionId, "RECONNECTED", { connection_generation: session.connGen, ...(reason ? { reason } : {}) }, at);
      }
    } else if (last !== "DISCONNECTED") {
      this.recordServerEvent(sessionId, "DISCONNECTED", reason || details ? { ...(reason ? { reason } : {}), ...details } : undefined, at);
    }
    // Same mutation as the connectivity change: the exam clock stops or restarts now.
    this.syncExamClock(sessionId, at);
  }

  /** True when a laptop's heartbeat has stopped for longer than the timeout. */
  presenceExpired(now = Date.now(), timeoutMs = HEARTBEAT_TIMEOUT_MS) {
    for (const p of this.presence.values()) if (p.online && now - p.ts > timeoutMs) return true;
    return false;
  }

  /**
   * Mark laptops offline whose heartbeat stopped. Records DISCONNECTED once
   * (reason heartbeat_timeout) and stops the exam clock, exactly like a socket close.
   */
  expirePresence(now = Date.now(), timeoutMs = HEARTBEAT_TIMEOUT_MS) {
    for (const [id, p] of this.presence) {
      if (!p.online || now - p.ts <= timeoutMs) continue;
      p.online = false;
      const session = this.sessions.get(id);
      if (!session) continue;
      session.connectivity = "offline";
      this.appendStream(session.examId, { op: "upsert", session_id: id, patch: { connectivity: "offline" } });
      this.noteConnection(id, false, "heartbeat_timeout", now, { last_heartbeat_at: p.ts });
    }
  }

  /** A phone polled phone-status. */
  notePhoneSeen(sessionId: string, deviceId: string, now = Date.now()) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.phoneSeenAt = now;
    if (session.phoneLost) {
      session.phoneLost = false;
      this.recordServerEvent(sessionId, "PHONE_RESTORED", { device_credential_id: deviceId }, now);
    }
    notePhoneBack(this, sessionId, now);
    notePhonePolled(this, sessionId);
  }

  /** Active exam sessions whose paired phone has stopped polling and is not yet flagged. */
  *phonesLost(now = Date.now()) {
    for (const session of this.sessions.values()) {
      if (session.phoneSeenAt === undefined || session.phoneLost) continue;
      if (session.desired !== "IN_EXAM" || session.observed !== "IN_EXAM") continue;
      if (now - session.phoneSeenAt < PHONE_LOST_AFTER_MS) continue;
      const paired = [...this.devices.values()].some((d) => d.kind === "phone" && !d.revoked && d.enrollmentId === session.enrollmentId);
      if (paired) yield session;
    }
  }

  /** Emit PHONE_LOST for active exams whose paired phone stopped polling. */
  sweepPhones(now = Date.now()) {
    sweepPhoneReady(this, now);
    for (const session of this.phonesLost(now)) {
      session.phoneLost = true;
      this.recordServerEvent(session.id, "PHONE_LOST", { last_seen_at: session.phoneSeenAt, silent_ms: now - (session.phoneSeenAt ?? now) }, now);
    }
  }

  /** The phone itself ends its pairing. Its credential stops working immediately. */
  unpairPhone(sessionId: string, deviceId: string) {
    const device = this.devices.get(deviceId);
    if (!device || device.kind !== "phone") throw new ApiError("AUTH_DENIED", "invalid phone credential", 401);
    device.revoked = true;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.phoneSeenAt = undefined;
    session.phoneLost = false;
    this.recordServerEvent(sessionId, "PHONE_UNPAIRED", { device_credential_id: deviceId, by: "phone" });
    this.audit.push({ orgId: session.orgId, action: "phone.unpaired", payload: { sessionId, deviceId } });
    publishPhoneReady(this, session);
  }

  freezeLegalHold(sessionId: string, actorId?: string) {
    const session = this.sessions.get(sessionId);
    if (session && !this.legalHold.has(sessionId)) {
      this.audit.push({ orgId: session.orgId, actorId, action: "legal_hold.placed", payload: { sessionId } });
    }
    this.legalHold.add(sessionId);
    const man = [...this.manifests.values()].find((m) => m.sessionId === sessionId);
    if (man) man.frozen = true;
    else this.manifests.set(sessionId, { id: sessionId, sessionId, frozen: true, body: {} });
  }

  retainOrDiscard(sessionId: string, now = Date.now(), retainMs = 90 * 86400_000) {
    if (this.legalHold.has(sessionId)) return { action: "hold" };
    const session = this.sessions.get(sessionId);
    if (!session) return { action: "missing" };
    return { action: "retain", until: now + retainMs };
  }

  reconcileInventory() {
    const keys = [...this.media.values()].map((m) => m.key);
    this.inventory = { keys, missing: [] };
    return this.inventory;
  }

  stopLive(sessionId: string, viewerId: string) {
    const set = this.liveViewers.get(sessionId) || new Set();
    set.delete(viewerId);
    this.liveViewers.set(sessionId, set);
    if (set.size === 0) {
      this.audit.push({ orgId: this.sessions.get(sessionId)?.orgId || "", action: "STOP_LIVE", payload: { sessionId } });
      return { stopped: true };
    }
    return { stopped: false, remaining: set.size };
  }

  startLive(sessionId: string, viewerId: string) {
    const set = this.liveViewers.get(sessionId) || new Set();
    set.add(viewerId);
    this.liveViewers.set(sessionId, set);
    this.audit.push({ orgId: this.sessions.get(sessionId)?.orgId || "", action: "START_LIVE", payload: { sessionId, viewerId } });
    return { viewers: set.size };
  }

  pollHealth() {
    const checks = this.health();
    this.healthSnap = { ts: Date.now(), checks };
    return { ...checks, redis_ttl_s: 30, source: this.redisDown ? "postgres" : "redis" };
  }

  health() {
    if (process.env.DATABASE_URL) void pingPostgres();
    return {
      postgres: postgresStatus(),
      redis: this.redisDown ? "down" : process.env.REDIS_URL ? "unverified" : "disabled",
      object: process.env.EVIDENCE_DIR ? "configured" : "unconfigured",
      livekit: process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET ? "configured" : "unconfigured",
      fanout: this.redisDown ? "degraded" : "local",
    };
  }

  platformView() {
    return {
      tenant_blind: true,
      exams: this.exams.size,
      sessions: this.sessions.size,
      agents_online: [...this.presence.values()].filter((p) => p.online).length,
      event_partitioning: this.eventPartitioning,
      kafka: this.kafkaEnabled,
      checks: this.pollHealth(),
    };
  }
}

export const globalStore = new Store(process.env.TOKEN_PEPPER || "dev-pepper");
