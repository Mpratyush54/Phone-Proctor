import { randomUUID } from "node:crypto";
import { LIFECYCLE_TYPES, type Store } from "./store.js";
import { mediaPolicy } from "./media.js";
import { consentGranted, consentWithdrawn, integrityAllowed, integrityAuditAllowed, latestConsents, type ConsentCapability, type ConsentDevice } from "./consent-gate.js";
import { supervisionLapsedAt } from "./supervision.js";
import { persistItem, recordEpisode, type FindingDetails, type FindingSource, type FindingType, type TriageItem } from "./triage.js";
import { networkWork, type NetworkState } from "./network.js";

/**
 * Network lock and hotspot timing (network.ts). Here rather than in network.ts, which imports this
 * module: the condition specs below need them while the modules load.
 */
export const NETWORK_TIMING = {
  /** A lock that should be on and is not counts after this long (a release racing a staff pause does not). */
  lockOffGraceMs: 30_000,
  /** A required lock must report within this long of the exam going live, or the server notes it. */
  lockFirstReportMs: 2 * 60_000,
  /** A hotspot report older than this is not used to allow a start. */
  statusStaleMs: 3 * 60_000,
  /** Not on the phone's hotspot counts after this long (a Wi-Fi roam does not). */
  hotspotGraceMs: 30_000,
  /** Extra devices on the hotspot count after this long (ARP entries of a device that just left linger). */
  extraDevicesAfterMs: 60_000,
  /** A data spike counts when the laptop reports it sustained this long. */
  spikeSustainMs: 60_000,
  /** A cleared hotspot, device or spike condition must stay clear this long before its episode ends. */
  networkCloseAfterMs: 60_000,
} as const;

/**
 * Signals the AI worker cannot see, turned into triage findings (#115 gap 2, #118).
 *
 * - Laptop integrity hints (agent/integrity.py, INTEGRITY_HINT events): more than one display,
 *   remote access, a virtual machine, a virtual camera, another app's window hidden from capture
 *   (app name only). Only with the candidate's laptop.integrity consent (#123, prepareIntegrityHint).
 *   From laptop.integrity.v2 on, also the running-app and device audit (desktop pp-core audit.rs,
 *   docs/desktop-app/integrity-audit-spec.md): unsigned apps, blocked apps, script engines,
 *   remote-desktop connections, Bluetooth/virtual audio, capture cards, USB storage, mirrored displays.
 * - Exam page signals (candidate page → POST /candidate/signal): the page hidden or out of full
 *   screen beyond a short grace period, and blocked copy/paste attempts.
 * - Stream and device loss the server observes itself: the phone lost or unpaired, the laptop
 *   offline beyond a grace period, the webcam, screen or phone desk-view stream gone.
 * - AI worker liveness: no worker poll for 30 s while candidates are taking a live-media exam.
 * - Consent withdrawn mid-exam for a capability the exam requires (#128): CONSENT_WITHDRAWN, queued
 *   medium at once.
 * - Repeated short losses (#128): a stream lost again and again, each time under its grace period,
 *   or the exam page left again and again for under 5 s. Each short loss is an instant in the
 *   timeline (low confidence, `reason: brief`); a frequency or cumulative rule opens an episode
 *   (`reason: intermittent` for streams, `reason: frequent` for the exam page).
 *
 * Hints and page signals come from the candidate's own device. They are review signals, never
 * proof: a stream that stops, never starts, reports nothing or contradicts itself is noted too.
 *
 * Each condition is an episode that opens while it holds (after `openAfterMs`) and closes when a
 * later report clears it. A clear must hold for `closeAfterMs` before the episode ends, so a value
 * that flaps back within that window stays one episode.
 */

export const SIGNAL_TIMING = {
  /** A hint condition must stay clear this long before its episode ends (flapping debounce). */
  hintCloseAfterMs: 60_000,
  /** The laptop re-sends its hints at least every minute (agent/remote.py); this much silence while online is a gap. */
  hintStaleMs: 3 * 60_000,
  /** The first hint is expected within this long of the session going live. */
  hintFirstMs: 2 * 60_000,
  /** The exam page may be hidden or leave full screen this long before it counts. */
  windowGraceMs: 5_000,
  windowCloseAfterMs: 10_000,
  /** Copy/paste attempts this close together are one episode. */
  clipboardMergeMs: 2 * 60_000,
  /** A laptop disconnect counts after this long (a short network blip does not). */
  disconnectGraceMs: 30_000,
  /** A laptop reporting itself DEGRADED in the exam counts after this long (#121). */
  degradedGraceMs: 30_000,
  /** A lost webcam or screen stream counts after this long (a quick republish does not). */
  streamGraceMs: 15_000,
  /** No AI worker poll for longer than this during a live exam raises the alarm. */
  workerSilentMs: 30_000,
  /**
   * Sub-grace stream toggling (#128): this many losses of one watched stream within
   * `intermittentCountWindowMs`, or (with at least three losses, so one long loss is not counted twice) more than `intermittentShare` of the
   * last `intermittentShareWindowMs` absent, opens STREAM_LOST with `reason: intermittent`.
   */
  intermittentCount: 3,
  intermittentCountWindowMs: 2 * 60_000,
  intermittentShare: 0.3,
  intermittentShareWindowMs: 5 * 60_000,
  /**
   * Exam page left in short bursts (#128): this many leaves within `windowFrequentWindowMs`, or more
   * than `windowAwayCumulativeMs` away in total within it over at least three leaves, opens EXAM_WINDOW_LEFT with `reason: frequent`.
   */
  windowFrequentCount: 5,
  windowFrequentWindowMs: 5 * 60_000,
  windowAwayCumulativeMs: 30_000,
  /**
   * Whole-exam totals (#133): more than this many leaves, or more than `examAwayTotalMs` away, over
   * the whole exam opens EXAM_WINDOW_LEFT with `reason: cumulative` (leaves spread out enough to stay
   * under the 5-minute rule, e.g. 4.9 s every 81 s, still reach staff).
   */
  examLeaveTotal: 10,
  examAwayTotalMs: 60_000,
  /** A loss or leave shorter than its grace period is an instant in the timeline with this confidence (little risk on its own). */
  briefConfidence: 0.2,
  /** A page signal is dated at most this long before its arrival (#136, signalTime). */
  maxBackdateMs: 30_000,
  /** A batch of brief blurs may reach this far back (the page sends one at least every few seconds while blurs go on). */
  maxBriefBackdateMs: 2 * 60_000,
  /**
   * After a resume, the page reports where it stands only once it is active again (the laptop's
   * acknowledgement, then its next poll, #137 F2): a leave that went on through the pause opens only
   * after the page says it is still away, or after its grace plus this long without a report.
   */
  resumeReportMs: 10_000,
  /**
   * A focus-only leave opens this much after its grace on the clock (#139 J7-2): the page holds a
   * return RETURN_MERGE_MS (1 s, admin window-focus.ts) before sending it, so a loss just under the
   * grace would otherwise open a full leave before its return arrives. A return dated past the grace
   * still opens the leave when it arrives.
   */
  focusReturnWaitMs: 2_000,
} as const;

/**
 * A media-server outage (#144 L1): at least `minSessions` of an exam's candidates, and `fraction` of
 * those taking it, with a required stream lost within `windowMs` of now (a LiveKit restart, or most
 * of a room dropping together). One exam-wide system item replaces their per-candidate STREAM_LOST
 * episodes while it lasts. A stream still lost when it ends counts from then, after `settleMs` more
 * (clients republish) plus the usual grace.
 */
export const MEDIA_OUTAGE = { minSessions: 5, fraction: 0.5, windowMs: 60_000, settleMs: 30_000,
  /**
   * #146 item 1: the candidates' own losses are never enough. The alarm is raised only on server-side
   * evidence: a room listing of this exam that failed (LiveKit API error, noteMediaFault) within
   * `faultMs`, or a drop across the organisation or the whole server of at least `scopeMinSessions`
   * live-media sessions and `fraction` of them (as MASS_OUTAGE in assessment.ts), which a few
   * colluding candidates in one exam cannot reach.
   */
  faultMs: 2 * 60_000, scopeMinSessions: 20,
  /**
   * A loss is held back at most this long (#146 item 1); after that it counts on its own, from then.
   * #150 item 1: also each session's budget per alarm, the total time any of its losses were held
   * back while that alarm was up (a stream that comes back and drops again does not start afresh),
   * and how long the alarm itself lasts without fresh server evidence (a fault within `faultMs`, or a
   * drop across the organisation or the server).
   */
  maxHoldMs: 3 * 60_000 } as const;

/**
 * Phone lockdown mode (SDD §12.6, restored 2026-11-29): the paired phone's sensor telemetry. The phone
 * sends compact per-second features (how much it moved, how far it turned from where it lay when the
 * exam started, proximity near or far, a light bucket, the magnetic field's change from its start), in
 * batches about every `intervalMs`. The server alone decides what they mean: a condition must hold, on
 * the samples' own time, for its open time before it opens, and stay clear for its clear time before
 * it ends (the same hysteresis as the other signals). All of them are review signals from the
 * candidate's own device: confidence below 1, never an automatic item on their own, never a fail.
 * Documented in docs/detection-limits.md ("Phone sensors").
 */
export const PHONE_SENSORS = {
  /** The phone sends a batch this often (told in each answer, `interval_s`). */
  intervalMs: 5_000,
  /** One request from one phone at most this often (offline batches go up to 12 at a time). */
  minRequestGapMs: 2_000,
  /** The first batch is expected this long after the phone should be sending (exam start, resume, laptop back). */
  firstMs: 60_000,
  /** No batch for this long while the phone should be sending: "stopped". */
  staleMs: 30_000,
  /** A sample is dated at most this far back (offline batches); never before a sample already taken. */
  maxBackdateMs: 10 * 60_000,
  /** PHONE_MOVED: turned this many degrees from its exam-start position, or moving (linear acceleration RMS, m/s²) this much. */
  movedTiltDeg: 20,
  movedMotion: 1.5,
  movedOpenMs: 3_000,
  movedCloseMs: 30_000,
  /** PHONE_TO_EAR: proximity near with the phone raised at least this far from its position. */
  toEarTiltDeg: 35,
  toEarOpenMs: 2_000,
  toEarCloseMs: 10_000,
  /** PHONE_COVERED: light bucket at most this (0: under 5 lx) and proximity near, while the server sees the phone camera dark. */
  coveredLightMax: 0,
  coveredOpenMs: 10_000,
  coveredCloseMs: 15_000,
  /** MAGNETIC_ANOMALY: the field's magnitude changed this many µT from its exam-start value. */
  magneticDeltaUt: 40,
  magneticOpenMs: 5_000,
  magneticCloseMs: 30_000,
  /** The phone's own report. */
  confidence: 0.8,
  /** Recent samples kept per session (the latest values for staff); deleted when the session ends. */
  recentKept: 30,
} as const;

/**
 * The server could not list this exam's LiveKit room (#146 item 1): server-side evidence of a
 * media-server outage. Kept in memory (liveSignals), beside the reconcile pass that saw it.
 */
export function noteMediaFault(store: Store, examId: string, at = Date.now()) {
  const faults = store.liveSignals.mediaFaults;
  faults.set(examId, Math.max(faults.get(examId) ?? 0, at));
}

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;

type Spec = { type: FindingType; source: FindingSource; detector: string; openAfterMs: number; closeAfterMs: number; confidence: number };
const T = SIGNAL_TIMING;
/** Condition kinds. Client-reported hints carry less than full confidence. */
const SPECS: Record<string, Spec> = {
  MULTI_MONITOR: { type: "MULTI_MONITOR", source: "laptop", detector: "laptop-hints", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.9 },
  REMOTE_CONTROL: { type: "REMOTE_CONTROL", source: "laptop", detector: "laptop-hints", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.8 },
  VM: { type: "VM", source: "laptop", detector: "laptop-hints", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.8 },
  VIRTUAL_CAMERA: { type: "VIRTUAL_CAMERA", source: "laptop", detector: "laptop-hints", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.7 },
  HIDDEN_OVERLAY: { type: "HIDDEN_OVERLAY", source: "laptop", detector: "laptop-hints", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.9 },
  // The running-app and device audit (laptop.integrity.v2): the laptop's own report.
  UNSIGNED_APP: { type: "UNSIGNED_APP", source: "laptop", detector: "laptop-audit", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.7 },
  BLOCKED_APP: { type: "BLOCKED_APP", source: "laptop", detector: "laptop-audit", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.8 },
  SCRIPT_ENGINE: { type: "SCRIPT_ENGINE", source: "laptop", detector: "laptop-audit", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.7 },
  AUDIO_DEVICE: { type: "AUDIO_DEVICE", source: "laptop", detector: "laptop-audit", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.7 },
  CAPTURE_DEVICE: { type: "CAPTURE_DEVICE", source: "laptop", detector: "laptop-audit", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.7 },
  USB_STORAGE: { type: "USB_STORAGE", source: "laptop", detector: "laptop-audit", openAfterMs: 0, closeAfterMs: T.hintCloseAfterMs, confidence: 0.7 },
  HINTS_UNAVAILABLE: { type: "HINTS_UNAVAILABLE", source: "server", detector: "hint-stream", openAfterMs: 0, closeAfterMs: 0, confidence: 1 },
  EXAM_WINDOW_LEFT: { type: "EXAM_WINDOW_LEFT", source: "exam_page", detector: "exam-page", openAfterMs: T.windowGraceMs, closeAfterMs: T.windowCloseAfterMs, confidence: 0.9 },
  PHONE_LOST: { type: "PHONE_LOST", source: "server", detector: "phone-presence", openAfterMs: 0, closeAfterMs: 0, confidence: 1 },
  PHONE_UNPAIRED: { type: "PHONE_UNPAIRED", source: "server", detector: "phone-presence", openAfterMs: 0, closeAfterMs: 0, confidence: 1 },
  LAPTOP_DISCONNECTED: { type: "LAPTOP_DISCONNECTED", source: "server", detector: "laptop-presence", openAfterMs: T.disconnectGraceMs, closeAfterMs: 0, confidence: 1 },
  STREAM_LOST: { type: "STREAM_LOST", source: "server", detector: "media-webhook", openAfterMs: T.streamGraceMs, closeAfterMs: 0, confidence: 1 },
  // The laptop's own report, so not full confidence; the server sees it held (lifecycle state).
  LAPTOP_DEGRADED: { type: "LAPTOP_DEGRADED", source: "laptop", detector: "laptop-lifecycle", openAfterMs: T.degradedGraceMs, closeAfterMs: 0, confidence: 0.9 },
  // #128: repeated short losses and leaves (each under its grace period), and consent withdrawn mid-exam.
  STREAM_INTERMITTENT: { type: "STREAM_LOST", source: "server", detector: "media-webhook", openAfterMs: 0, closeAfterMs: 0, confidence: 0.9 },
  EXAM_WINDOW_FREQUENT: { type: "EXAM_WINDOW_LEFT", source: "exam_page", detector: "exam-page", openAfterMs: 0, closeAfterMs: 0, confidence: 0.9 },
  // #133: whole-exam totals; once crossed it stays open until the candidate's exam ends.
  EXAM_WINDOW_CUMULATIVE: { type: "EXAM_WINDOW_LEFT", source: "exam_page", detector: "exam-page", openAfterMs: 0, closeAfterMs: 0, confidence: 0.9 },
  // Granted again and withdrawn again within 2 minutes stays one episode (no flood of findings).
  CONSENT_WITHDRAWN: { type: "CONSENT_WITHDRAWN", source: "server", detector: "consent", openAfterMs: 0, closeAfterMs: 2 * 60_000, confidence: 1 },
  // Laptop network lock and phone hotspot (network.ts). The laptop's own reports, so below full confidence;
  // a required lock that never reports is the server's own observation.
  NETWORK_LOCK_UNAVAILABLE: { type: "NETWORK_LOCK_UNAVAILABLE", source: "laptop", detector: "network-lock", openAfterMs: 0, closeAfterMs: 0, confidence: 0.9 },
  NETWORK_LOCK_OFF: { type: "NETWORK_LOCK_OFF", source: "laptop", detector: "network-lock", openAfterMs: NETWORK_TIMING.lockOffGraceMs, closeAfterMs: 0, confidence: 0.9 },
  NETWORK_LOCK_UNREPORTED: { type: "NETWORK_LOCK_OFF", source: "server", detector: "network-lock", openAfterMs: 0, closeAfterMs: 0, confidence: 1 },
  NETWORK_LOCK_TAMPERED: { type: "NETWORK_LOCK_TAMPERED", source: "laptop", detector: "network-lock", openAfterMs: 0, closeAfterMs: 0, confidence: 0.9 },
  NOT_ON_HOTSPOT: { type: "NOT_ON_HOTSPOT", source: "laptop", detector: "network-hotspot", openAfterMs: NETWORK_TIMING.hotspotGraceMs,
    closeAfterMs: NETWORK_TIMING.networkCloseAfterMs, confidence: 0.8 },
  HOTSPOT_EXTRA_DEVICES: { type: "HOTSPOT_EXTRA_DEVICES", source: "laptop", detector: "network-hotspot", openAfterMs: NETWORK_TIMING.extraDevicesAfterMs,
    closeAfterMs: NETWORK_TIMING.networkCloseAfterMs, confidence: 0.7 },
  NETWORK_DATA_SPIKE: { type: "NETWORK_DATA_SPIKE", source: "laptop", detector: "network-traffic", openAfterMs: NETWORK_TIMING.spikeSustainMs,
    closeAfterMs: NETWORK_TIMING.networkCloseAfterMs, confidence: 0.6 },
  // Phone lockdown mode (PHONE_SENSORS): the open time is applied on the samples' own time (noteSensorSample), so 0 here.
  PHONE_MOVED: { type: "PHONE_MOVED", source: "phone", detector: "phone-sensors", openAfterMs: 0, closeAfterMs: PHONE_SENSORS.movedCloseMs, confidence: PHONE_SENSORS.confidence },
  PHONE_TO_EAR: { type: "PHONE_TO_EAR", source: "phone", detector: "phone-sensors", openAfterMs: 0, closeAfterMs: PHONE_SENSORS.toEarCloseMs, confidence: PHONE_SENSORS.confidence },
  PHONE_COVERED: { type: "PHONE_COVERED", source: "phone", detector: "phone-sensors", openAfterMs: 0, closeAfterMs: PHONE_SENSORS.coveredCloseMs, confidence: PHONE_SENSORS.confidence },
  MAGNETIC_ANOMALY: { type: "MAGNETIC_ANOMALY", source: "phone", detector: "phone-sensors", openAfterMs: 0, closeAfterMs: PHONE_SENSORS.magneticCloseMs, confidence: PHONE_SENSORS.confidence },
  PHONE_SENSORS_UNAVAILABLE: { type: "PHONE_SENSORS_UNAVAILABLE", source: "server", detector: "phone-sensor-stream", openAfterMs: 0, closeAfterMs: 0, confidence: 1 },
};
const DETECTOR_VERSION = "1";
const specOf = (key: string) => SPECS[key.split(":")[0]];

/** `waitMs`: opens this much later than its grace period (a leave resumed before the page could report, #137 F2). */
/**
 * `outage`: a STREAM_LOST held back by a media-server outage (#144 L1, mediaWork), from `heldAt`; it opens only
 * once the outage is over or MEDIA_OUTAGE.maxHoldMs passed (then `capped`: never held back again, #146).
 * Also a LAPTOP_DISCONNECTED held while the server confirms the laptop's outage (#147 item 3): it opens
 * only once the confirmation lapses (end of the reconnect window, or a gateway drop no longer confirmed).
 */
type Condition = { since: number; details: FindingDetails; episodeId?: string; clearedAt?: number; waitMs?: number; outage?: true;
  heldAt?: number; capped?: true };
/**
 * A period away (a stream lost, the exam page left): from, and to once it is over. `resumed`: the
 * live clock of a leave that lasted through a pause, restarted on resume (#135); not a new leave.
 */
type Span = { from: number; to?: number; resumed?: boolean;
  /** A stream loss that was part of a media-server outage (#144 L1): not counted by the intermittent rule. */
  outage?: true };
/**
 * `unreported`: a leave restarted on resume that the page has not reported on since (#137 F2).
 * `silent`: the page was not away when it stopped being active, and has not reported since it became
 * active again (#139 G4): a leave may have begun while it was not listening. Not counted as a leave
 * (nor its time) unless its episode opens or the page reports it is away.
 * #141 J9-1: an `unreported` span counts (its time, and toward the frequent and whole-exam rules) only once
 * confirmed: the page reports it is away, its episode opens on the clock, or, for a leave whose episode
 * went on through the pause, `confirmAt` passes (its grace plus resumeReportMs) with no report.
 * `stoppedAt`: when the leave's clock stopped at the pause (a first report that it is back ends the episode
 * there). `first`: the leave's first live start, before the pause (`left_at` on its episode, J9-3).
 */
type LeaveSpan = Span & { unreported?: boolean; silent?: boolean; confirmAt?: number; stoppedAt?: number; first?: number };
export type SignalState = {
  conditions: Record<string, Condition>;
  hints?: { lastAt: number; lastSeq: number; last: Record<string, unknown>; conflict?: { fields: string[]; at: number } };
  /** `leaves`: recent periods away from the exam page (#128), for the frequency and cumulative rule. */
  /** `focus`: the exam window lost focus (another window in front, #133). `total`: whole-exam leaves and time away (closed leaves). */
  /**
   * `paused`: the page stopped being active (#135; #139: also when it was not away), so its live clock stopped.
   * `lastAt`: the latest page signal's time (#136). `silent`: since when the page, active again, owes its first report (#139 G4).
   */
  /** `stopped`: the leave whose clock stopped at the pause (#141): when, and its first live start; for the resume. */
  window?: { hidden?: number; fullscreen?: number; focus?: number; leaves?: LeaveSpan[]; total?: { leaves: number; awayMs: number; first: number };
    paused?: boolean; lastAt?: number; silent?: number; stopped?: { at?: number; first: number } };
  /** Recent losses per watched stream (#128), for the intermittent rule. */
  streams?: Record<string, Span[]>;
  clipboard?: { episodeId: string; firstAt: number; lastAt: number; count: number };
  /** Windows exam lockdown attempts, grouped per 2 minutes (noteLockdownEvent). */
  lockdown?: { episodeId: string; firstAt: number; lastAt: number; version: number; attempts: number; keys: string[]; returns: number;
    secureDesktop: number; ctrlAltDel: number; virtualDesktop?: number };
  /**
   * Apps the candidate said they could not close before a locked exam (LOCKDOWN `other_apps`,
   * noteLockdownEvent): reported before the exam is live, raised as APPS_LEFT_OPEN once it is.
   * `raised`: the names already in a finding.
   */
  appsLeftOpen?: { apps: string[]; at: number; raised: string[] };
  /**
   * Hold budget under one media-outage alarm (#150 item 1): `alarm` names it (item id and its start),
   * `usedMs` the time its losses were held back before, `from` since when one is held back now.
   */
  outageHold?: { alarm: string; usedMs: number; from?: number };
  /** Network lock and hotspot reports from the laptop, and the phone's hotspot (network.ts). Network names are kept hashed only. */
  network?: NetworkState;
  /** Phone lockdown telemetry (PHONE_SENSORS): what was received, the latest samples and the open-time clocks. */
  sensors?: SensorState;
};

const examOpen = (store: Store, s: SessionRow) => store.exams.get(s.examId)?.status === "OPEN";
const ended = (s: SessionRow) => s.desired === "ENDED" || s.observed === "ENDED";
/** The candidate is meant to be taking the exam (the laptop may be offline or degraded). */
const live = (store: Store, s: SessionRow) => s.desired === "IN_EXAM" && !ended(s) && examOpen(store, s);
/**
 * The laptop's offline time is server-confirmed (#144 G1): its attempt is offline as part of a
 * gateway-wide drop or the server's own outage (assessment.ts MASS_OUTAGE, accrueClock).
 */
function gatewayOutage(store: Store, s: SessionRow) {
  return confirmedOffline(store, s) !== undefined;
}
/**
 * The attempt's confirmed offline record, if the laptop's outage is server-confirmed now. Staff
 * approving the time (approve_credit) also sets `confirmed`, for the clock only (#153 item 2): it is
 * not the server's confirmation, which always comes with a gateway drop (`drop`), a reconnect window
 * (`confirmedUntil`) or its start (`confirmedFrom`). An approved outage keeps its risk.
 */
function confirmedOffline(store: Store, s: SessionRow) {
  const attempt = store.examAttempts.get(s.enrollmentId);
  const offline = attempt && attempt.sessionId === s.id && !attempt.receipt ? attempt.offline : undefined;
  return offline?.confirmed === true && (offline.drop === true || offline.confirmedUntil !== undefined || offline.confirmedFrom !== undefined)
    ? offline : undefined;
}
/** When a phone or re-scan gate began on the session's attempt: the candidate page then shows "paused" (assessment.ts viewAttempt). */
function gatedSince(store: Store, s: SessionRow): number | undefined {
  const attempt = store.examAttempts.get(s.enrollmentId);
  if (!attempt || attempt.sessionId !== s.id || attempt.receipt || !attempt.gates) return undefined;
  const times = [attempt.gates.phone_lost, attempt.gates.rescan_required].filter((t): t is number => t !== undefined);
  return times.length ? Math.min(...times) : undefined;
}
/**
 * Since when the page has waited for live supervision (#139 J7-3): the supervision grace ran out
 * (assessment.ts viewAttempt shows `awaiting_supervision`), or the attempt's clock is held for it.
 */
function supervisionWaitSince(store: Store, s: SessionRow, now: number): number | undefined {
  const attempt = store.examAttempts.get(s.enrollmentId);
  if (!attempt || attempt.sessionId !== s.id || attempt.receipt) return undefined;
  const held = attempt.hold?.reason === "supervision_lost" ? attempt.hold.since : undefined;
  const lapsed = supervisionLapsedAt(store, s.id, attempt.startedAt, now);
  return held === undefined ? lapsed : lapsed === undefined ? held : Math.min(held, lapsed);
}
/**
 * The candidate's exam page is active and listening (#137 F1), by the page's own rule (assessment.ts
 * viewAttempt): in the exam on both sides, not held by a gate, and not waiting for supervision (#139).
 * The leave clock runs only then.
 */
const pageActive = (store: Store, s: SessionRow, now: number) => live(store, s) && s.observed === "IN_EXAM" && gatedSince(store, s) === undefined
  && supervisionWaitSince(store, s, now) === undefined;
const inExam = (store: Store, s: SessionRow) => s.desired === "IN_EXAM" && s.observed === "IN_EXAM" && examOpen(store, s);
const state = (s: SessionRow): SignalState => s.signals ??= { conditions: {} };
/** For network.ts: the same condition machinery as the laptop hints (hold, release). */
export const signalState = state;
export const signalLive = live;
export const signalInExam = inExam;

// ---------------------------------------------------------------- condition episodes

function report(store: Store, s: SessionRow, key: string, c: Condition, phase: "start" | "end", now: number) {
  const spec = specOf(key);
  recordEpisode(store, s, {
    findingKey: `${c.episodeId}:${phase}`, episodeId: c.episodeId!, type: spec.type, phase, confidence: spec.confidence,
    startedAt: c.since, ...(phase === "end" ? { endedAt: c.clearedAt } : {}), detector: spec.detector, detectorVersion: DETECTOR_VERSION,
    details: c.details, source: spec.source,
  }, now);
}

/** A leave seen only as lost focus (#139 J7-2): its return may still be held on the page. */
const focusOnly = (key: string, c: Condition) => key === "EXAM_WINDOW_LEFT" && same(c.details.how, ["focus_lost"]);
/**
 * How long after `since` a condition opens. `clock`: decided on the clock, with no report of its end
 * yet, so a focus-only leave also waits for a return the page may still hold (focusReturnWaitMs).
 */
const openAfter = (key: string, c: Condition, clock = true) =>
  specOf(key).openAfterMs + (c.waitMs ?? 0) + (clock && focusOnly(key, c) ? T.focusReturnWaitMs : 0);

/** Open or close one condition's episode if its time has come. `clock`: see openAfter. */
function settle(store: Store, s: SessionRow, key: string, now: number, clock = true) {
  const st = state(s);
  const c = st.conditions[key];
  if (!c) return;
  const spec = specOf(key);
  // Held back by a media outage while the candidate left the exam (paused, ended): it never opens.
  if (c.outage && !c.episodeId && !live(store, s) && !keptOffline(key, c, s)) { delete st.conditions[key]; holdEnded(s, now); return; }
  if (!c.episodeId && c.clearedAt === undefined && !c.outage && now - c.since >= openAfter(key, c, clock)) {
    if (!live(store, s)) { delete st.conditions[key]; return; }
    // Offline in a gateway-wide outage the server confirmed (#144 G1): not the candidate's doing, no episode.
    // Held (#147 item 3): if the confirmation lapses while the laptop is still offline, it counts from then.
    if (key === "LAPTOP_DISCONNECTED" && gatewayOutage(store, s)) { c.outage = true; return; }
    c.episodeId = `sig-${key.replace(/[^A-Za-z0-9_-]/g, "_")}-${c.since}-${randomUUID().slice(0, 8)}`;
    report(store, s, key, c, "start", now);
    // A silent span now counted (#140 R8-2), or a resumed span confirmed (#141 J9-1): the frequent and
    // whole-exam flags follow the new count.
    if (key === "EXAM_WINDOW_LEFT" && confirmUnreported(s)) followLeaveRules(store, s, st.window!, now);
  }
  if (c.episodeId && c.clearedAt !== undefined && now - c.clearedAt >= spec.closeAfterMs) {
    delete st.conditions[key];
    report(store, s, key, c, "end", now);
  }
}

function settleDue(store: Store, s: SessionRow, key: string, c: Condition, now: number) {
  const spec = specOf(key);
  return (!c.episodeId && c.clearedAt === undefined && !c.outage && now - c.since >= openAfter(key, c))
    || (!!c.episodeId && c.clearedAt !== undefined && now - c.clearedAt >= spec.closeAfterMs)
    || ended(s) || (!c.episodeId && !live(store, s) && !keptOffline(key, c, s));
}

/**
 * A LAPTOP_DISCONNECTED held while the server confirms the laptop's outage survives a staff pause
 * (#153 item 3): the laptop sends no new DISCONNECTED, so it is kept until the confirmation lapses
 * with the candidate back in the exam (then it counts as usual), the laptop returns, or the session ends.
 */
const keptOffline = (key: string, c: Condition, s: SessionRow) => key === "LAPTOP_DISCONNECTED" && !!c.outage && !c.episodeId && !ended(s);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The condition holds (from `since`, when it is new). New conditions open only while the candidate is taking the exam. */
export function hold(store: Store, s: SessionRow, key: string, since: number, details: FindingDetails, now = since) {
  const st = state(s);
  let c = st.conditions[key];
  if (!c) {
    if (!live(store, s)) return;
    c = st.conditions[key] = { since, details };
  } else {
    delete c.clearedAt;
    if (!same(c.details, details)) {
      c.details = details;
      const episode = c.episodeId ? s.ai?.episodes.find((e) => e.id === c!.episodeId) : undefined;
      if (episode) episode.details = details;
    }
  }
  settle(store, s, key, Math.max(now, since));
}

/** The condition no longer holds at `at`. Before its grace period it leaves no trace. */
export function release(store: Store, s: SessionRow, key: string, at: number) {
  const st = state(s);
  const c = st.conditions[key];
  if (!c) return;
  // Its end is known: past the grace it opens now, whatever the clock was still waiting for (#139 J7-2).
  settle(store, s, key, at, false);
  if (!st.conditions[key]) return;
  if (!c.episodeId) { delete st.conditions[key]; if (c.outage) holdEnded(s, at); return; }
  c.clearedAt ??= at;
  settle(store, s, key, at);
}

function instant(store: Store, s: SessionRow, type: FindingType, source: FindingSource, detector: string, at: number, details: FindingDetails, now: number,
  confidence = 1, endedAt = at) {
  const episodeId = `sig-${type}-${at}-${randomUUID().slice(0, 8)}`;
  recordEpisode(store, s, { findingKey: `${episodeId}:instant`, episodeId, type, phase: "instant", confidence, startedAt: at, endedAt,
    detector, detectorVersion: DETECTOR_VERSION, details, source }, now);
}

// ---------------------------------------------------------------- repeated short periods away (#128)

/** Time within [from, to] covered by the spans (an open span lasts until `to`). */
function covered(spans: readonly Span[], from: number, to: number) {
  let total = 0;
  for (const span of spans) total += Math.max(0, Math.min(span.to ?? to, to) - Math.max(span.from, from));
  return total;
}

/** Keep only spans that still matter to a window of `windowMs` ending at `now` (and at most 50). */
function trimSpans(spans: Span[], now: number, windowMs: number) {
  const kept = spans.filter((span) => (span.to ?? Infinity) > now - windowMs).slice(-50);
  if (kept.length !== spans.length) spans.splice(0, spans.length, ...kept);
}

type Facts = { since: number; details: FindingDetails };

/** Whether a stream's recent losses add up to toggling: the facts for its episode, or undefined. */
function intermittentFacts(spans: readonly Span[] | undefined, now: number): Facts | undefined {
  if (!spans?.length) return undefined;
  const recent = spans.filter((span) => !span.outage && span.from <= now && (span.to ?? Infinity) > now - T.intermittentShareWindowMs);
  const counted = recent.filter((span) => span.from > now - T.intermittentCountWindowMs);
  const absent = covered(recent, now - T.intermittentShareWindowMs, now);
  if (counted.length < T.intermittentCount && !(recent.length >= 3 && absent > T.intermittentShare * T.intermittentShareWindowMs)) return undefined;
  return { since: recent[0].from, details: { reason: "intermittent", losses: recent.length, absent_s: Math.round(absent / 1000) } };
}

/**
 * Whether the exam page was left often or long enough: the facts for its episode, or undefined. Dated
 * `now` (#139): a new episode opens when the threshold is crossed, so its counts are as of its own
 * time; the first leave in the window is a detail (`first_at`).
 */
function frequentFacts(spans: readonly LeaveSpan[] | undefined, now: number): Facts | undefined {
  if (!spans?.length) return undefined;
  // A silent or unconfirmed resumed span is not a leave until the page or the clock says so (#139 G4, #141 J9-1).
  const recent = spans.filter((span) => !span.silent && !span.unreported && span.from <= now && (span.to ?? Infinity) > now - T.windowFrequentWindowMs);
  const away = covered(recent, now - T.windowFrequentWindowMs, now);
  // A leave's clock restarted after a pause is the same leave (#135).
  const count = recent.filter((span) => !span.resumed).length;
  if (count < T.windowFrequentCount && !(count >= 3 && away > T.windowAwayCumulativeMs)) return undefined;
  return { since: now, details: { reason: "frequent", leaves: count, away_s: Math.round(away / 1000), first_at: recent[0].from } };
}

type WindowState = NonNullable<SignalState["window"]>;
/**
 * Whether the whole exam's leaves add up (#133): the facts for its episode, or undefined. An ongoing
 * leave counts until now. Dated `now`, when the total is crossed (#139), with the first leave as `first_at`.
 */
function cumulativeFacts(w: WindowState | undefined, now: number): Facts | undefined {
  const total = w?.total;
  if (!total) return undefined;
  const open = w.leaves?.at(-1);
  const away = total.awayMs + (open && open.to === undefined && !open.silent && !open.unreported ? Math.max(0, now - open.from) : 0);
  if (total.leaves <= T.examLeaveTotal && away <= T.examAwayTotalMs) return undefined;
  return { since: now, details: { reason: "cumulative", leaves: total.leaves, away_s: Math.round(away / 1000), first_at: total.first } };
}

/**
 * Open or release a rule-driven condition (`key`) from its current facts, on the clock (a window
 * moving on). Its details are refreshed by the events themselves, not here. With `apply` false only
 * says whether something would change (signalsDue must not mutate).
 */
function follow(store: Store, s: SessionRow, key: string, facts: Facts | undefined, now: number, apply = true) {
  const c = s.signals?.conditions[key];
  if (facts ? !live(store, s) || !!c : !c) return false;
  if (apply) {
    if (facts) hold(store, s, key, facts.since, facts.details, now);
    else release(store, s, key, now);
  }
  return true;
}

// ---------------------------------------------------------------- laptop integrity hints

/** The original hints (agent/integrity.py, laptop.integrity.v1). */
const BASE_HINT_FIELDS = ["monitor_count", "remote_session", "remote_tools", "hypervisor", "virtual_cameras", "capture_excluded_windows"] as const;
/**
 * The running-app and device audit (desktop pp-core audit.rs, docs/desktop-app/integrity-audit-spec.md),
 * kept only from a laptop whose candidate agreed to laptop.integrity.v2 or later (integrityAuditAllowed).
 */
export const AUDIT_HINT_FIELDS = ["display_targets", "untrusted_processes", "blocked_apps", "script_engines", "remote_connections", "audio_devices",
  "capture_devices", "usb_storage"] as const;
const HINT_FIELDS = [...BASE_HINT_FIELDS, ...AUDIT_HINT_FIELDS] as const;
type HintField = typeof HINT_FIELDS[number];
const UNKNOWN = Symbol("unknown");
const INVALID = Symbol("invalid");
/**
 * The exam app's own process names. Its windows are capture-protected on purpose
 * (agent/desktop_client.py), but the agent leaves them out itself, by process tree and image path
 * (agent/integrity.py, #124): a process name is the candidate's to choose, so it never whitelists a
 * window here. A reported window under one of these names is another process using the exam app's
 * name, which is itself suspicious (`impersonation`).
 */
const EXAM_APP = /^(phone-proctor(-preview)?|qtwebengineprocess)(\.exe)?$/i;
const MAX_NAMES = 10;
const text = (value: unknown, max = 80) => String(value).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const names = (value: unknown) => Array.isArray(value) && value.every((v) => typeof v === "string") ? value.slice(0, MAX_NAMES).map((v) => text(v)) : INVALID;
/** Capture-excluded windows marked as impersonating the exam app (see EXAM_APP), from the last parse. */
const impersonated = new WeakSet<string[]>();

/**
 * Capture-excluded windows: objects (`process`, `title`; an `app` or `name` field instead of
 * `process` is accepted, and `title` may be absent, #123) or plain app names. Every window is
 * reported; none is whitelisted by name.
 */
function excludedWindows(value: unknown) {
  if (!Array.isArray(value) || !value.every((w) => typeof w === "string" || (w && typeof w === "object" && !Array.isArray(w)))) return INVALID;
  let impersonation = false;
  const list = (value as (string | Record<string, unknown>)[]).slice(0, MAX_NAMES).map((w) => {
    const row = typeof w === "string" ? { process: w } : w;
    const process = text(row.process ?? row.app ?? row.name ?? "unknown process", 60);
    if (row.impersonation === true || EXAM_APP.test(process)) impersonation = true;
    // App names only: window titles are never used or kept (#123, data minimisation).
    return process;
  });
  if (impersonation) impersonated.add(list);
  return list;
}

/** Signature states the laptop reports for an app outside the trusted publishers. */
export const APP_SIGNATURE_STATUSES = ["unsigned", "invalid", "untrusted_signer"] as const;
/** Block-list categories the laptop reports (audit.rs BLOCKLIST; script engines come as `script_engines`). */
export const BLOCKED_APP_CATEGORIES = ["browser", "chat", "ai", "remote", "recorder", "vm"] as const;
/** The kind of folder an untrusted app runs from (pp-sysaudit Location); the path itself is never sent. */
export const APP_LOCATIONS = ["system", "program_files", "packaged", "temp", "user_profile", "removable", "network", "other", "unknown"] as const;
export const AUDIO_KINDS = ["bluetooth", "virtual", "loopback"] as const;
export const REMOTE_PROTOCOLS = ["rdp", "vnc", "teamviewer", "anydesk"] as const;
/** Rows of a list field the server keeps (the laptop sends at most 20). */
const MAX_AUDIT_ROWS = 20;

type UntrustedApp = { name: string; status: typeof APP_SIGNATURE_STATUSES[number]; signer?: string; location?: typeof APP_LOCATIONS[number] };
type BlockedApp = { name: string; category: typeof BLOCKED_APP_CATEGORIES[number]; has_window: boolean; connections?: number };
type RemoteConnection = { process: string; port: number; protocol: string; direction: "inbound" | "outbound" };
type AudioDevice = { name: string; kind: typeof AUDIO_KINDS[number] };

const isRow = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | undefined => typeof v === "string" && (list as readonly string[]).includes(v) ? v as T : undefined;
const count = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;

/** A list of objects, each kept by `row` (undefined: the whole field is invalid). */
function rows<T>(value: unknown, row: (r: Record<string, unknown>) => T | undefined): T[] | typeof INVALID {
  if (!Array.isArray(value) || !value.every(isRow)) return INVALID;
  const out: T[] = [];
  for (const r of value.slice(0, MAX_AUDIT_ROWS)) {
    const kept = row(r);
    if (kept === undefined) return INVALID;
    out.push(kept);
  }
  return out;
}

const untrustedRow = (r: Record<string, unknown>): UntrustedApp | undefined => {
  const status = oneOf(APP_SIGNATURE_STATUSES, r.status);
  if (typeof r.name !== "string" || !status || (r.signer !== undefined && typeof r.signer !== "string")) return undefined;
  // An unknown folder kind (a newer app) is kept as "other" rather than refusing the row.
  const location = r.location === undefined ? undefined : oneOf(APP_LOCATIONS, r.location) ?? "other";
  return { name: text(r.name, 60), status, ...(typeof r.signer === "string" ? { signer: text(r.signer) } : {}), ...(location ? { location } : {}) };
};
const blockedRow = (r: Record<string, unknown>): BlockedApp | undefined => {
  const category = oneOf(BLOCKED_APP_CATEGORIES, r.category);
  const connections = r.connections === undefined ? undefined : count(r.connections, 100_000);
  if (typeof r.name !== "string" || !category || typeof r.has_window !== "boolean" || (r.connections !== undefined && connections === undefined)) return undefined;
  return { name: text(r.name, 60), category, has_window: r.has_window, ...(connections !== undefined ? { connections } : {}) };
};
const connectionRow = (r: Record<string, unknown>): RemoteConnection | undefined => {
  const port = count(r.port, 65_535);
  const direction = oneOf(["inbound", "outbound"] as const, r.direction);
  if (typeof r.process !== "string" || port === undefined || !direction) return undefined;
  return { process: text(r.process, 60), port, protocol: oneOf(REMOTE_PROTOCOLS, r.protocol) ?? "other", direction };
};
const audioRow = (r: Record<string, unknown>): AudioDevice | undefined => {
  const kind = oneOf(AUDIO_KINDS, r.kind);
  return typeof r.name === "string" && kind ? { name: text(r.name, 60), kind } : undefined;
};

function parseField(field: HintField, value: unknown) {
  if (value === "unknown" || value === undefined) return UNKNOWN;
  switch (field) {
    case "monitor_count":
    case "display_targets": return Number.isInteger(value) && (value as number) >= (field === "monitor_count" ? 1 : 0) && (value as number) <= 64 ? value as number : INVALID;
    case "remote_session":
    case "hypervisor": return typeof value === "boolean" ? value : INVALID;
    case "remote_tools":
    case "virtual_cameras":
    case "script_engines":
    case "capture_devices":
    case "usb_storage": return names(value);
    case "capture_excluded_windows": return excludedWindows(value);
    case "untrusted_processes": return rows(value, untrustedRow);
    case "blocked_apps": return rows(value, blockedRow);
    case "remote_connections": return rows(value, connectionRow);
    case "audio_devices": return rows(value, audioRow);
  }
}

/** Only the known keys of each row of an audit field (rows the server cannot read are kept as they are, and flagged as conflicting). */
function minimalAudit(field: typeof AUDIT_HINT_FIELDS[number], value: unknown) {
  const keep = { untrusted_processes: ["name", "status", "signer", "location"], blocked_apps: ["name", "category", "has_window", "connections"],
    remote_connections: ["process", "port", "protocol", "direction"], audio_devices: ["name", "kind"] } as Record<string, string[]>;
  const keys = keep[field];
  if (!keys || !Array.isArray(value)) return value;
  return value.slice(0, MAX_AUDIT_ROWS).map((row) => isRow(row) ? Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]])) : row);
}

/**
 * What the server keeps of an INTEGRITY_HINT event (#123), before it is stored anywhere (event
 * log, raw outbox, signal state). Without a granted laptop.integrity record (consent-gate.ts) the
 * hints are refused: only a stub keeps the event sequence intact. With it, each hidden window is
 * reduced to its app name (and the capture-affinity flag): a title an older laptop app still sends
 * is dropped on arrival, because the app name is enough to raise the review signal and a title can
 * reveal private content (a chat partner, a document name, a medical result).
 *
 * The running-app and device audit (AUDIT_HINT_FIELDS and its `process_summary` counts) is kept only
 * when the candidate agreed to laptop.integrity.v2 or later, the notice that names it; each of its
 * rows keeps only its known keys. A laptop whose candidate agreed to laptop.integrity.v1 keeps
 * sending the original six hints.
 */
export function prepareIntegrityHint(store: Store, sessionId: string, payload: Record<string, unknown>): { payload: Record<string, unknown>; apply: boolean } {
  if (!integrityAllowed(store, sessionId)) return { payload: { event_type: "INTEGRITY_HINT", withheld: "no_consent" }, apply: false };
  const hints = payload.hints;
  if (!hints || typeof hints !== "object" || Array.isArray(hints)) return { payload, apply: true };
  const kept: Record<string, unknown> = { ...hints };
  const windows = kept.capture_excluded_windows;
  if (Array.isArray(windows)) {
    kept.capture_excluded_windows = windows.map((w) => {
      if (!w || typeof w !== "object" || Array.isArray(w)) return w;
      const row = w as { process?: unknown; affinity?: unknown };
      return { ...(row.process !== undefined ? { process: row.process } : {}), ...(row.affinity !== undefined ? { affinity: row.affinity } : {}) };
    });
  }
  const audit = integrityAuditAllowed(store, sessionId);
  for (const field of AUDIT_HINT_FIELDS) {
    if (!(field in kept)) continue;
    if (audit) kept[field] = minimalAudit(field, kept[field]);
    else delete kept[field];
  }
  if ("process_summary" in kept) {
    const summary = kept.process_summary;
    if (audit && isRow(summary)) {
      kept.process_summary = Object.fromEntries(["total", "trusted", "unsigned", "invalid", "untrusted_signer", "unverified"]
        .map((k) => [k, count(summary[k], 100_000)]).filter(([, v]) => v !== undefined));
    } else delete kept.process_summary;
  }
  let changed = payload.changed;
  if (!audit && Array.isArray(changed)) changed = changed.filter((f) => !(AUDIT_HINT_FIELDS as readonly unknown[]).includes(f));
  return { payload: { ...payload, hints: kept, ...(changed !== undefined ? { changed } : {}) }, apply: true };
}

/**
 * Which blocked apps count (BLOCKED_APP). Chat, meeting and recording apps count whenever they run:
 * one minimised to the tray still shows messages or records. A browser counts when it shows a window
 * (on any virtual desktop): Edge and Chrome keep window-less background processes on many laptops.
 * AI assistants count whenever they run (a local model works behind the network lock). Remote-access
 * apps are REMOTE_CONTROL, virtual-machine guest tools VM.
 */
export function blockedAppsThatCount(list: readonly BlockedApp[]): BlockedApp[] {
  return list.filter((a) => a.category === "chat" || a.category === "ai" || a.category === "recorder" || (a.category === "browser" && a.has_window));
}

/**
 * One INTEGRITY_HINT event (store.ingestEvent). Hints are applied in sequence order; an older
 * event that arrives after a newer one changes nothing.
 */
export function noteIntegrityHint(store: Store, sessionId: string, seq: number, payload: unknown, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s || ended(s)) return;
  const st = state(s);
  const body = (payload ?? {}) as { hints?: unknown; changed?: unknown; observed_at?: unknown };
  if (st.hints && seq <= st.hints.lastSeq) return;
  const previous = st.hints;
  // The laptop's own clock places a late (buffered) hint; it can never move time backwards or ahead.
  const floor = Math.max(previous?.lastAt ?? 0, now - 10 * 60_000);
  const observed = typeof body.observed_at === "number" && Number.isFinite(body.observed_at) ? body.observed_at * 1000 : now;
  const at = Math.min(now, Math.max(floor, observed));
  const hints = body.hints && typeof body.hints === "object" && !Array.isArray(body.hints) ? body.hints as Record<string, unknown> : undefined;
  // Every earlier event has arrived: a value that changed must be in the changed list.
  const inOrder = (store.cursors.get(sessionId) ?? 0) >= seq;
  st.hints = { lastAt: at, lastSeq: seq, last: hints ? Object.fromEntries(HINT_FIELDS.map((f) => [f, hints[f]])) : {} };
  if (!store.liveSignals.hintWatch.has(sessionId)) store.liveSignals.hintWatch.set(sessionId, at);

  const values = Object.fromEntries(HINT_FIELDS.map((f) => [f, hints ? parseField(f, hints[f]) : INVALID])) as Record<HintField, unknown>;
  const conflicting = new Set<string>(HINT_FIELDS.filter((f) => values[f] === INVALID));
  if (!hints) conflicting.add("hints");
  if (hints && previous && inOrder && Array.isArray(body.changed)) {
    for (const f of HINT_FIELDS) if (!same(previous.last[f], hints[f]) && !body.changed.includes(f)) conflicting.add(f);
  }
  // A laptop that keeps sending the same bad values is noted once per 10 minutes, not every minute.
  const fields = [...conflicting].sort();
  const noted = previous?.conflict;
  if (fields.length && live(store, s) && !(noted && same(noted.fields, fields) && at - noted.at < 10 * 60_000)) {
    instant(store, s, "HINTS_INCONSISTENT", "laptop", "laptop-hints", at, { fields }, now);
    st.hints.conflict = { fields, at };
  } else if (noted) st.hints.conflict = noted;

  const known = (f: HintField) => values[f] !== UNKNOWN && values[f] !== INVALID;
  if (HINT_FIELDS.every((f) => !known(f))) hold(store, s, "HINTS_UNAVAILABLE", at, { reason: hints && !conflicting.size ? "probe_failed" : "unreadable" }, now);
  else release(store, s, "HINTS_UNAVAILABLE", at);

  const flag = (key: string, field: HintField, on: (value: never) => boolean, details: (value: never) => FindingDetails) => {
    if (!known(field)) return;
    const value = values[field] as never;
    if (on(value)) hold(store, s, key, at, details(value), now); else release(store, s, key, at);
  };
  const distinct = (list: string[]) => [...new Set(list)].slice(0, MAX_NAMES);

  // More than one display: the desktop's monitor count, or active display outputs (a mirrored
  // display is one monitor to the desktop). Either sign holds it; only every known one clear releases it.
  const monitors = known("monitor_count") ? values.monitor_count as number : undefined;
  const targets = known("display_targets") ? values.display_targets as number : undefined;
  if ((monitors ?? 0) >= 2 || (targets ?? 0) >= 2) {
    hold(store, s, "MULTI_MONITOR", at, { ...(monitors !== undefined ? { monitors } : {}), ...((targets ?? 0) >= 2 && targets !== monitors ? { display_targets: targets! } : {}) }, now);
  } else if (monitors !== undefined || targets !== undefined) release(store, s, "MULTI_MONITOR", at);

  // A virtual machine: the firmware says so, or its guest tools run. Either sign holds it; it is
  // released when the firmware sign is known and clear and no guest tool is seen.
  const hypervisor = known("hypervisor") ? values.hypervisor as boolean : undefined;
  const guestTools = known("blocked_apps") ? distinct((values.blocked_apps as BlockedApp[]).filter((a) => a.category === "vm").map((a) => a.name)) : [];
  if (hypervisor === true || guestTools.length) hold(store, s, "VM", at, guestTools.length ? { guest_tools: guestTools } : {}, now);
  else if (hypervisor === false) release(store, s, "VM", at);
  flag("VIRTUAL_CAMERA", "virtual_cameras", (list: string[]) => list.length > 0, (list: string[]) => ({ cameras: list }));
  flag("HIDDEN_OVERLAY", "capture_excluded_windows", (list: string[]) => list.length > 0,
    (list: string[]) => ({ windows: list, ...(impersonated.has(list) ? { impersonation: true } : {}) }));

  // The running-app and device audit.
  flag("UNSIGNED_APP", "untrusted_processes", (list: UntrustedApp[]) => list.some((a) => a.status !== "untrusted_signer"), (list: UntrustedApp[]) => {
    const unsigned = distinct(list.filter((a) => a.status === "unsigned").map((a) => a.name));
    const invalid = distinct(list.filter((a) => a.status === "invalid").map((a) => a.name));
    // One line per app for the reviewer: name, signature state, publisher, folder kind (never a path).
    const apps = distinct(list.filter((a) => a.status !== "untrusted_signer")
      .map((a) => `${a.name}: ${a.status === "invalid" ? "broken signature" : "unsigned"}${a.signer ? ` (${a.signer})` : ""}${a.location ? `, ${a.location}` : ""}`));
    return { ...(unsigned.length ? { unsigned } : {}), ...(invalid.length ? { invalid } : {}), apps };
  });
  flag("BLOCKED_APP", "blocked_apps", (list: BlockedApp[]) => blockedAppsThatCount(list).length > 0, (list: BlockedApp[]) => {
    const counted = blockedAppsThatCount(list);
    const connected = distinct(counted.filter((a) => (a.connections ?? 0) > 0).map((a) => a.name));
    return { apps: distinct(counted.map((a) => a.name)), categories: distinct(counted.map((a) => a.category)).sort(), ...(connected.length ? { connected } : {}) };
  });
  flag("SCRIPT_ENGINE", "script_engines", (list: string[]) => list.length > 0, (list: string[]) => ({ engines: list }));
  flag("AUDIO_DEVICE", "audio_devices", (list: AudioDevice[]) => list.length > 0,
    (list: AudioDevice[]) => ({ devices: distinct(list.map((d) => d.name)), kinds: distinct(list.map((d) => d.kind)).sort() }));
  flag("CAPTURE_DEVICE", "capture_devices", (list: string[]) => list.length > 0, (list: string[]) => ({ devices: list }));
  flag("USB_STORAGE", "usb_storage", (list: string[]) => list.length > 0, (list: string[]) => ({ devices: list }));

  // Remote access: a remote session, a remote-access app (by the original name list or the audit's
  // block list) or a connection on a remote-desktop port. Any sign holds it; it is released when the
  // session and the original app list are known and clear and no other known sign remains.
  const tools = known("remote_tools") ? values.remote_tools as string[] : undefined;
  const session = known("remote_session") ? values.remote_session as boolean : undefined;
  const remoteApps = known("blocked_apps") ? (values.blocked_apps as BlockedApp[]).filter((a) => a.category === "remote").map((a) => a.name) : [];
  const connections = known("remote_connections") ? (values.remote_connections as RemoteConnection[]).map((c) => `${c.process} ${c.protocol} ${c.direction}`) : [];
  const allTools = distinct([...(tools ?? []), ...remoteApps]);
  if (session === true || allTools.length || connections.length) {
    hold(store, s, "REMOTE_CONTROL", at, { tools: allTools, remote_session: session === true, ...(connections.length ? { connections: distinct(connections) } : {}) }, now);
  } else if (session === false && tools) release(store, s, "REMOTE_CONTROL", at);
}

// ---------------------------------------------------------------- Windows exam lockdown

/** Assistive tools a policy may leave available while the laptop is locked (validation.ts lockdown_assistive). */
export const LOCKDOWN_ASSISTIVE = ["narrator", "magnifier", "on_screen_keyboard"] as const;
/** The policy's list, or all three when it names none (accessibility first). */
export function lockdownAssistive(value: unknown): string[] {
  if (!Array.isArray(value)) return [...LOCKDOWN_ASSISTIVE];
  return LOCKDOWN_ASSISTIVE.filter((tool) => value.includes(tool));
}

/**
 * What the desktop app sends while the laptop is locked (LOCKDOWN events, docs/detection-limits.md):
 * - `blocked`: shortcuts swallowed since the last event (`attempts`, `keys`: which kinds);
 * - `returned`: another app took the foreground and the exam window was brought back (`count`), of
 *   which `virtual_desktop` were switches to another Windows virtual desktop (a touchpad swipe, Task
 *   View): the exam window was moved onto the desktop the candidate was looking at;
 * - `secure_desktop`: Ctrl+Alt+Del, the lock screen or a UAC prompt took the input (`count`), and how
 *   often Ctrl+Alt+Del itself was seen (`ctrl_alt_del`); no app can block it;
 * - `unavailable`: the lock could not engage or stopped working (`reason`); the app then behaves as
 *   without the lock (leave detection only);
 * - `engaged` (`assistive`), `released` (`reason`), `assistive` (`tools`), `would_block` (a log-only test): timeline only.
 * - `other_apps` (before the exam, the "Close other apps" screen): `outcome` `none` | `closed` |
 *   `left_open`, `apps` (names of the apps that held the exam back), `left_open` (names the candidate
 *   said they could not close). App names only, never window titles. Apps left open become an
 *   APPS_LEFT_OPEN finding once the exam is live.
 */
export const LOCKDOWN_ACTIONS = ["engaged", "released", "blocked", "would_block", "returned", "secure_desktop", "unavailable", "assistive", "other_apps"] as const;
export const OTHER_APPS_OUTCOMES = ["none", "closed", "left_open"] as const;
/** At most this many app names per `other_apps` list. */
const MAX_APP_NAMES = 20;
const appNames = (value: unknown) => Array.isArray(value)
  ? [...new Set(value.filter((v): v is string => typeof v === "string").map((v) => text(v, 60)).filter(Boolean))].slice(0, MAX_APP_NAMES).sort() : [];
export const LOCKDOWN_KEYS = ["windows_key", "windows_shortcut", "task_view", "show_desktop", "search", "virtual_desktop", "alt_tab", "alt_esc",
  "ctrl_esc", "task_manager", "alt_f4", "alt_space", "print_screen", "launch_key"] as const;
export const LOCKDOWN_REASONS = ["paused", "ended", "blocked", "not_in_exam", "policy_off", "offline", "window_hidden", "app_exit", "disconnected",
  "not_responding", "hook_removed", "hook_failed", "hook_refused", "unsupported_platform", "window_changed", "error"] as const;
/** Lockdown attempts this close together are one episode (like copy/paste attempts). */
export const LOCKDOWN_MERGE_MS = 2 * 60_000;

const tally = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, 100_000) : 0;
const knownValue = <T extends string>(list: readonly T[], value: unknown) =>
  typeof value === "string" && (list as readonly string[]).includes(value) ? value as T : undefined;

/**
 * What the server keeps of a LOCKDOWN event: known fields with known values only (counts, kinds of
 * shortcut, reasons; never which keys were typed). Like integrity hints, they need the candidate's
 * laptop.integrity consent (#123); without it only a stub keeps the event sequence intact.
 */
export function prepareLockdownEvent(store: Store, sessionId: string, payload: Record<string, unknown>): { payload: Record<string, unknown>; apply: boolean } {
  if (!integrityAllowed(store, sessionId)) return { payload: { event_type: "LOCKDOWN", withheld: "no_consent" }, apply: false };
  const action = knownValue(LOCKDOWN_ACTIONS, payload.action);
  const kept: Record<string, unknown> = { event_type: "LOCKDOWN", capability: "workspace", action: action ?? "unknown" };
  if (typeof payload.observed_at === "number" && Number.isFinite(payload.observed_at)) kept.observed_at = payload.observed_at;
  if (action === "blocked" || action === "would_block") {
    kept.attempts = tally(payload.attempts);
    kept.keys = Array.isArray(payload.keys)
      ? [...new Set(payload.keys.map((k) => knownValue(LOCKDOWN_KEYS, k)).filter((k): k is typeof LOCKDOWN_KEYS[number] => !!k))].sort() : [];
  }
  if (action === "returned" || action === "secure_desktop") kept.count = tally(payload.count);
  if (action === "returned" && payload.virtual_desktop !== undefined) kept.virtual_desktop = Math.min(tally(payload.virtual_desktop), kept.count as number);
  if (action === "other_apps") {
    kept.outcome = knownValue(OTHER_APPS_OUTCOMES, payload.outcome) ?? "unknown";
    kept.apps = appNames(payload.apps);
    kept.left_open = appNames(payload.left_open);
  }
  if (action === "secure_desktop") kept.ctrl_alt_del = tally(payload.ctrl_alt_del);
  if (action === "released" || action === "unavailable") kept.reason = knownValue(LOCKDOWN_REASONS, payload.reason) ?? "other";
  if (action === "assistive" && Array.isArray(payload.tools)) kept.tools = lockdownAssistive(payload.tools);
  if (action === "engaged" && Array.isArray(payload.assistive)) kept.assistive = lockdownAssistive(payload.assistive);
  return { payload: kept, apply: !!action };
}

/**
 * One LOCKDOWN event (store.ingestEvent, after prepareLockdownEvent), only while the exam is live:
 * blocked shortcuts, forced returns and the secure desktop are one LOCKDOWN_ATTEMPT episode per 2
 * minutes with running totals; a lock that cannot engage or stops is a LOCKDOWN_UNAVAILABLE instant.
 * A real leave is still reported by the laptop's leave detection (LAPTOP_DEGRADED, EXAM_WINDOW_LEFT).
 */
export function noteLockdownEvent(store: Store, sessionId: string, payload: unknown, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s || ended(s)) return;
  const body = (payload ?? {}) as Record<string, unknown>;
  if (body.action === "other_apps") {
    const left = appNames(body.left_open);
    if (!left.length) return;
    const st = state(s);
    const pending = st.appsLeftOpen ?? { apps: [], at: now, raised: [] };
    st.appsLeftOpen = { ...pending, apps: [...new Set([...pending.apps, ...left])].sort().slice(0, MAX_APP_NAMES), at: now };
    raiseAppsLeftOpen(store, s, now);
    return;
  }
  if (!live(store, s)) return;
  if (body.action === "engaged") {
    // The exam is live and locked: apps the candidate left open before it are a finding now.
    raiseAppsLeftOpen(store, s, now);
    return;
  }
  if (body.action === "unavailable") {
    instant(store, s, "LOCKDOWN_UNAVAILABLE", "laptop", "laptop-lockdown", now, { reason: String(body.reason ?? "other") }, now, 0.9);
    return;
  }
  const blocked = body.action === "blocked" ? tally(body.attempts) : 0;
  const returns = body.action === "returned" ? tally(body.count) : 0;
  const virtualDesktop = Math.min(body.action === "returned" ? tally(body.virtual_desktop) : 0, returns);
  const ctrlAltDel = body.action === "secure_desktop" ? tally(body.ctrl_alt_del) : 0;
  const secure = body.action === "secure_desktop" ? Math.max(tally(body.count), ctrlAltDel) : 0;
  if (!blocked && !returns && !secure) return;
  const st = state(s);
  const group = st.lockdown && now - st.lockdown.lastAt <= LOCKDOWN_MERGE_MS ? st.lockdown
    : st.lockdown = { episodeId: `sig-LOCKDOWN_ATTEMPT-${now}-${randomUUID().slice(0, 8)}`, firstAt: now, lastAt: now, version: 0,
      attempts: 0, keys: [], returns: 0, secureDesktop: 0, ctrlAltDel: 0, virtualDesktop: 0 };
  group.version += 1;
  group.lastAt = Math.max(group.lastAt, now);
  group.attempts += blocked;
  group.returns += returns;
  group.virtualDesktop = (group.virtualDesktop ?? 0) + virtualDesktop;
  group.secureDesktop += secure;
  group.ctrlAltDel += ctrlAltDel;
  if (blocked && Array.isArray(body.keys)) {
    group.keys = [...new Set([...group.keys, ...body.keys.filter((k): k is string => typeof k === "string")])].sort();
  }
  recordEpisode(store, s, { findingKey: `${group.episodeId}:${group.version}`, episodeId: group.episodeId, type: "LOCKDOWN_ATTEMPT", phase: "instant",
    confidence: 0.9, startedAt: group.firstAt, endedAt: group.lastAt, detector: "laptop-lockdown", detectorVersion: DETECTOR_VERSION,
    details: { attempts: group.attempts, keys: group.keys, returns: group.returns, secure_desktop: group.secureDesktop, ctrl_alt_del: group.ctrlAltDel,
      ...(group.virtualDesktop ? { virtual_desktop: group.virtualDesktop } : {}) },
    source: "laptop" }, now);
}

/**
 * APPS_LEFT_OPEN: the candidate told the laptop app they could not close these apps before a
 * locked exam. Raised once the exam is live (at once, or when the lock engages), and again only
 * for names not in a finding yet.
 */
function raiseAppsLeftOpen(store: Store, s: SessionRow, now: number) {
  const pending = s.signals?.appsLeftOpen;
  if (!pending || !live(store, s)) return;
  const fresh = pending.apps.filter((app) => !pending.raised.includes(app));
  if (!fresh.length) return;
  instant(store, s, "APPS_LEFT_OPEN", "laptop", "laptop-lockdown", now, { apps: pending.apps }, now, 0.9);
  pending.raised = [...pending.apps];
}

// ---------------------------------------------------------------- exam page

/**
 * `focus_lost` / `focus_returned` (#133): the exam window lost keyboard focus to another window
 * (an always-on-top window over the full-screen page hides nothing and leaves full screen alone).
 * The page reports them after its own short grace, or at once when its unfocused time adds up
 * (admin window-focus.ts); here they count like `hidden`.
 *
 * Round 5 (#135, #136):
 * - `state`: the page's fresh report of where it stands (visible, focused, in full screen), sent when
 *   it becomes active again (after a pause or a clock gate, when its listeners were off). It replaces
 *   the away flags: what it reports as back ends a leave reported before; what it reports as away
 *   starts one (only while the exam is live). `fullscreen: false` says nothing (the page may never
 *   have been in full screen), only `true` ends a full-screen leave.
 * - `focus_brief`: blurs shorter than the page's grace, batched (`leaves`: when each began on the
 *   page's clock and how long it lasted). Each counts as a leave for the frequency and whole-exam
 *   rules; the batch is one instant in the timeline.
 * - `occurred_at` / `sent_at` (page clock, ms): a signal is dated from the blur or return itself,
 *   not from its arrival (signalTime).
 */
export type ExamWindowSignal = "hidden" | "visible" | "fullscreen_left" | "fullscreen_entered" | "focus_lost" | "focus_returned" | "clipboard_blocked"
  | "state" | "focus_brief";
export const EXAM_WINDOW_SIGNALS: readonly ExamWindowSignal[] = ["hidden", "visible", "fullscreen_left", "fullscreen_entered", "focus_lost", "focus_returned",
  "clipboard_blocked", "state", "focus_brief"];

/** What a signal may carry besides its kind (POST /candidate/signal body). */
export type ExamWindowExtra = {
  /** When it happened and when the page sent it, both on the page's clock (ms). */
  occurred_at?: number; sent_at?: number;
  /** `state`: where the page stands now. */
  state?: { visible?: boolean; focused?: boolean; fullscreen?: boolean };
  /** `focus_brief`: blurs under the page's grace, each from `at` (page clock, ms) for `ms`. */
  leaves?: Array<{ at: number; ms: number }>;
};
/** At most this many brief blurs per batch (the page sends a batch well before it fills). */
export const MAX_BRIEF_LEAVES = 50;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * When a page signal happened (#136), on this server's clock. The page's own difference between the
 * event and its send time (`sent_at - occurred_at`) is free of clock skew; it is bounded to
 * [0, maxBackMs]. Without `sent_at` the page time is compared with the arrival and used only when it
 * lies within the same bound. Never in the future, never before `floor` (the previous signal).
 */
export function signalTime(now: number, extra: Pick<ExamWindowExtra, "occurred_at" | "sent_at">, floor = -Infinity, maxBackMs: number = T.maxBackdateMs) {
  let at = now;
  if (finite(extra.occurred_at)) {
    if (finite(extra.sent_at)) {
      const ago = extra.sent_at - extra.occurred_at;
      if (ago >= 0) at = now - Math.min(ago, maxBackMs);
    } else {
      const ago = now - extra.occurred_at;
      if (ago >= 0 && ago <= maxBackMs) at = extra.occurred_at;
    }
  }
  return Math.min(now, Math.max(at, floor));
}

/** Parse a signal body's extras (POST /candidate/signal). Undefined when they are malformed. */
export function parseExamWindowExtra(kind: ExamWindowSignal, body: Record<string, unknown>): ExamWindowExtra | undefined {
  const extra: ExamWindowExtra = {};
  if (finite(body.occurred_at)) extra.occurred_at = body.occurred_at;
  if (finite(body.sent_at)) extra.sent_at = body.sent_at;
  if (kind === "state") {
    const st = body.state;
    if (!st || typeof st !== "object" || Array.isArray(st)) return undefined;
    const row = st as Record<string, unknown>;
    extra.state = {};
    for (const key of ["visible", "focused", "fullscreen"] as const) {
      if (row[key] === undefined) continue;
      if (typeof row[key] !== "boolean") return undefined;
      extra.state[key] = row[key] as boolean;
    }
  }
  if (kind === "focus_brief") {
    if (!Array.isArray(body.leaves) || body.leaves.length > MAX_BRIEF_LEAVES) return undefined;
    // Malformed entries are dropped (noteExamWindowSignal checks each).
    extra.leaves = body.leaves.filter((row): row is { at: number; ms: number } => !!row && typeof row === "object");
  }
  return extra;
}

type WindowRow = NonNullable<SignalState["window"]>;
const away = (w: WindowRow) => w.hidden !== undefined || w.fullscreen !== undefined || w.focus !== undefined || w.silent !== undefined;
/** `no_report` (#139 G4): active again, the page has not said where it stands. */
const howAway = (w: WindowRow) => [...(w.hidden !== undefined ? ["hidden"] : []), ...(w.fullscreen !== undefined ? ["fullscreen_left"] : []),
  ...(w.focus !== undefined ? ["focus_lost"] : []), ...(w.silent !== undefined && w.hidden === undefined && w.fullscreen === undefined && w.focus === undefined ? ["no_report"] : [])];
const openLeave = (w: WindowRow | undefined) => { const last = w?.leaves?.at(-1); return last && last.to === undefined ? last : undefined; };

/**
 * The exam stopped being live during a leave (#135): the leave's clock stops at `now` (its live time
 * counts), and a leave not yet past its grace period does not open while paused.
 */
function pauseLeave(s: SessionRow, w: WindowRow, now: number) {
  const open = openLeave(w);
  if (open?.silent) {
    // Still silent with nothing opened (#139 G4): not a leave; the next resume asks again.
    open.to = open.from;
    delete w.silent;
    delete w.stopped;
  } else if (open?.unreported) {
    // Restarted on resume and not confirmed (#141 J9-1): no time away; the leave stopped where it stopped before.
    open.to = open.from;
    w.stopped = { ...(open.stoppedAt !== undefined ? { at: open.stoppedAt } : {}), first: open.first ?? open.from };
  } else if (open) {
    open.to = Math.max(open.from, now);
    if (w.total) w.total.awayMs += open.to - open.from;
    w.stopped = { at: open.to, first: open.first ?? open.from };
  } else delete w.stopped;
  w.paused = true;
  const c = s.signals?.conditions.EXAM_WINDOW_LEFT;
  if (c && !c.episodeId) delete s.signals!.conditions.EXAM_WINDOW_LEFT;
}

/**
 * A silent span becomes a counted leave (#139 G4): its episode opened with no report, or the page
 * reported it is away. Its time is added when it ends.
 */
function countUnreported(s: SessionRow) {
  const w = s.signals?.window;
  const open = openLeave(w);
  if (!w || !open?.silent) return false;
  delete open.silent;
  delete open.resumed;
  const total = w.total ??= { leaves: 0, awayMs: 0, first: open.from };
  total.first = Math.min(total.first, open.from);
  total.leaves += 1;
  return true;
}

/**
 * The open resumed span is confirmed (#141 J9-1): a silent one becomes a counted leave, and its time from
 * the resume counts. True when something changed.
 */
function confirmUnreported(s: SessionRow) {
  const counted = countUnreported(s);
  const open = openLeave(s.signals?.window);
  if (!open?.unreported) return counted;
  delete open.unreported;
  delete open.confirmAt;
  return true;
}

/**
 * A leave whose episode went on through the pause, unreported since the resume (#141 J9-1): confirmed on
 * the clock once its grace plus resumeReportMs has passed. With `apply` false only says whether it is due.
 */
function confirmDue(store: Store, s: SessionRow, now: number, apply = true) {
  const w = s.signals?.window;
  const open = openLeave(w);
  if (!w || !open?.unreported || !pageActive(store, s, now)) return false;
  // A span from before #141 has no confirmAt: its episode carried through the pause, so the same deadline.
  const at = open.confirmAt ?? (s.signals?.conditions.EXAM_WINDOW_LEFT?.episodeId ? open.from + T.windowGraceMs + T.resumeReportMs : undefined);
  if (at === undefined || now < at) return false;
  if (apply && confirmUnreported(s)) followLeaveRules(store, s, w, now);
  return true;
}

/** A leave's details (#141 J9-3): how it was left, and its first live start when its episode began later (a pause under its grace). */
function leaveDetails(w: WindowRow, how: string[], since: number): FindingDetails {
  const first = openLeave(w)?.first;
  return { how, ...(first !== undefined && first < since ? { left_at: first } : {}) };
}

/**
 * The page is active again and was away when it stopped (#135): the same leave's clock restarts at
 * `now`. The page has not said where it stands yet (#137 F2: it reports only once active, after the
 * laptop's acknowledgement and its next poll), so the leave opens only after that report says it is
 * still away, or after its grace plus resumeReportMs without one; a report that it is back ends the
 * leave with no time away.
 */
function resumeLeave(store: Store, s: SessionRow, w: WindowRow, now: number) {
  delete w.paused;
  // Not away when it stopped (#139 G4): it did not listen meanwhile, so a leave may have begun. It owes a
  // report; without one a leave opens after the grace plus resumeReportMs, dated from now.
  const silent = !away(w);
  const st = state(s);
  const closing = st.conditions.EXAM_WINDOW_LEFT;
  if (silent && closing?.clearedAt !== undefined) {
    // A leave that ended just before the pause is still closing (#140 R8-1): it ends at its own end, with
    // its own wording, and the silent wait starts fresh (it is not the same leave come back).
    delete st.conditions.EXAM_WINDOW_LEFT;
    if (closing.episodeId) report(store, s, "EXAM_WINDOW_LEFT", closing, "end", now);
  }
  if (silent) w.silent = now;
  const stopped = silent ? undefined : w.stopped;
  delete w.stopped;
  const span: LeaveSpan = { from: now, resumed: true, unreported: true, ...(silent ? { silent: true } : {}),
    ...(stopped ? { first: stopped.first, ...(stopped.at !== undefined ? { stoppedAt: stopped.at } : {}) } : {}) };
  (w.leaves ??= []).push(span);
  const fresh = !st.conditions.EXAM_WINDOW_LEFT;
  hold(store, s, "EXAM_WINDOW_LEFT", now, leaveDetails(w, howAway(w), st.conditions.EXAM_WINDOW_LEFT?.since ?? now), now);
  const c = st.conditions.EXAM_WINDOW_LEFT;
  if (fresh && c && !c.episodeId) c.waitMs = T.resumeReportMs;
  // Its episode went on through the pause (#141 J9-1): confirmed when a fresh one would have opened.
  else if (c?.episodeId) span.confirmAt = now + T.windowGraceMs + T.resumeReportMs;
}

/**
 * Whether the paused-leave bookkeeping has work at `now` (a read, for signalsDue). Once the page has
 * reported, every stop is noted (#139 G4), not only one during a leave: the page owes a report after it.
 */
function leaveClockDue(store: Store, s: SessionRow, now: number) {
  const w = s.signals?.window;
  if (!w) return false;
  if (!pageActive(store, s, now)) return !!openLeave(w) || !w.paused;
  return !!w.paused || confirmDue(store, s, now, false);
}

function followLeaveClock(store: Store, s: SessionRow, now: number) {
  const w = s.signals?.window;
  if (!w) return;
  if (!pageActive(store, s, now)) { if (openLeave(w) || !w.paused) pauseLeave(s, w, now); return; }
  if (w.paused) resumeLeave(store, s, w, now);
  else confirmDue(store, s, now);
}

/** The server waits for the page to say where it stands (#139 G4): the candidate view asks it to report. */
export function pageReportOwed(s: SessionRow) {
  return s.signals?.window?.silent !== undefined;
}

/**
 * Since when the page has not been active (#137): the staff pause (its command) or the gate, when
 * on record. Undefined when it is not known (or the exam is over): nothing is counted then.
 */
function inactiveSince(store: Store, s: SessionRow, now: number): number | undefined {
  if (ended(s) || !examOpen(store, s)) return undefined;
  const times: number[] = [];
  if (s.desired === "PAUSED") {
    const last = store.sessionCommands(s.id).filter((c) => LIFECYCLE_TYPES.has(c.type)).at(-1);
    if (!last || (last.type !== "PAUSE" && last.type !== "EXAM_PAUSE")) return undefined;
    times.push(last.createdAt);
  } else if (s.desired !== "IN_EXAM" || s.observed !== "IN_EXAM") return undefined;
  const gated = gatedSince(store, s);
  if (gated !== undefined) times.push(gated);
  const supervision = supervisionWaitSince(store, s, now);
  if (supervision !== undefined) times.push(supervision);
  return times.length ? Math.min(...times) : undefined;
}

/** Recompute the rule-driven leave conditions after a change at `now`. */
function followLeaveRules(store: Store, s: SessionRow, w: WindowRow, now: number) {
  const leaves = w.leaves ??= [];
  trimSpans(leaves, now, T.windowFrequentWindowMs);
  const facts = frequentFacts(leaves, now);
  // The episode's first leave stays the one it began with (#139), as its window slides on.
  const first = s.signals?.conditions.EXAM_WINDOW_FREQUENT?.details.first_at;
  if (facts) hold(store, s, "EXAM_WINDOW_FREQUENT", facts.since, typeof first === "number" ? { ...facts.details, first_at: first } : facts.details, now);
  else release(store, s, "EXAM_WINDOW_FREQUENT", now);
  // Whole-exam totals (#133): never released (the totals only grow); the details follow each leave.
  const total = cumulativeFacts(w, now);
  if (total) hold(store, s, "EXAM_WINDOW_CUMULATIVE", total.since, total.details, now);
}

/**
 * Brief blurs under the page's grace (#136): each a counted leave, the batch one timeline instant.
 * A batch may arrive after the page went away (#137): the page sends it just before (or, two requests
 * racing, just after) its `hidden`, `fullscreen_left` or `focus_lost`, and staff may have paused the
 * exam meanwhile. Each blur that ended before the page went away, or before it stopped being active,
 * counts; only one that runs into that time is dropped.
 */
function noteBriefLeaves(store: Store, s: SessionRow, w: WindowRow, extra: ExamWindowExtra, now: number) {
  let limit = now;
  if (!pageActive(store, s, now)) {
    const since = inactiveSince(store, s, now);
    if (since === undefined) return;
    limit = Math.min(limit, since);
  }
  // The page is away: since the open leave began (or, its clock stopped, since the earliest way it is away).
  const open = openLeave(w);
  if (open) limit = Math.min(limit, open.from);
  if (away(w)) limit = Math.min(limit, w.hidden ?? Infinity, w.fullscreen ?? Infinity, w.focus ?? Infinity);
  const st = state(s);
  const covering = !!st.conditions.EXAM_WINDOW_FREQUENT || !!st.conditions.EXAM_WINDOW_CUMULATIVE;
  const rows = (extra.leaves ?? []).filter((row) => finite(row.at) && finite(row.ms) && row.ms > 0 && row.ms <= T.windowGraceMs)
    .sort((a, b) => a.at - b.at);
  if (!rows.length) return;
  // Page clock to server clock, keeping the blurs' spacing: through the page's send time when it has one
  // (skew-free); else the page clock as is when it is close to the arrival; else the last blur ends at the
  // arrival. A brief leave is over before its batch is sent, and none reaches further back than maxBriefBackdateMs.
  const pageEnd = Math.max(...rows.map((row) => row.at + row.ms));
  const shift = finite(extra.sent_at) && extra.sent_at >= pageEnd ? now - extra.sent_at
    : !finite(extra.sent_at) && pageEnd <= now && now - pageEnd <= T.maxBriefBackdateMs ? 0 : now - pageEnd;
  let first: number | undefined, last = 0, awayMs = 0, count = 0;
  for (const row of rows) {
    const from = Math.max(row.at + shift, now - T.maxBriefBackdateMs);
    const to = Math.min(now, from + row.ms);
    if (to <= from || to > limit) continue;
    // Already part of a leave the page reported (#139 J7-1): a short minimise is a hidden leave and,
    // from an older page, a brief blur too. Counted once.
    if (w.leaves?.some((span) => !span.silent && (span.to === undefined || span.to > span.from) && span.from < to && (span.to ?? Infinity) > from)) continue;
    (w.leaves ??= []).push({ from, to });
    const total = w.total ??= { leaves: 0, awayMs: 0, first: from };
    total.first = Math.min(total.first, from);
    total.leaves += 1;
    total.awayMs += to - from;
    awayMs += to - from;
    count += 1;
    first ??= from;
    last = Math.max(last, to);
    w.lastAt = Math.max(w.lastAt ?? -Infinity, to);
  }
  if (!count) return;
  w.leaves!.sort((a, b) => a.from - b.from);
  // Not once the frequent or whole-exam episode is open: it covers them (#128).
  if (!covering) {
    instant(store, s, "EXAM_WINDOW_LEFT", "exam_page", "exam-page", first!, { how: ["focus_lost"], reason: "brief", leaves: count, away_ms: awayMs }, now,
      T.briefConfidence, last);
  }
  followLeaveRules(store, s, w, now);
}

/** One signal from the candidate's exam page. `now` is its arrival; `extra` its page-side facts (#136). */
export function noteExamWindowSignal(store: Store, sessionId: string, kind: ExamWindowSignal, now = Date.now(), extra: ExamWindowExtra = {}) {
  const s = store.sessions.get(sessionId);
  if (!s || ended(s)) return;
  const st = state(s);
  if (kind === "clipboard_blocked") {
    if (!live(store, s)) return;
    const group = st.clipboard && now - st.clipboard.lastAt <= T.clipboardMergeMs ? st.clipboard
      : st.clipboard = { episodeId: `sig-CLIPBOARD_ATTEMPT-${now}-${randomUUID().slice(0, 8)}`, firstAt: now, lastAt: now, count: 0 };
    group.count += 1;
    group.lastAt = Math.max(group.lastAt, now);
    recordEpisode(store, s, { findingKey: `${group.episodeId}:${group.count}`, episodeId: group.episodeId, type: "CLIPBOARD_ATTEMPT", phase: "instant",
      confidence: 0.9, startedAt: group.firstAt, endedAt: group.lastAt, detector: "exam-page", detectorVersion: DETECTOR_VERSION,
      details: { attempts: group.count }, source: "exam_page" }, now);
    return;
  }
  const w = st.window ??= {};
  // The live clock first (#135): a pause the tick has not seen yet stops it here, a resume restarts it.
  followLeaveClock(store, s, now);
  // Then what the clock owes by now (#141 J9-2): a leave due to open opens before the report is applied,
  // so a lagging tick gives the same result as a timely one.
  const due = st.conditions.EXAM_WINDOW_LEFT;
  if (due && settleDue(store, s, "EXAM_WINDOW_LEFT", due, now)) settle(store, s, "EXAM_WINDOW_LEFT", now);
  if (kind === "focus_brief") { noteBriefLeaves(store, s, w, extra, now); return; }
  const at = signalTime(now, extra, w.lastAt);
  w.lastAt = at;
  const isLive = pageActive(store, s, now);
  const wasAway = away(w);
  // Any report ends the wait for one (#139 G4): from here the page says where it stands.
  const wasSilent = w.silent !== undefined;
  delete w.silent;
  if (kind === "state") {
    const report = extra.state ?? {};
    // A fresh report replaces the flags: back ends them at once; away starts them only while live.
    if (report.visible === true) delete w.hidden;
    else if (report.visible === false && isLive) w.hidden ??= at;
    if (report.focused === true) delete w.focus;
    else if (report.focused === false && isLive) w.focus ??= at;
    if (report.fullscreen === true) delete w.fullscreen;
  }
  if (kind === "hidden") w.hidden ??= at;
  if (kind === "visible") delete w.hidden;
  if (kind === "fullscreen_left") w.fullscreen ??= at;
  if (kind === "fullscreen_entered") delete w.fullscreen;
  if (kind === "focus_lost") w.focus ??= at;
  if (kind === "focus_returned") delete w.focus;
  const how = howAway(w);
  // Every period away is kept for the frequency and cumulative rule (#128), not only those past the grace period.
  const leaves = w.leaves ??= [];
  if (how.length) {
    if (!wasAway && isLive) {
      leaves.push({ from: at });
      const total = w.total ??= { leaves: 0, awayMs: 0, first: at };
      total.leaves += 1;
    }
    // Away after a silent wait (#139 G4): the leave began no later than the resume, and counts.
    if (wasSilent) countUnreported(s);
    // The page has reported since the resume (#137 F2): a resumed leave opens on its normal grace.
    const resumed = openLeave(w);
    if (resumed?.unreported) delete resumed.unreported;
    if (st.conditions.EXAM_WINDOW_LEFT) delete st.conditions.EXAM_WINDOW_LEFT.waitMs;
    if (isLive || st.conditions.EXAM_WINDOW_LEFT) {
      const since = st.conditions.EXAM_WINDOW_LEFT?.since ?? Math.min(w.hidden ?? Infinity, w.fullscreen ?? Infinity, w.focus ?? Infinity);
      hold(store, s, "EXAM_WINDOW_LEFT", since, leaveDetails(w, how, since), now);
    }
  } else if (wasAway) {
    delete w.paused;
    const open = openLeave(w);
    const c = st.conditions.EXAM_WINDOW_LEFT;
    // The page's first report after a resume says it is back (#137 F2): it may have been back long before
    // it could say so, so the restarted leave adds no time away (unless it was confirmed first: its episode
    // opened without a report, or one carried through the pause waited past its grace plus resumeReportMs, #141).
    const backBeforeReport = !!open?.unreported;
    const stoppedAt = open?.stoppedAt;
    if (open) {
      open.to = backBeforeReport ? open.from : Math.max(open.from, at);
      delete open.unreported;
      delete open.silent;
      if (w.total) w.total.awayMs += open.to - open.from;
    }
    // Not once the frequent episode is open: it covers them, and instants must not crowd older findings out.
    if (c && !c.episodeId && !backBeforeReport && at - c.since < T.windowGraceMs && !st.conditions.EXAM_WINDOW_FREQUENT && !st.conditions.EXAM_WINDOW_CUMULATIVE) {
      // Back within the grace period: no episode, but an instant in the timeline (#128).
      instant(store, s, "EXAM_WINDOW_LEFT", "exam_page", "exam-page", c.since, { ...c.details, reason: "brief" }, now, T.briefConfidence, at);
    }
    if (backBeforeReport && c && !c.episodeId) delete st.conditions.EXAM_WINDOW_LEFT; // not a leave after all
    else if (backBeforeReport && c?.episodeId) {
      // An episode carried through the pause ends where its clock stopped (#141 J9-1), not at the report.
      release(store, s, "EXAM_WINDOW_LEFT", Math.min(at, stoppedAt ?? at));
      settle(store, s, "EXAM_WINDOW_LEFT", at);
    } else release(store, s, "EXAM_WINDOW_LEFT", at);
  }
  followLeaveRules(store, s, w, now);
}

// ---------------------------------------------------------------- server-observed loss

/**
 * Streams whose loss the server reports (STREAM_LOST, after `streamGraceMs`). `phone:camera` is the
 * phone's desk view (#124): its loss mid-exam queues a high item at once (triage.ts `urgentEpisode`).
 * Source of truth: the server reports a desk view that was live and then went away (it sees the
 * media webhook, with or without an AI worker); the AI worker reports a desk view that is expected
 * but never reached its room (never published, only the front camera, or not subscribable), and
 * stays quiet while worker state says `desk_view_lost` (ai_worker/desk_view.py).
 *
 * The same split holds for the laptop camera, screen share and microphone (#128): the server reports
 * a stream that was live and went away whenever the candidate is meant to be in the exam (desired
 * IN_EXAM, also while the laptop is DEGRADED or reconnecting), and re-checks on the way back from a
 * pause; the worker reports a required laptop stream that never reached its room and stays quiet
 * for streams listed in worker state `streams_lost` (ai_worker/desk_view.py `TrackPresenceWatch`).
 * The microphone is watched only when the exam policy asks for it.
 */
const WATCHED_STREAMS = new Set(["laptop:camera", "laptop:screen_share", "laptop:microphone", "phone:camera"]);

/** Watched streams the exam policy requires of this session (live media only). */
export function requiredStreams(store: Store, examId: string): string[] {
  const policy = mediaPolicy(store, examId);
  if (policy.transport !== "livekit") return [];
  return [...(policy.camera ? ["laptop:camera"] : []), ...(policy.screen ? ["laptop:screen_share"] : []),
    ...(policy.microphone ? ["laptop:microphone"] : []), ...(policy.camera && policy.phoneEvidence ? ["phone:camera"] : [])];
}

const watchedFor = (store: Store, s: SessionRow, stream: string) =>
  WATCHED_STREAMS.has(stream) && (stream !== "laptop:microphone" || mediaPolicy(store, s.examId).microphone);

/** The server has reported this stream lost and it has not come back. */
export function streamLost(s: SessionRow, stream: string) {
  const row = s.media?.streams[stream];
  return !!row && !row.live && row.lostAt !== undefined;
}

/** The server has reported this session's desk view lost and it has not come back (worker state, #124). */
export function deskViewLost(s: SessionRow) {
  return streamLost(s, "phone:camera");
}

/** Required streams the server reports lost (worker state `streams_lost`, #128): the worker's missing-track checks stay quiet for them. */
export function lostStreams(store: Store, s: SessionRow) {
  return requiredStreams(store, s.examId).filter((stream) => streamLost(s, stream));
}

/** A watched stream went away (#128): kept for the intermittent rule while the candidate is meant to be in the exam. */
function streamGone(store: Store, s: SessionRow, stream: string, at: number) {
  if (!live(store, s)) return;
  const spans = (state(s).streams ??= {})[stream] ??= [];
  if (spans.at(-1)?.to === undefined && spans.length) return; // already away
  spans.push({ from: at });
  trimSpans(spans, at, T.intermittentShareWindowMs);
  const facts = intermittentFacts(spans, at);
  if (facts) hold(store, s, `STREAM_INTERMITTENT:${stream}`, facts.since, { stream, ...facts.details }, at);
}

/** A watched stream is back: a loss under its grace period is an instant in the timeline (#128). */
function streamBack(store: Store, s: SessionRow, stream: string, at: number) {
  const st = state(s);
  const spans = st.streams?.[stream];
  const open = spans?.at(-1);
  if (open && open.to === undefined) open.to = Math.max(open.from, at);
  const c = st.conditions[`STREAM_LOST:${stream}`];
  // Not once the intermittent episode is open: it covers them, and instants must not crowd older findings out.
  if (c && !c.episodeId && !c.outage && at - c.since < T.streamGraceMs && live(store, s) && !st.conditions[`STREAM_INTERMITTENT:${stream}`]) {
    instant(store, s, "STREAM_LOST", "server", "media-webhook", c.since, { stream, reason: "brief", lost_ms: Math.max(0, at - c.since) }, at, T.briefConfidence, at);
  }
  release(store, s, `STREAM_LOST:${stream}`, at);
  if (spans) {
    trimSpans(spans, at, T.intermittentShareWindowMs);
    const facts = intermittentFacts(spans, at);
    if (facts) hold(store, s, `STREAM_INTERMITTENT:${stream}`, facts.since, { stream, ...facts.details }, at);
  }
}

/** A server timeline event (store.recordServerEvent): stream, phone and laptop loss and recovery. */
export function noteServerSignal(store: Store, sessionId: string, eventType: string, details: Record<string, unknown> | undefined, at: number) {
  const s = store.sessions.get(sessionId);
  if (!s) return;
  const stream = typeof details?.stream === "string" ? details.stream : "";
  switch (eventType) {
    case "DISCONNECTED": return hold(store, s, "LAPTOP_DISCONNECTED", at, typeof details?.reason === "string" ? { reason: text(details.reason, 40) } : {});
    case "RECONNECTED": return release(store, s, "LAPTOP_DISCONNECTED", at);
    case "PHONE_LOST": return hold(store, s, "PHONE_LOST", at, typeof details?.silent_ms === "number" ? { silent_s: Math.round(details.silent_ms / 1000) } : {});
    case "PHONE_RESTORED": release(store, s, "PHONE_LOST", at); return release(store, s, "PHONE_UNPAIRED", at);
    case "PHONE_UNPAIRED": return hold(store, s, "PHONE_UNPAIRED", at, {});
    case "STREAM_LOST":
      if (!watchedFor(store, s, stream)) return;
      streamGone(store, s, stream, at);
      hold(store, s, `STREAM_LOST:${stream}`, at, { stream, ...(details?.reason === "absent_on_resume" ? { reason: "absent_on_resume" } : {}) });
      return;
    case "STREAM_RESTORED": if (watchedFor(store, s, stream)) streamBack(store, s, stream, at); return;
  }
}

// ---------------------------------------------------------------- phone sensors (lockdown mode, SDD §12.6)

/** Which sensors the phone has and reads (it reports them; a missing one sends null). */
export type SensorAvailability = { accelerometer: boolean; gyroscope: boolean; proximity: boolean; light: boolean; magnetometer: boolean };
/**
 * One second of features, as the phone computes them (no raw readings, no location): `motion` linear
 * acceleration RMS (m/s²) and `motion_var` its variance, `rotation` mean turn rate (°/s), `tilt` degrees
 * turned from its exam-start position, `proximity` near or far, `light` a bucket (0: < 5 lx, 1: < 50,
 * 2: < 200, 3: < 1000, 4: brighter), `magnetic` the field magnitude's change from its start (µT).
 * `t` is the phone's clock (ms).
 */
export type SensorFeatures = { t: number; motion: number | null; motion_var: number | null; rotation: number | null; tilt: number | null;
  proximity: "near" | "far" | null; light: number | null; magnetic: number | null };
/** A request: the phone's clock when it was sent, its sensors, and up to 12 batches in sequence order. */
export type SensorBatchBody = { sent_at: number; sensors: SensorAvailability; batches: { seq: number; samples: SensorFeatures[]; dropped?: number }[] };
/** A sample as kept: the server's time (`at`) and the features, without the phone's clock. */
export type SensorRow = Omit<SensorFeatures, "t"> & { at: number };
export type SensorState = {
  /** The phone credential sending (a new pairing starts its sequence again). */
  deviceId: string;
  lastSeq: number;
  /** Server time of the latest sample, and when the latest batch arrived. */
  lastAt: number;
  receivedAt: number;
  batches: number;
  /** Batches the sequence skipped, and those the phone says it dropped while offline (its queue is capped). */
  missing: number;
  dropped: number;
  sensors: SensorAvailability;
  recent: SensorRow[];
  /** Since when each raw condition has held, on the samples' time (the open-time clock). */
  pending: Record<string, number>;
  /** The largest values seen in each open condition (episode details). */
  peak: Record<string, Record<string, number>>;
  /** The state last pushed to the console tile. */
  shown?: string;
};

const SENSOR_KEYS = ["PHONE_MOVED", "PHONE_TO_EAR", "PHONE_COVERED", "MAGNETIC_ANOMALY"] as const;
type SensorKey = typeof SENSOR_KEYS[number];
const OPEN_MS: Record<SensorKey, number> = { PHONE_MOVED: PHONE_SENSORS.movedOpenMs, PHONE_TO_EAR: PHONE_SENSORS.toEarOpenMs,
  PHONE_COVERED: PHONE_SENSORS.coveredOpenMs, MAGNETIC_ANOMALY: PHONE_SENSORS.magneticOpenMs };
/** The console tile's words for each open sensor condition. */
const TILE_FLAGS: Record<string, string> = { PHONE_MOVED: "moved", PHONE_TO_EAR: "to_ear", PHONE_COVERED: "covered", MAGNETIC_ANOMALY: "magnetic",
  PHONE_SENSORS_UNAVAILABLE: "unavailable" };
/** The notice file that first published the sensor notice: a phone that answered that file (or a later one) without it skipped it. */
const SENSOR_NOTICE_FILE = 4;

/**
 * The server sees this session's phone desk view dark (the worker's STREAM_STALLED, reason "dark", on
 * `phone:camera`): the independent half of PHONE_COVERED. The phone's own camera check is not trusted.
 */
export function phoneCameraDark(s: SessionRow) {
  return (s.ai?.episodes ?? []).some((e) => e.type === "STREAM_STALLED" && e.endedAt === undefined && e.details?.reason === "dark"
    && (e.evidence.some((ev) => ev.stream === "phone:camera") || e.details?.stream === "phone:camera"));
}

/** Everything the phone's telemetry needs except the candidate's answer to the sensor notice. */
function sensorsWanted(store: Store, s: SessionRow) {
  const policy = mediaPolicy(store, s.examId);
  const enrollment = store.enrollments.get(s.enrollmentId);
  return inExam(store, s) && policy.open && policy.camera && policy.phoneEvidence && s.connectivity === "online"
    && store.agentCapabilities.get(s.id)?.allowed.includes("camera") === true && !(enrollment?.minor && !enrollment.guardianConsentRef);
}

/**
 * The phone should be sending telemetry now (phone-status `sensors_enabled`): the candidate is in the
 * exam, the exam takes phone evidence with the camera, the laptop is online with its camera allowed (as
 * for phone capture), and the latest answer to the sensor notice is a yes.
 */
export function phoneSensorsEnabled(store: Store, s: SessionRow) {
  return sensorsWanted(store, s) && consentGranted(store, s.id, "phone", "sensors");
}

/**
 * Whether this session's phone should be sending telemetry and is there to do it: undefined when not,
 * "sending" when it should, "not_consented" when its app answered the current phone notices without
 * the sensor notice (an outdated or altered app). A phone that is lost or unpaired has its own signal.
 */
function sensorsExpected(store: Store, s: SessionRow): "sending" | "not_consented" | undefined {
  if (s.phoneSeenAt === undefined || s.phoneLost || s.signals?.conditions.PHONE_UNPAIRED || s.signals?.conditions.PHONE_LOST) return undefined;
  if (!sensorsWanted(store, s)) return undefined;
  const latest = latestConsents(store, s.id, "phone");
  const answer = latest.get("sensors");
  if (answer) return answer.granted ? "sending" : undefined; // a withdrawal is CONSENT_WITHDRAWN's
  // An app from before the sensor notice answered an older file: nothing to expect from it.
  const current = [...latest.values()].some((row) => row.granted && Number(String(row.noticeVersion).slice(1)) >= SENSOR_NOTICE_FILE);
  return current ? "not_consented" : undefined;
}

/** Time a phone's telemetry became overdue, and why, if it has. */
function sensorsOverdue(store: Store, s: SessionRow, now: number) {
  const watch = store.liveSignals.sensorWatch;
  const expected = sensorsExpected(store, s);
  if (!expected) { watch.delete(s.id); return undefined; }
  if (!watch.has(s.id)) watch.set(s.id, now);
  const since = watch.get(s.id)!;
  const sensors = s.signals?.sensors;
  const received = expected === "sending" && sensors && sensors.receivedAt >= since ? sensors.receivedAt : undefined;
  const due = received !== undefined ? received + PHONE_SENSORS.staleMs : since + PHONE_SENSORS.firstMs;
  const held = s.signals?.conditions.PHONE_SENSORS_UNAVAILABLE;
  if (now < due || (held && held.clearedAt === undefined)) return undefined;
  return { at: due, reason: expected === "not_consented" ? "not_consented" : received !== undefined || sensors ? "stopped" : "not_received" };
}

const roundTo = (value: number, step: number) => Math.round(Math.round(value / step) * step * 10) / 10;

/** The raw conditions one sample shows (before the open time), with the facts behind each. */
function sensorConditions(s: SessionRow, row: SensorRow): Partial<Record<SensorKey, Record<string, number>>> {
  const P = PHONE_SENSORS;
  const out: Partial<Record<SensorKey, Record<string, number>>> = {};
  const tilt = row.tilt ?? 0, motion = row.motion ?? 0;
  if (tilt > P.movedTiltDeg || motion > P.movedMotion) out.PHONE_MOVED = { tilt_deg: tilt, motion };
  if (row.proximity === "near" && row.tilt !== null && tilt >= P.toEarTiltDeg) out.PHONE_TO_EAR = { tilt_deg: tilt };
  // Covered: each sensor the phone has must agree (iOS has no light sensor), and the server sees the camera dark.
  const dark = row.light === null ? undefined : row.light <= P.coveredLightMax;
  const near = row.proximity === null ? undefined : row.proximity === "near";
  if ((dark ?? near ?? false) && (near ?? dark ?? false) && phoneCameraDark(s)) out.PHONE_COVERED = { light: row.light ?? -1 };
  if (row.magnetic !== null && row.magnetic > P.magneticDeltaUt) out.MAGNETIC_ANOMALY = { change_ut: row.magnetic };
  return out;
}

function sensorDetails(key: SensorKey, peak: Record<string, number>): FindingDetails {
  switch (key) {
    case "PHONE_MOVED": return { reason: peak.tilt_deg > PHONE_SENSORS.movedTiltDeg ? "turned" : "motion", tilt_deg: roundTo(peak.tilt_deg, 5), motion: roundTo(peak.motion, 0.5) };
    case "PHONE_TO_EAR": return { tilt_deg: roundTo(peak.tilt_deg, 5) };
    case "PHONE_COVERED": return peak.light >= 0 ? { camera_dark: true, light: "dark" } : { camera_dark: true };
    case "MAGNETIC_ANOMALY": return { change_ut: roundTo(peak.change_ut, 5) };
  }
}

/** One sample through the open-time clocks: a condition opens once it has held for its open time, on the samples' time. */
function noteSensorSample(store: Store, s: SessionRow, sensors: SensorState, row: SensorRow) {
  const raw = sensorConditions(s, row);
  for (const key of SENSOR_KEYS) {
    const facts = raw[key];
    if (!facts) {
      delete sensors.pending[key];
      delete sensors.peak[key];
      release(store, s, key, row.at);
      continue;
    }
    sensors.pending[key] ??= row.at;
    const peak = sensors.peak[key] ??= {};
    for (const [name, value] of Object.entries(facts)) peak[name] = Math.max(peak[name] ?? -Infinity, value);
    if (row.at - sensors.pending[key] >= OPEN_MS[key]) hold(store, s, key, sensors.pending[key], sensorDetails(key, peak), row.at);
  }
}

/** End the open sensor conditions now (a pause, the end): the phone stops sending then. With `apply` false only says whether any is open. */
function closeSensorConditions(store: Store, s: SessionRow, now: number, apply: boolean) {
  const st = s.signals;
  if (!st) return false;
  const keys = SENSOR_KEYS.filter((key) => st.conditions[key]);
  const pending = !!st.sensors && Object.keys(st.sensors.pending).length > 0;
  if (!keys.length && !pending) return false;
  if (!apply) return true;
  for (const key of keys) {
    const c = st.conditions[key];
    delete st.conditions[key];
    if (c.episodeId) { c.clearedAt ??= now; report(store, s, key, c, "end", now); }
  }
  if (st.sensors) { st.sensors.pending = {}; st.sensors.peak = {}; }
  return true;
}

/** The phone's sensor state for the console tile: the open sensor conditions, in plain words. */
export function phoneSensorState(s: SessionRow): { flags: string[]; at?: number } {
  const conditions = s.signals?.conditions ?? {};
  const flags = Object.keys(TILE_FLAGS).filter((key) => conditions[key]?.episodeId && conditions[key].clearedAt === undefined).map((key) => TILE_FLAGS[key]);
  const at = s.signals?.sensors?.lastAt;
  return at ? { flags, at } : { flags };
}

/** Push the tile's sensor state when it changed. With `apply` false only says whether it changed. */
function syncSensorTile(store: Store, s: SessionRow, apply: boolean) {
  const sensors = s.signals?.sensors;
  const state = phoneSensorState(s);
  const shown = state.flags.join(",");
  if (!sensors || (sensors.shown ?? "") === shown) return false;
  if (apply) {
    sensors.shown = shown;
    store.appendStream(s.examId, { op: "upsert", session_id: s.id, patch: { phone_sensors: state } });
  }
  return true;
}

/**
 * A request of telemetry from the phone (POST /sessions/{id}/phone-sensors, validated by
 * phone-sensors.ts). Batches are taken in sequence order: one already taken is acknowledged without
 * being applied again. Samples are dated on the server's clock (the request's arrival less how long
 * before sending the phone took them), never later than now, never before the last sample taken and
 * never more than PHONE_SENSORS.maxBackdateMs back. While the candidate is not in the exam they are
 * kept but raise nothing.
 */
export function notePhoneSensors(store: Store, sessionId: string, deviceId: string, body: SensorBatchBody, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s || ended(s)) return { accepted: 0, duplicates: 0, lastSeq: 0 };
  const st = state(s);
  const previous = st.sensors;
  if (!previous || previous.deviceId !== deviceId) {
    st.sensors = { deviceId, lastSeq: 0, lastAt: previous?.lastAt ?? 0, receivedAt: now, batches: previous?.batches ?? 0, missing: previous?.missing ?? 0,
      dropped: previous?.dropped ?? 0, sensors: body.sensors, recent: previous?.recent ?? [], pending: {}, peak: {}, shown: previous?.shown };
  }
  const sensors = st.sensors!;
  sensors.sensors = { ...body.sensors };
  sensors.receivedAt = now;
  const offset = now - body.sent_at;
  let accepted = 0, duplicates = 0;
  for (const batch of body.batches) {
    if (batch.seq <= sensors.lastSeq) { duplicates += 1; continue; }
    if (sensors.lastSeq > 0) sensors.missing += batch.seq - sensors.lastSeq - 1;
    sensors.lastSeq = batch.seq;
    sensors.batches += 1;
    sensors.dropped += batch.dropped ?? 0;
    accepted += 1;
    for (const sample of batch.samples) {
      const at = Math.min(now, Math.max(sensors.lastAt, now - PHONE_SENSORS.maxBackdateMs, sample.t + offset));
      const { t: _phoneClock, ...features } = sample;
      const row: SensorRow = { at, ...features };
      sensors.lastAt = at;
      sensors.recent.push(row);
      if (live(store, s)) noteSensorSample(store, s, sensors, row);
    }
    if (sensors.recent.length > PHONE_SENSORS.recentKept) sensors.recent.splice(0, sensors.recent.length - PHONE_SENSORS.recentKept);
  }
  // The stream is back, unless the phone says it has no sensor to read.
  const none = Object.values(body.sensors).every((available) => !available);
  if (none) hold(store, s, "PHONE_SENSORS_UNAVAILABLE", now, { reason: "no_sensors" }, now);
  else release(store, s, "PHONE_SENSORS_UNAVAILABLE", now);
  syncSensorTile(store, s, true);
  return { accepted, duplicates, lastSeq: sensors.lastSeq };
}

/** Periodic sensor work for one session: overdue telemetry, the end of a pause, the tile. */
function sensorWork(store: Store, s: SessionRow, now: number, apply: boolean) {
  let due = false;
  if (!live(store, s) || ended(s)) {
    if (closeSensorConditions(store, s, now, apply)) due = true;
    const sensors = s.signals?.sensors;
    if (ended(s) && sensors?.recent.length) {
      due = true;
      // Data minimisation: the samples go when the session ends; the counts stay with its record.
      if (apply) sensors.recent = [];
    }
  }
  const overdue = ended(s) ? undefined : sensorsOverdue(store, s, now);
  if (overdue) {
    due = true;
    if (apply) hold(store, s, "PHONE_SENSORS_UNAVAILABLE", overdue.at, { reason: overdue.reason }, now);
  }
  if (syncSensorTile(store, s, apply)) due = true;
  return due;
}

// ---------------------------------------------------------------- consent withdrawn mid-exam (#128)

/** Capabilities the exam needs while the candidate takes it. Integrity checks are part of every laptop exam that granted them. */
function requiredCapabilities(store: Store, examId: string): [ConsentDevice, ConsentCapability][] {
  const policy = mediaPolicy(store, examId);
  return [
    ...(policy.camera ? [["laptop", "camera"] as [ConsentDevice, ConsentCapability]] : []),
    ...(policy.screen ? [["laptop", "screen"] as [ConsentDevice, ConsentCapability]] : []),
    ...(policy.microphone ? [["laptop", "microphone"] as [ConsentDevice, ConsentCapability]] : []),
    ["laptop", "integrity"],
    ...(policy.phoneEvidence ? [["phone", "snapshot"] as [ConsentDevice, ConsentCapability]] : []),
    ...(policy.phoneEvidence && policy.camera ? [["phone", "live_video"] as [ConsentDevice, ConsentCapability]] : []),
    // Phone lockdown mode (SDD §12.6): always on for phone-evidence exams.
    ...(policy.phoneEvidence && policy.camera ? [["phone", "sensors"] as [ConsentDevice, ConsentCapability]] : []),
  ];
}

/** CONSENT_WITHDRAWN conditions that should hold now: a required capability granted earlier in the session and withdrawn since. */
function withdrawnKeys(store: Store, s: SessionRow) {
  const keys = new Map<string, FindingDetails>();
  if (!live(store, s)) return keys;
  for (const [device, capability] of requiredCapabilities(store, s.examId)) {
    if (consentWithdrawn(store, s.id, device, capability)) keys.set(`CONSENT_WITHDRAWN:${device}:${capability}`, { device, capability });
  }
  return keys;
}

/**
 * Hold CONSENT_WITHDRAWN for each required capability withdrawn mid-exam, release it once granted
 * again. Called when a consent answer is recorded (consent.ts) and on every tick, which also covers
 * a withdrawal made while paused that is still in force when the exam resumes. With `apply` false
 * only says whether something would change.
 */
export function noteConsentChange(store: Store, s: SessionRow, now: number, apply = true) {
  const wanted = withdrawnKeys(store, s);
  const held = Object.keys(s.signals?.conditions ?? {}).filter((key) => key.startsWith("CONSENT_WITHDRAWN:"));
  let due = false;
  for (const [key, details] of wanted) {
    // Held and not being cleared (a withdrawal again within the debounce re-holds the same episode).
    if (held.includes(key) && s.signals!.conditions[key].clearedAt === undefined) continue;
    due = true;
    if (apply) hold(store, s, key, now, details, now);
  }
  for (const key of held) {
    if (wanted.has(key) || !live(store, s) || s.signals!.conditions[key].clearedAt !== undefined) continue;
    due = true;
    if (apply) release(store, s, key, now);
  }
  return due;
}

/** Required streams that are down while the candidate is meant to be in the exam, with no loss held (lost while paused, #128). */
function absentOnResume(store: Store, s: SessionRow) {
  if (!live(store, s)) return [];
  return requiredStreams(store, s.examId).filter((stream) => {
    const row = s.media?.streams[stream];
    return !!row && !row.live && !s.signals?.conditions[`STREAM_LOST:${stream}`];
  });
}

/** A phone is polling for this session again (a new pairing after an unpair). */
export function notePhoneBack(store: Store, sessionId: string, at: number) {
  const s = store.sessions.get(sessionId);
  if (s?.signals?.conditions.PHONE_UNPAIRED) release(store, s, "PHONE_UNPAIRED", at);
}

// ---------------------------------------------------------------- AI worker liveness

/**
 * The AI worker polled /worker/state for this exam (its heartbeat). In memory only: a restart
 * restarts the clock. A sharded worker (#127) reports its shard: every shard of the current
 * generation must keep polling, because each one alone watches its sessions.
 *
 * Resharding (#144 S1): each shard count is a generation, begun at its first poll (or its first
 * poll after it fell silent). The newest generation still polling is the current one; a shard of
 * it that has not polled yet counts from the generation's start, so the other new shards get the
 * usual silence allowance to start, and one that never starts still raises the alarm. Old
 * shards still polling during a rollout neither hide a missing new shard nor raise an alarm, and
 * a rollout abandoned before every new shard started falls back to the old generation.
 */
export function noteWorkerPoll(store: Store, examId: string, now = Date.now(), shard?: { index: number; count: number },
  health?: { behind: boolean; tier0?: number; tier1?: number }) {
  store.liveSignals.workerSeen.set(examId, now);
  noteWorkerHealth(store, examId, now, shard ?? { index: 0, count: 1 }, health);
  const shards = store.liveSignals.workerShards;
  if (!shard || shard.count <= 1) { shards.delete(examId); return; }
  let generations = shards.get(examId);
  if (!generations) shards.set(examId, generations = new Map());
  let row = generations.get(shard.count);
  if (!row || newestPoll(row) < now - T.workerSilentMs) generations.set(shard.count, row = { since: now, seen: new Map() });
  row.seen.set(shard.index, now);
  // Generations silent for long are forgotten (a reshard back to their count begins anew).
  for (const [count, other] of generations) if (other !== row && newestPoll(other) < now - 10 * T.workerSilentMs) generations.delete(count);
}

type ShardGeneration = { since: number; seen: Map<number, number> };
const newestPoll = (row: ShardGeneration) => Math.max(row.since, ...row.seen.values());

/** The generation that decides liveness: the newest one still polling, else the newest one. */
function currentGeneration(generations: Map<number, ShardGeneration>, now: number): [number, ShardGeneration] | undefined {
  const rows = [...generations].sort((a, b) => b[1].since - a[1].since);
  return rows.find(([, row]) => newestPoll(row) >= now - T.workerSilentMs) ?? rows[0];
}

/**
 * A shard's load report with its poll (#154 item 4): behind (from when it first said so), its Tier 0
 * sample ratio and its Tier 1 share. A poll without one (an older worker) clears it.
 */
function noteWorkerHealth(store: Store, examId: string, now: number, shard: { index: number; count: number },
  health?: { behind: boolean; tier0?: number; tier1?: number }) {
  const all = store.liveSignals.workerHealth;
  let rows = all.get(examId);
  const key = `${Math.max(1, shard.count)}:${shard.index}`;
  if (!health) { rows?.delete(key); return; }
  if (!rows) all.set(examId, rows = new Map());
  const before = rows.get(key);
  rows.set(key, { behind: health.behind, at: now, ...(health.behind ? { since: before?.behind ? before.since ?? now : now } : {}),
    ...(health.tier0 !== undefined ? { tier0: health.tier0 } : {}), ...(health.tier1 !== undefined ? { tier1: health.tier1 } : {}) });
}

/**
 * The shards of the current generation whose latest poll (within the silence allowance) says they
 * are behind (#154 item 4): Tier 0 cannot keep its rate, or Tier 1 had to be shed to keep it.
 */
function behindShards(store: Store, examId: string, now: number) {
  const rows = store.liveSignals.workerHealth.get(examId);
  if (!rows?.size) return [];
  const generations = store.liveSignals.workerShards.get(examId);
  const count = (generations && currentGeneration(generations, now)?.[0]) ?? 1;
  return [...rows].filter(([key, row]) => key.startsWith(`${count}:`) && row.behind && row.at >= now - T.workerSilentMs).map(([, row]) => row);
}

/** The poll time that decides liveness: the oldest across the current generation's shards (one not seen yet: its start). */
function oldestShardPoll(store: Store, examId: string, now: number): number | undefined {
  const generations = store.liveSignals.workerShards.get(examId);
  const current = generations && currentGeneration(generations, now);
  if (!current) return store.liveSignals.workerSeen.get(examId);
  const [count, row] = current;
  let oldest = Infinity;
  for (let index = 0; index < count; index++) oldest = Math.min(oldest, row.seen.get(index) ?? row.since);
  return oldest;
}

export function watchedExams(store: Store) {
  const exams = new Set<string>();
  for (const s of store.sessions.values()) if (inExam(store, s)) exams.add(s.examId);
  for (const examId of exams) if (mediaPolicy(store, examId).transport !== "livekit") exams.delete(examId);
  return exams;
}

/**
 * Whether the AI checks are running for an exam: idle (nobody taking a live-media exam), ok, down
 * (a worker shard stopped polling), or behind (#154 item 4: a shard reports it cannot keep up; the
 * light checks keep their rate first and the heavier ones run less often or not at all). Down wins.
 */
export function aiWorkerStatus(store: Store, examId: string, now = Date.now(), watched = watchedExams(store)) {
  const seen = store.liveSignals.workerSeen.get(examId);
  if (!watched.has(examId)) return { state: "idle" as const, last_seen_at: seen ?? null };
  const since = Math.max(oldestShardPoll(store, examId, now) ?? 0, store.liveSignals.workerWatch.get(examId) ?? now);
  const silent = now - since;
  if (silent > T.workerSilentMs) return { state: "down" as const, last_seen_at: seen ?? null, silent_s: Math.round(silent / 1000), since };
  const behind = behindShards(store, examId, now);
  if (behind.length) {
    const tier0 = behind.flatMap((row) => row.tier0 === undefined ? [] : [row.tier0]);
    const tier1 = behind.flatMap((row) => row.tier1 === undefined ? [] : [row.tier1]);
    return { state: "behind" as const, last_seen_at: seen ?? null, since: Math.min(...behind.map((row) => row.since ?? row.at)),
      shards_behind: behind.length, tier0_ratio: tier0.length ? Math.min(...tier0) : null, tier1_scale: tier1.length ? Math.min(...tier1) : null };
  }
  return { state: "ok" as const, last_seen_at: seen ?? null };
}

const workerItem = (store: Store, examId: string, kind: "worker_silent" | "worker_behind" = "worker_silent") =>
  [...store.triageItems.values()].find((i) => i.examId === examId && i.kind === "system" && i.status === "open" && i.alarm?.kind === kind);

function workerWork(store: Store, now: number, apply: boolean) {
  const watched = watchedExams(store);
  const watch = store.liveSignals.workerWatch;
  for (const examId of [...watch.keys()]) if (!watched.has(examId)) watch.delete(examId);
  for (const examId of watched) if (!watch.has(examId)) watch.set(examId, now);
  if (apply) for (const examId of [...store.liveSignals.workerHealth.keys()]) if (!watched.has(examId)) store.liveSignals.workerHealth.delete(examId);
  let due = false;
  for (const examId of watched) {
    const status = aiWorkerStatus(store, examId, now, watched);
    if (behindWork(store, examId, status, now, apply)) due = true;
    const item = workerItem(store, examId);
    if (status.state === "down" && (!item || item.alarm!.recoveredAt !== undefined)) {
      due = true;
      if (!apply) continue;
      // No duration in the text: the console words it from `alarm.since` at view time.
      const reason = "Automatic checks have stopped. Watch candidates directly until this clears.";
      if (item) {
        item.alarm = { kind: "worker_silent", since: status.since };
        item.reason = reason;
        item.severity = "high";
        item.updatedAt = now;
        persistItem(item);
        continue;
      }
      const exam = store.exams.get(examId)!;
      const created: TriageItem = {
        id: randomUUID(), orgId: exam.orgId, examId, sessionId: "", kind: "system", severity: "high", reason, types: [], episodeIds: [], evidence: [],
        riskAtCreation: 0, status: "open", createdAt: now, updatedAt: now, alarm: { kind: "worker_silent", since: status.since },
      };
      store.triageItems.set(created.id, created);
      store.audit.push({ orgId: exam.orgId, action: "worker.silent", payload: { examId, itemId: created.id, lastSeenAt: status.last_seen_at } });
      persistItem(created);
    } else if (status.state !== "down" && item && item.alarm!.recoveredAt === undefined) {
      // Polling again (ok, or behind: running, if not at full rate, #154).
      due = true;
      if (!apply) continue;
      item.alarm!.recoveredAt = now;
      item.reason = "Automatic checks are running again. Review what happened meanwhile, then acknowledge.";
      item.updatedAt = now;
      persistItem(item);
    }
  }
  return due;
}

/**
 * #154 item 4: one exam-wide item while a worker shard reports it is behind (AWS campaign 2: above
 * about 7 candidates per process flags came 26-38 s late and most short events were missed, with
 * nothing to tell staff). Medium: the checks still run, the light ones at their rate, the heavier
 * ones less often or not at all. It recovers once every shard keeps up again; while a shard is
 * silent (down) the worker_silent alarm speaks instead and this one waits.
 */
function behindWork(store: Store, examId: string, status: ReturnType<typeof aiWorkerStatus>, now: number, apply: boolean) {
  const item = workerItem(store, examId, "worker_behind");
  if (status.state === "behind" && (!item || item.alarm!.recoveredAt !== undefined)) {
    if (!apply) return true;
    // No duration in the text: the console words it from `alarm.since` at view time.
    const reason = "Automatic checks are behind: flags may come late and some may be missed. Watch candidates directly until this clears.";
    if (item) {
      item.alarm = { kind: "worker_behind", since: status.since };
      item.reason = reason;
      item.updatedAt = now;
      persistItem(item);
      return true;
    }
    const exam = store.exams.get(examId)!;
    const created: TriageItem = {
      id: randomUUID(), orgId: exam.orgId, examId, sessionId: "", kind: "system", severity: "medium", reason, types: [], episodeIds: [], evidence: [],
      riskAtCreation: 0, status: "open", createdAt: now, updatedAt: now, alarm: { kind: "worker_behind", since: status.since },
    };
    store.triageItems.set(created.id, created);
    store.audit.push({ orgId: exam.orgId, action: "worker.behind", payload: { examId, itemId: created.id, shardsBehind: status.shards_behind,
      tier0Ratio: status.tier0_ratio, tier1Scale: status.tier1_scale } });
    persistItem(created);
    return true;
  }
  if (status.state === "ok" && item && item.alarm!.recoveredAt === undefined) {
    if (!apply) return true;
    item.alarm!.recoveredAt = now;
    item.reason = "Automatic checks have caught up. Review what happened meanwhile, then acknowledge.";
    item.updatedAt = now;
    persistItem(item);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- media-server outage (#144 L1)

const mediaItem = (store: Store, examId: string) =>
  [...store.triageItems.values()].find((i) => i.examId === examId && i.kind === "system" && i.status === "open" && i.alarm?.kind === "media_outage");

/** The session's STREAM_LOST conditions that still hold (not the intermittent rule's). */
const lostConditions = (s: SessionRow) =>
  Object.entries(s.signals?.conditions ?? {}).filter(([key, c]) => key.startsWith("STREAM_LOST:") && c.clearedAt === undefined);

/**
 * One exam-wide item when most of a live-media exam's candidates lose a required stream together
 * (MEDIA_OUTAGE) and the server has its own evidence of a media-server outage (#146 item 1: a failed
 * room listing, or a drop across the organisation or the server): a LiveKit restart, or the room
 * failing. Their STREAM_LOST conditions are held back (`outage`) while it lasts, at most
 * MEDIA_OUTAGE.maxHoldMs each; one already open ends there with its risk. When the outage ends, a
 * stream still lost counts from then after MEDIA_OUTAGE.settleMs, so a candidate who stays dark is
 * still flagged on their own. With `apply` false only says whether something would change.
 */
function mediaWork(store: Store, now: number, apply: boolean) {
  const rooms = new Map<string, SessionRow[]>();
  for (const s of store.sessions.values()) {
    if (!live(store, s)) continue;
    let room = rooms.get(s.examId);
    if (!room) {
      if (!requiredStreams(store, s.examId).length) continue;
      rooms.set(s.examId, room = []);
    }
    room.push(s);
  }
  for (const item of store.triageItems.values()) {
    if (item.kind === "system" && item.status === "open" && item.alarm?.kind === "media_outage" && !rooms.has(item.examId)) rooms.set(item.examId, []);
  }
  let due = false;
  // A loss held back too long counts on its own from now (#146 item 1), whatever the alarm; so do a
  // session's losses once its hold budget under the alarm is spent (#150 item 1).
  for (const [examId, sessions] of rooms) {
    const alarm = alarmKey(mediaItem(store, examId));
    for (const s of sessions) {
      const spent = alarm !== undefined && holdUsed(s, alarm, now) >= MEDIA_OUTAGE.maxHoldMs;
      for (const [, c] of lostConditions(s)) {
        if (!c.outage || (!spent && now - (c.heldAt ?? now) < MEDIA_OUTAGE.maxHoldMs)) continue;
        due = true;
        if (!apply) continue;
        delete c.outage;
        delete c.heldAt;
        delete c.waitMs;
        c.capped = true;
        c.since = now;
      }
      if (apply) holdEnded(s, now);
    }
  }
  // Per room, the sessions whose loss is part of the outage (held back) or recent enough to be (lost
  // together); per organisation and for the server, how many live-media sessions are down (evidence).
  const downIn = new Map<string, SessionRow[]>();
  const scopes = new Map<string, { active: number; down: number }>();
  const count = (key: string, down: boolean) => {
    const scope = scopes.get(key) ?? { active: 0, down: 0 };
    scope.active++;
    if (down) scope.down++;
    scopes.set(key, scope);
  };
  const orgOf = (examId: string) => "org:" + (store.exams.get(examId)?.orgId ?? "");
  for (const [examId, sessions] of rooms) {
    const down = sessions.filter((s) => lostConditions(s).some(([, c]) => c.outage || (!c.capped && c.since >= now - MEDIA_OUTAGE.windowMs)));
    downIn.set(examId, down);
    for (const s of sessions) { const d = down.includes(s); count("server", d); count(orgOf(examId), d); }
  }
  const dropped = (key: string) => {
    const scope = scopes.get(key);
    return !!scope && scope.down >= MEDIA_OUTAGE.scopeMinSessions && scope.down >= MEDIA_OUTAGE.fraction * scope.active;
  };
  const evidence = (examId: string) => {
    const fault = store.liveSignals.mediaFaults.get(examId);
    return (fault !== undefined && fault >= now - MEDIA_OUTAGE.faultMs) || dropped("server") || dropped(orgOf(examId));
  };
  for (const [examId, sessions] of rooms) {
    const down = downIn.get(examId)!;
    const held = down.filter((s) => lostConditions(s).some(([, c]) => c.outage)).length;
    const item = mediaItem(store, examId);
    const alarmOn = !!item && item.alarm!.recoveredAt === undefined;
    // Raised only on server-side evidence (#146 item 1). It lasts while losses are held back
    // together; once every hold has run out (maxHoldMs) the losses count one by one and it ends.
    // Past maxHoldMs it needs fresh server evidence to go on (#150 item 1): candidates cycling their
    // streams keep "most of the room" dark, but never the server's own evidence.
    const together = down.length >= MEDIA_OUTAGE.minSessions && down.length >= MEDIA_OUTAGE.fraction * sessions.length;
    const young = alarmOn && now - item!.alarm!.since < MEDIA_OUTAGE.maxHoldMs;
    const holds = together && (young || evidence(examId));
    if (holds) {
      const fresh = down.flatMap((s) => lostConditions(s).filter(([, c]) => !c.outage && !c.capped && c.since >= now - MEDIA_OUTAGE.windowMs)
        .map(([key]) => [s, key] as const));
      if (!fresh.length && alarmOn) continue;
      due = true;
      if (!apply) continue;
      // Dated from the first loss that is part of it.
      const since = Math.min(now, ...down.flatMap((s) => lostConditions(s).filter(([, c]) => c.outage || c.since >= now - MEDIA_OUTAGE.windowMs).map(([, c]) => c.since)));
      const alarm = alarmKey(alarmOn ? item : raiseMediaAlarm(store, examId, item, since, now))!;
      for (const [s, key] of fresh) {
        // A session that already spent its budget under this alarm (#150 item 1): a new loss is its own,
        // flagged after the usual grace, and no longer counts toward the outage.
        if (holdUsed(s, alarm, now) >= MEDIA_OUTAGE.maxHoldMs) { s.signals!.conditions[key].capped = true; continue; }
        holdBack(store, s, key, now);
        holdStarted(s, alarm, now);
      }
    } else if (held || alarmOn) {
      due = true;
      if (!apply) continue;
      // Over: a stream still lost counts from now, once clients had time to publish again.
      for (const s of sessions) {
        for (const [, c] of lostConditions(s)) {
          if (!c.outage) continue;
          delete c.outage;
          delete c.heldAt;
          c.since = now;
          c.waitMs = MEDIA_OUTAGE.settleMs;
        }
        holdEnded(s, now);
      }
      if (alarmOn) {
        item!.alarm!.recoveredAt = now;
        // Held too long (maxHoldMs, a spent hold budget, or no fresh server evidence past it, #150 item 1):
        // the streams still lost are flagged one by one from here; the media server may still be down.
        const capped = together || sessions.some((s) => lostConditions(s).some(([, c]) => c.capped));
        item!.alarm!.ended = capped ? "capped" : "recovered";
        item!.reason = capped ? "Streams still lost are now flagged one by one. Review what happened meanwhile, then acknowledge."
          : "Live video is back. Review what happened meanwhile, then acknowledge.";
        item!.updatedAt = now;
        persistItem(item!);
      }
    }
  }
  if (apply) for (const [examId, at] of store.liveSignals.mediaFaults) if (at < now - MEDIA_OUTAGE.faultMs) store.liveSignals.mediaFaults.delete(examId);
  return due;
}

/**
 * Hold one stream loss back as part of the outage. An episode that already opened, before the alarm,
 * is never zeroed (#146 item 1): it ends here with its risk, and the loss from here on is held back.
 */
function holdBack(store: Store, s: SessionRow, key: string, now: number) {
  const st = state(s);
  const c = st.conditions[key];
  const stream = key.slice("STREAM_LOST:".length);
  const span = st.streams?.[stream]?.at(-1);
  if (span && span.to === undefined) span.outage = true;
  if (!c.episodeId) { c.outage = true; c.heldAt = now; return; }
  release(store, s, key, now);
  // Still lost: held back like the others, so it counts again if it stays lost after the outage.
  if (!st.conditions[key] && streamLost(s, stream)) st.conditions[key] = { since: now, details: { stream }, outage: true, heldAt: now };
}

/** Names one media-outage alarm (#150 item 1): re-raising the same item starts a new one. */
const alarmKey = (item: TriageItem | undefined) => item?.alarm && item.alarm.recoveredAt === undefined ? `${item.id}:${item.alarm.since}` : undefined;

/** Time the session's losses were held back under this alarm, the current hold included (#150 item 1). */
function holdUsed(s: SessionRow, alarm: string, now: number) {
  const h = s.signals?.outageHold;
  if (!h || h.alarm !== alarm) return 0;
  return h.usedMs + (h.from !== undefined ? Math.max(0, now - h.from) : 0);
}

/** One of the session's losses is held back under this alarm from `now`. */
function holdStarted(s: SessionRow, alarm: string, now: number) {
  const st = state(s);
  if (st.outageHold?.alarm !== alarm) st.outageHold = { alarm, usedMs: 0 };
  st.outageHold.from ??= now;
}

/** None of the session's losses is held back any more: the time since `from` is spent from its budget. */
function holdEnded(s: SessionRow, at: number) {
  const h = s.signals?.outageHold;
  if (!h || h.from === undefined || lostConditions(s).some(([, c]) => c.outage)) return;
  h.usedMs += Math.max(0, at - h.from);
  delete h.from;
}

function raiseMediaAlarm(store: Store, examId: string, item: TriageItem | undefined, since: number, now: number): TriageItem {
  // No duration in the text: the console words it from `alarm.since` at view time.
  const reason = "Live video stopped for most candidates at once (media server). For the first few minutes their streams are not flagged one by one: watch candidates directly until it is back.";
  if (item) {
    item.alarm = { kind: "media_outage", since };
    item.reason = reason;
    item.severity = "high";
    item.updatedAt = now;
    persistItem(item);
    return item;
  }
  const exam = store.exams.get(examId)!;
  const created: TriageItem = {
    id: randomUUID(), orgId: exam.orgId, examId, sessionId: "", kind: "system", severity: "high", reason, types: [], episodeIds: [], evidence: [],
    riskAtCreation: 0, status: "open", createdAt: now, updatedAt: now, alarm: { kind: "media_outage", since },
  };
  store.triageItems.set(created.id, created);
  store.audit.push({ orgId: exam.orgId, action: "media.outage", payload: { examId, itemId: created.id, since } });
  persistItem(created);
  return created;
}

// ---------------------------------------------------------------- periodic work

/** Time a live session's hint stream became overdue, if it has. */
function hintsOverdue(store: Store, s: SessionRow, now: number) {
  const watch = store.liveSignals.hintWatch;
  if (!inExam(store, s)) { watch.delete(s.id); return undefined; }
  if (s.connectivity === "offline") return undefined;
  if (!watch.has(s.id)) watch.set(s.id, now);
  const hints = s.signals?.hints;
  const reconnected = s.connectionSignal?.kind === "RECONNECTED" ? s.connectionSignal.at : 0;
  const from = Math.max(hints ? Math.max(hints.lastAt, watch.get(s.id)!) : watch.get(s.id)!, reconnected);
  const due = from + (hints ? T.hintStaleMs : T.hintFirstMs);
  return now >= due && !s.signals?.conditions.HINTS_UNAVAILABLE ? { at: due, reason: hints ? "stopped" : "not_received" } : undefined;
}

function sessionWork(store: Store, s: SessionRow, now: number, apply: boolean) {
  let due = false;
  const st = s.signals;
  if (st) {
    for (const [key, c] of Object.entries(st.conditions)) {
      if (!settleDue(store, s, key, c, now)) continue;
      due = true;
      if (!apply) continue;
      if (ended(s)) {
        // The exam is over for this candidate: nothing stays open.
        if (c.episodeId) { c.clearedAt ??= now; delete st.conditions[key]; report(store, s, key, c, "end", now); } else delete st.conditions[key];
      } else settle(store, s, key, now);
    }
    if (ended(s) && (st.window || st.clipboard || st.streams || st.lockdown || st.appsLeftOpen)) {
      due = true;
      if (apply) { delete st.window; delete st.clipboard; delete st.streams; delete st.lockdown; delete st.appsLeftOpen; }
    }
  }
  // A laptop in the exam reporting itself DEGRADED (#121): held from the first tick that sees it.
  const degraded = s.observed === "DEGRADED" && live(store, s);
  const degradedOpen = !!s.signals?.conditions.LAPTOP_DEGRADED;
  if (degraded !== degradedOpen) {
    due = true;
    if (apply) {
      if (degraded) hold(store, s, "LAPTOP_DEGRADED", now, {}, now);
      else release(store, s, "LAPTOP_DEGRADED", now);
    }
  }
  if (sensorWork(store, s, now, apply)) due = true;
  const overdue = hintsOverdue(store, s, now);
  if (overdue) {
    due = true;
    if (apply) hold(store, s, "HINTS_UNAVAILABLE", overdue.at, { reason: overdue.reason }, now);
  }
  if (ended(s)) return due;
  // Already open when the outage was confirmed (#144 G1): the outage part is closed with no risk. The
  // candidate's own time before it (offline before the drop started, or before the server went down)
  // keeps its risk (#146 item 2): the episode is split there, as the clock splits its hold.
  const offline = s.signals?.conditions.LAPTOP_DISCONNECTED;
  const confirmed = confirmedOffline(store, s);
  if (offline?.episodeId && offline.clearedAt === undefined && offline.details.outage === undefined && confirmed) {
    due = true;
    if (apply) {
      const from = Math.min(now, confirmed.confirmedFrom ?? offline.since);
      const details = offline.details;
      if (from > offline.since) {
        offline.clearedAt = from;
        delete state(s).conditions.LAPTOP_DISCONNECTED;
        report(store, s, "LAPTOP_DISCONNECTED", offline, "end", now);
        instant(store, s, "LAPTOP_DISCONNECTED", "server", SPECS.LAPTOP_DISCONNECTED.detector, from, { ...details, outage: "gateway" }, now, 1, now);
      } else {
        hold(store, s, "LAPTOP_DISCONNECTED", offline.since, { ...details, outage: "gateway" }, now);
        release(store, s, "LAPTOP_DISCONNECTED", now);
      }
      // Still offline: held while confirmed, so it counts again if the confirmation lapses (#147 item 3).
      const st = state(s);
      if (s.connectivity !== "online" && !st.conditions.LAPTOP_DISCONNECTED) st.conditions.LAPTOP_DISCONNECTED = { since: now, details, outage: true };
    }
  } else if (offline?.outage && !offline.episodeId && !confirmed && live(store, s)) {
    // The confirmation lapsed (#147 item 3, #148 item 2: the reconnect window after a restart or stall
    // ended, or a gateway drop is no longer confirmed) and the laptop is still offline: its own outage
    // from then, after the usual grace. While staff pause the exam it waits, held (#153 item 3).
    due = true;
    if (apply) {
      const attempt = store.examAttempts.get(s.enrollmentId);
      const lapsed = attempt?.sessionId === s.id ? attempt.offline?.reviewFrom : undefined;
      delete offline.outage;
      offline.since = lapsed !== undefined && lapsed >= offline.since && lapsed <= now ? lapsed : now;
      settle(store, s, "LAPTOP_DISCONNECTED", now);
    }
  }
  // A leave's live clock stops while the exam is not live and restarts on resume (#135).
  if (leaveClockDue(store, s, now)) {
    due = true;
    if (apply) followLeaveClock(store, s, now);
  }
  // Back in the exam with a required stream still down (lost while paused or before the exam, #128):
  // the loss is recorded now and counts after the usual grace period.
  for (const stream of absentOnResume(store, s)) {
    due = true;
    if (!apply) continue;
    const row = s.media!.streams[stream];
    row.lostAt ??= now;
    const [kind, source] = stream.split(":");
    store.recordServerEvent(s.id, "STREAM_LOST", { kind, source, stream, reason: "absent_on_resume" }, now);
  }
  if (noteConsentChange(store, s, now, apply)) due = true;
  // A required network lock the laptop has not reported on (network.ts).
  if (networkWork(store, s, now, apply)) due = true;
  // Windows that moved on: toggling and frequent leaves open or end with the clock too (#128).
  for (const [stream, spans] of Object.entries(s.signals?.streams ?? {})) {
    const facts = intermittentFacts(spans, now);
    if (follow(store, s, `STREAM_INTERMITTENT:${stream}`, facts && { since: facts.since, details: { stream, ...facts.details } }, now, apply)) due = true;
  }
  if (s.signals?.window?.leaves && follow(store, s, "EXAM_WINDOW_FREQUENT", frequentFacts(s.signals.window.leaves, now), now, apply)) due = true;
  // An ongoing leave pushes the whole-exam total over on the clock (#133); once open it stays open.
  const total = cumulativeFacts(s.signals?.window, now);
  if (total && follow(store, s, "EXAM_WINDOW_CUMULATIVE", total, now, apply)) due = true;
  return due;
}

/** True when signalsTick would change something. Only in-memory clocks (never checkpointed) are touched. */
export function signalsDue(store: Store, now = Date.now()) {
  if (mediaWork(store, now, false)) return true;
  for (const s of store.sessions.values()) if (sessionWork(store, s, now, false)) return true;
  return workerWork(store, now, false);
}

/** Open and close signal episodes whose time has come, note overdue hint streams, and watch the media server and the AI worker. */
export function signalsTick(store: Store, now = Date.now()) {
  // First: a media outage holds stream losses back before their grace runs out (#144 L1).
  mediaWork(store, now, true);
  for (const s of store.sessions.values()) sessionWork(store, s, now, true);
  workerWork(store, now, true);
}
