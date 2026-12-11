import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { z } from "zod";
import { mediaEnabled, type AppConfig } from "./config.js";
import { enqueuePersist, insertAiFinding, upsertTriageItem } from "./db/persist.js";
import { accessToken, mediaPolicy, roomName, screenCode, SCREEN_CODE_WINDOW_MS, verifyScreenCode, WORKER_MEDIA_TOKEN_TTL_S } from "./media.js";
import { reconcileGrants, recordGrant } from "./media-revoke.js";
import { ApiError, erasedError, sessionErased, type StaffContext, type Store } from "./store.js";
import { parseBody } from "./validation.js";
import { textFingerprint, workerChecks } from "./prechecks.js";
import { baselineKinds } from "./worker-baselines.js";
import { aiWorkerStatus, deskViewLost, lostStreams, noteWorkerPoll, signalsDue, signalsTick } from "./signals.js";
import { MAX_WORKER_SHARDS, shardOf } from "./shard.js";
import { itemStills } from "./stills.js";
import { clipsForItem, clipView } from "./clips.js";

/**
 * Server-side AI findings, risk score and the invigilator triage queue (#99, #102).
 *
 * The AI worker (ai_worker/, a trusted server-side service) watches the exam room and reports
 * findings with evidence pointers. It never decides anything: findings raise a per-session risk
 * score, the score and high-severity findings put items in a shared queue, and an invigilator
 * claims each item and records what they did. Random spot checks keep quiet candidates covered.
 */

// ---------------------------------------------------------------- finding types and weights

/** Findings the AI worker may report (POST /worker/findings). */
export const WORKER_FINDING_TYPES = ["FACE_ABSENT", "MULTIPLE_FACES", "SCREEN_CODE_MISSING", "SCREEN_CODE_MISMATCH", "PHONE_VIEW_CHANGED", "SPEECH_DETECTED",
  // Tier 1 (#100): triggered, budgeted detectors (ai_worker/tier1.py).
  "SECOND_PERSON", "PHONE_ON_DESK", "BOOK_OR_PAPER", "IDENTITY_MISMATCH", "LOOKING_AWAY_PATTERN",
  // Media health (#119): a watched track (phone desk view, laptop camera, screen share) muted or frozen.
  "STREAM_STALLED",
  // Master parity (docs/master-parity.md): speech while the lips stay still (ai_worker/lips.py), repeated
  // glances at one spot off the screen (headpose.py GlanceTargetMonitor), an extra laptop or monitor (objects.py).
  "SPEECH_NOT_CANDIDATE", "GLANCE_TARGET_PATTERN", "EXTRA_SCREEN"] as const;
/**
 * Findings the control plane derives itself (signals.ts): laptop integrity hints and exam-page
 * signals, which the candidate's own device reports (#115), and stream and device loss the
 * server observes (#118). The AI worker can never report these.
 */
export const SIGNAL_FINDING_TYPES = ["MULTI_MONITOR", "REMOTE_CONTROL", "VM", "VIRTUAL_CAMERA", "HIDDEN_OVERLAY", "EXAM_WINDOW_LEFT",
  "CLIPBOARD_ATTEMPT", "HINTS_UNAVAILABLE", "HINTS_INCONSISTENT", "PHONE_LOST", "PHONE_UNPAIRED", "LAPTOP_DISCONNECTED", "STREAM_LOST", "LAPTOP_DEGRADED", "CONSENT_WITHDRAWN",
  // Laptop network lock and phone hotspot (network.ts).
  "NETWORK_LOCK_OFF", "NETWORK_LOCK_TAMPERED", "NETWORK_LOCK_UNAVAILABLE", "NOT_ON_HOTSPOT", "HOTSPOT_EXTRA_DEVICES", "NETWORK_DATA_SPIKE",
  // Phone lockdown mode (SDD §12.6): the paired phone's sensor telemetry, judged by the server (signals.ts PHONE_SENSORS).
  "PHONE_MOVED", "PHONE_TO_EAR", "PHONE_COVERED", "MAGNETIC_ANOMALY", "PHONE_SENSORS_UNAVAILABLE",
  // Windows exam lockdown in the desktop app (signals.ts noteLockdownEvent).
  "LOCKDOWN_ATTEMPT", "LOCKDOWN_UNAVAILABLE", "APPS_LEFT_OPEN",
  // The laptop's running-app and device audit (signals.ts noteIntegrityHint, laptop.integrity.v2).
  "UNSIGNED_APP", "BLOCKED_APP", "SCRIPT_ENGINE", "AUDIO_DEVICE", "CAPTURE_DEVICE", "USB_STORAGE"] as const;
export const FINDING_TYPES = [...WORKER_FINDING_TYPES, ...SIGNAL_FINDING_TYPES] as const;
export type FindingType = typeof FINDING_TYPES[number];
/**
 * Queue items the control plane raises itself, not from AI findings (#118). They are separate
 * items (never folded into a session's finding alert) and resolved like any other item.
 * CLOCK_HOLD_REVIEW: offline time the server could not confirm waits for staff approval, or a
 * staff hold went past the time-back cap (assessment.ts).
 */
export const REVIEW_TYPES = ["CLOCK_HOLD_REVIEW", "CODE_SIMILARITY"] as const;
export type ReviewType = typeof REVIEW_TYPES[number];
export type TriageLevel = "high" | "medium" | "low";

/**
 * Risk weights, in one place. A session's score is
 *
 *   score = Σ episodes  severity × confidence × duration(d) × decay(age)
 *         + Σ overlapping pairs in COMBOS  boost × min(confidence) × duration(overlap) × decay(age of overlap)
 *
 * | Finding               | severity | queues at once | why                                             |
 * | --------------------- | -------- | -------------- | ----------------------------------------------- |
 * | SCREEN_CODE_MISMATCH  | 5        | yes (high)     | phone shows another or a recorded screen        |
 * | MULTIPLE_FACES        | 4        | yes (high)     | another person at the desk                      |
 * | SCREEN_CODE_MISSING   | 2.5      | no             | phone no longer sees this screen                |
 * | FACE_ABSENT           | 2        | no             | candidate left or covered the camera            |
 * | PHONE_VIEW_CHANGED    | 2        | no             | phone moved from its accepted placement         |
 * | SPEECH_DETECTED       | 1.5      | no             | talking (only when microphones are allowed)     |
 * | IDENTITY_MISMATCH     | 4.5      | yes (high)     | a re-check: webcam face ≠ enrolled selfie (a repeat confirms it, #118) |
 * | SECOND_PERSON         | 4        | yes (high)     | object detector: two or more people in view     |
 * | PHONE_ON_DESK         | 3        | no             | a (second) phone in view                        |
 * | BOOK_OR_PAPER         | 2        | no             | a book in view (loose paper is not detectable)  |
 * | LOOKING_AWAY_PATTERN  | 1.5      | no             | ≥ 4 long glances the same way within 2 min; weak alone |
 * | SPEECH_NOT_CANDIDATE  | 2.5      | no             | speech on the laptop mic while the candidate's lips stay still (someone else, or audio playing) |
 * | GLANCE_TARGET_PATTERN | 1.5      | no             | ≥ 6 glances at the same spot off the screen over ≥ 3 min; weak alone |
 * | EXTRA_SCREEN          | 2.5      | no             | another laptop, monitor or TV in view (desk view: beyond the candidate's own) |
 * | PHONE_UNPAIRED        | 4        | yes (high)     | the phone was unpaired during the exam (server) |
 * | PHONE_LOST            | 3.5      | yes (high)     | the paired phone stopped responding (server)    |
 * | STREAM_LOST           | 2.5      | no; desk view: yes (high) | webcam, screen, microphone or phone desk view gone > 15 s, or toggled under that (intermittent, #128); a shorter loss is a low-confidence instant (server) |
 * | LAPTOP_DISCONNECTED   | 2        | no             | laptop offline > 30 s (server)                  |
 * | LAPTOP_DEGRADED       | 2        | yes (medium)   | laptop reports itself DEGRADED > 30 s (#121)     |
 * | CONSENT_WITHDRAWN     | 3        | yes (medium)   | a capability the exam requires withdrawn mid-exam (#128) |
 * | HIDDEN_OVERLAY        | 3        | no             | laptop: another app's window is hidden from capture |
 * | REMOTE_CONTROL        | 3        | no             | laptop: remote session, remote-access tool or a remote-desktop connection |
 * | MULTI_MONITOR         | 2        | no             | laptop: more than one display, or one mirrored to a second screen |
 * | VIRTUAL_CAMERA        | 2        | no             | laptop: a virtual camera device is present      |
 * | VM                    | 2        | no             | laptop: looks like a virtual machine            |
 * | BLOCKED_APP           | 2        | medium, at once | laptop: a chat, meeting, AI or recording app runs, or a browser shows a window |
 * | CAPTURE_DEVICE        | 2        | no             | laptop: a capture card or HDMI grabber is connected |
 * | UNSIGNED_APP          | 1.5      | medium, at once | laptop: an app without a valid code signature runs |
 * | SCRIPT_ENGINE         | 1.5      | medium, at once | laptop: a command prompt, PowerShell or script host runs (not the shell that started the app) |
 * | AUDIO_DEVICE          | 1.5      | no             | laptop: a Bluetooth, virtual or loopback audio device is in use |
 * | USB_STORAGE           | 1        | no             | laptop: a USB or removable drive is connected   |
 * | EXAM_WINDOW_LEFT      | 2        | no             | exam page hidden, out of full screen or unfocused > 5 s, often or long in total in short bursts (#128), or > 10 leaves or > 60 s away over the exam (#133) |
 * | CLIPBOARD_ATTEMPT     | 1        | no             | blocked copy/paste attempts, grouped per 2 min  |
 * | LOCKDOWN_ATTEMPT      | 1        | no             | locked laptop: shortcuts blocked, exam window pulled back, Ctrl+Alt+Del; per 2 min |
 * | LOCKDOWN_UNAVAILABLE  | 1        | no             | the laptop lock could not engage or stopped (leave detection only) |
 * | APPS_LEFT_OPEN        | 1        | no             | before a locked exam the candidate said they could not close these apps |
 * | HINTS_INCONSISTENT    | 1.5      | no             | laptop hints contradict themselves              |
 * | HINTS_UNAVAILABLE     | 1        | no             | laptop hints missing, stopped or all unknown    |
 * | STREAM_STALLED        | 2        | no             | a watched camera, screen share or microphone muted, silent, frozen or missing |
 * | NETWORK_LOCK_TAMPERED | 3.5      | yes (high)     | laptop: the network lock was removed mid-exam (service stopped, filters gone, heartbeat lost) |
 * | NETWORK_LOCK_OFF      | 2        | yes (medium)   | laptop: the lock should be on and is not (failed, released mid-exam, required but unavailable or never reported) |
 * | NETWORK_LOCK_UNAVAILABLE | 0.5   | no             | laptop: no lock on this laptop and the exam does not require it |
 * | NOT_ON_HOTSPOT        | 2.5      | yes (medium)   | laptop not on the phone's hotspot > 30 s (hotspot exams only) |
 * | HOTSPOT_EXTRA_DEVICES | 2        | no             | other devices on the phone's hotspot > 60 s      |
 * | NETWORK_DATA_SPIKE    | 1.5      | no             | laptop traffic far above the exam's own for > 60 s |
 * | PHONE_TO_EAR          | 3        | no             | phone sensors: proximity covered with the phone raised (held to the ear) |
 * | PHONE_COVERED         | 2.5      | no             | phone sensors: dark and covered, and the server sees its camera dark |
 * | PHONE_MOVED           | 2        | no             | phone sensors: turned from its exam-start position, or carried about |
 * | MAGNETIC_ANOMALY      | 1.5      | no             | phone sensors: magnetic field changed (another device or a magnet close by) |
 * | PHONE_SENSORS_UNAVAILABLE | 1    | no             | phone sensor telemetry missing, stopped or without sensors |
 *
 * Laptop and exam-page findings are reported by the candidate's own device, so they are review
 * signals: confidence is below 1, none queues at once on its own, and a missing or contradictory
 * hint stream is itself a finding (signals.ts). SPEECH_DETECTED open for 2 minutes or more queues
 * on its own (`queueAfterMs`), whatever its score. An unsigned app, a blocked app or a script engine
 * running in the exam queues a medium item at once (the old app logged each as a violation): a
 * reason for staff to look, never an automatic result.
 *
 * Tier 1 findings come from generic COCO / face models that make mistakes on real desks, so only
 * the two with a strong, specific signal (a second person, a different face) queue at once; the
 * rest raise the score and matter mostly in combination.
 *
 * duration(d) = clamp(0.5 + d / 1 min, 0.5, 3): an instant counts half, one minute 1.5, 2.5 minutes or more 3.
 * decay(age)  = 0.5 ^ (age / 10 min) after an episode ends; open episodes do not decay.
 *
 * | Combination (overlapping in time)          | boost |
 * | ------------------------------------------ | ----- |
 * | SPEECH_DETECTED + MULTIPLE_FACES           | 4     |
 * | FACE_ABSENT + PHONE_VIEW_CHANGED           | 3     |
 * | SCREEN_CODE_MISSING + PHONE_VIEW_CHANGED   | 2     |
 * | LOOKING_AWAY_PATTERN + PHONE_ON_DESK       | 3     |
 * | LOOKING_AWAY_PATTERN + BOOK_OR_PAPER       | 3     |
 * | SECOND_PERSON + SPEECH_DETECTED            | 3     |
 * | SPEECH_DETECTED + LOOKING_AWAY_PATTERN     | 3, queues |
 * | SPEECH_NOT_CANDIDATE + SECOND_PERSON       | 3, queues |
 * | GLANCE_TARGET_PATTERN + PHONE_ON_DESK      | 3     |
 * | GLANCE_TARGET_PATTERN + BOOK_OR_PAPER      | 3     |
 * | LOOKING_AWAY_PATTERN + EXTRA_SCREEN        | 3     |
 * | SPEECH_DETECTED + FACE_ABSENT              | 2, queues |
 * | EXAM_WINDOW_LEFT + MULTI_MONITOR           | 2     |
 * | EXAM_WINDOW_LEFT + REMOTE_CONTROL          | 2     |
 * | EXAM_WINDOW_LEFT + BLOCKED_APP             | 2     |
 * | PHONE_MOVED + PHONE_VIEW_CHANGED           | 2     |
 * | PHONE_TO_EAR + SPEECH_DETECTED             | 3     |
 * | PHONE_COVERED + STREAM_STALLED             | 1     |
 *
 * Queue thresholds: score ≥ 4 opens a medium item, ≥ 8 a high one. A combination marked
 * "queues" opens at least a medium item whenever the two overlap (#118: talking while looking
 * away or off camera is worth a look even when each signal on its own is weak).
 */
export const RISK = {
  severity: {
    SCREEN_CODE_MISMATCH: { weight: 5, immediate: true },
    MULTIPLE_FACES: { weight: 4, immediate: true },
    SCREEN_CODE_MISSING: { weight: 2.5, immediate: false },
    FACE_ABSENT: { weight: 2, immediate: false },
    PHONE_VIEW_CHANGED: { weight: 2, immediate: false },
    SPEECH_DETECTED: { weight: 1.5, immediate: false },
    IDENTITY_MISMATCH: { weight: 4.5, immediate: true },
    SECOND_PERSON: { weight: 4, immediate: true },
    PHONE_ON_DESK: { weight: 3, immediate: false },
    BOOK_OR_PAPER: { weight: 2, immediate: false },
    LOOKING_AWAY_PATTERN: { weight: 1.5, immediate: false },
    SPEECH_NOT_CANDIDATE: { weight: 2.5, immediate: false },
    GLANCE_TARGET_PATTERN: { weight: 1.5, immediate: false },
    EXTRA_SCREEN: { weight: 2.5, immediate: false },
    PHONE_UNPAIRED: { weight: 4, immediate: true },
    PHONE_LOST: { weight: 3.5, immediate: true },
    STREAM_LOST: { weight: 2.5, immediate: false },
    LAPTOP_DISCONNECTED: { weight: 2, immediate: false },
    LAPTOP_DEGRADED: { weight: 2, immediate: false },
    CONSENT_WITHDRAWN: { weight: 3, immediate: false },
    HIDDEN_OVERLAY: { weight: 3, immediate: false },
    REMOTE_CONTROL: { weight: 3, immediate: false },
    MULTI_MONITOR: { weight: 2, immediate: false },
    VIRTUAL_CAMERA: { weight: 2, immediate: false },
    VM: { weight: 2, immediate: false },
    BLOCKED_APP: { weight: 2, immediate: false },
    CAPTURE_DEVICE: { weight: 2, immediate: false },
    UNSIGNED_APP: { weight: 1.5, immediate: false },
    SCRIPT_ENGINE: { weight: 1.5, immediate: false },
    AUDIO_DEVICE: { weight: 1.5, immediate: false },
    USB_STORAGE: { weight: 1, immediate: false },
    EXAM_WINDOW_LEFT: { weight: 2, immediate: false },
    CLIPBOARD_ATTEMPT: { weight: 1, immediate: false },
    LOCKDOWN_ATTEMPT: { weight: 1, immediate: false },
    LOCKDOWN_UNAVAILABLE: { weight: 1, immediate: false },
    APPS_LEFT_OPEN: { weight: 1, immediate: false },
    HINTS_INCONSISTENT: { weight: 1.5, immediate: false },
    HINTS_UNAVAILABLE: { weight: 1, immediate: false },
    STREAM_STALLED: { weight: 2, immediate: false },
    NETWORK_LOCK_TAMPERED: { weight: 3.5, immediate: true },
    NETWORK_LOCK_OFF: { weight: 2, immediate: false },
    NETWORK_LOCK_UNAVAILABLE: { weight: 0.5, immediate: false },
    NOT_ON_HOTSPOT: { weight: 2.5, immediate: false },
    HOTSPOT_EXTRA_DEVICES: { weight: 2, immediate: false },
    NETWORK_DATA_SPIKE: { weight: 1.5, immediate: false },
    // The phone's own sensor features: review signals, never an item on their own.
    PHONE_TO_EAR: { weight: 3, immediate: false },
    PHONE_COVERED: { weight: 2.5, immediate: false },
    PHONE_MOVED: { weight: 2, immediate: false },
    MAGNETIC_ANOMALY: { weight: 1.5, immediate: false },
    PHONE_SENSORS_UNAVAILABLE: { weight: 1, immediate: false },
  } satisfies Record<FindingType, { weight: number; immediate: boolean }>,
  /** An episode of this type open (or lasting) at least this long queues a medium item on its own. */
  queueAfterMs: { SPEECH_DETECTED: 2 * 60_000, LAPTOP_DEGRADED: 0, CONSENT_WITHDRAWN: 0, NETWORK_LOCK_OFF: 0, NOT_ON_HOTSPOT: 0,
    // The running-app audit (master's process audit): an unsigned or blocked app running in the exam is always worth a look.
    UNSIGNED_APP: 0, BLOCKED_APP: 0, SCRIPT_ENGINE: 0 } as Partial<Record<FindingType, number>>,
  duration: { floor: 0.5, perMinute: 1, cap: 3 },
  halfLifeMs: 10 * 60_000,
  /** Episodes that touch within this gap count as overlapping (instant findings have no length). */
  overlapSlackMs: 5_000,
  combos: [
    { a: "SPEECH_DETECTED", b: "MULTIPLE_FACES", boost: 4 },
    { a: "FACE_ABSENT", b: "PHONE_VIEW_CHANGED", boost: 3 },
    { a: "SCREEN_CODE_MISSING", b: "PHONE_VIEW_CHANGED", boost: 2 },
    { a: "LOOKING_AWAY_PATTERN", b: "PHONE_ON_DESK", boost: 3 },
    { a: "LOOKING_AWAY_PATTERN", b: "BOOK_OR_PAPER", boost: 3 },
    { a: "SECOND_PERSON", b: "SPEECH_DETECTED", boost: 3 },
    { a: "SPEECH_DETECTED", b: "LOOKING_AWAY_PATTERN", boost: 3, queues: true },
    // Someone the camera does not show is talking while another person is seen in the room.
    { a: "SPEECH_NOT_CANDIDATE", b: "SECOND_PERSON", boost: 3, queues: true },
    { a: "GLANCE_TARGET_PATTERN", b: "PHONE_ON_DESK", boost: 3 },
    { a: "GLANCE_TARGET_PATTERN", b: "BOOK_OR_PAPER", boost: 3 },
    { a: "LOOKING_AWAY_PATTERN", b: "EXTRA_SCREEN", boost: 3 },
    { a: "SPEECH_DETECTED", b: "FACE_ABSENT", boost: 2, queues: true },
    { a: "EXAM_WINDOW_LEFT", b: "MULTI_MONITOR", boost: 2 },
    { a: "EXAM_WINDOW_LEFT", b: "REMOTE_CONTROL", boost: 2 },
    { a: "EXAM_WINDOW_LEFT", b: "BLOCKED_APP", boost: 2 },
    // The phone's sensors agree with what a camera or microphone saw.
    { a: "PHONE_MOVED", b: "PHONE_VIEW_CHANGED", boost: 2 },
    { a: "PHONE_TO_EAR", b: "SPEECH_DETECTED", boost: 3 },
    { a: "PHONE_COVERED", b: "STREAM_STALLED", boost: 1 },
  ] as { a: FindingType; b: FindingType; boost: number; queues?: boolean }[],
  thresholds: { medium: 4, high: 8 },
} as const;

/** Plain wording for invigilators. */
export const FINDING_LABELS: Record<FindingType, string> = {
  FACE_ABSENT: "Face not visible",
  MULTIPLE_FACES: "More than one face visible",
  SCREEN_CODE_MISSING: "Phone camera cannot see the screen code",
  SCREEN_CODE_MISMATCH: "Phone camera shows a wrong or old screen code",
  PHONE_VIEW_CHANGED: "Phone camera view changed",
  SPEECH_DETECTED: "Speech detected",
  IDENTITY_MISMATCH: "Face does not match the candidate's check-in photo",
  SECOND_PERSON: "Another person in view",
  PHONE_ON_DESK: "A phone in view",
  BOOK_OR_PAPER: "A book in view",
  LOOKING_AWAY_PATTERN: "Repeatedly looking away the same way",
  SPEECH_NOT_CANDIDATE: "Voice heard while the candidate's lips were still",
  GLANCE_TARGET_PATTERN: "Keeps glancing at the same spot off the screen",
  EXTRA_SCREEN: "Another laptop, monitor or TV in view",
  PHONE_UNPAIRED: "Phone unpaired during the exam",
  PHONE_LOST: "Phone stopped responding",
  STREAM_LOST: "Live webcam, screen or phone desk view stream stopped",
  LAPTOP_DISCONNECTED: "Laptop disconnected",
  LAPTOP_DEGRADED: "Laptop reported a problem with its exam app",
  CONSENT_WITHDRAWN: "Candidate withdrew consent the exam requires",
  HIDDEN_OVERLAY: "Laptop reports a window hidden from screen capture",
  REMOTE_CONTROL: "Laptop reports remote access",
  MULTI_MONITOR: "Laptop reports more than one display",
  VIRTUAL_CAMERA: "Laptop reports a virtual camera",
  VM: "Laptop reports a virtual machine",
  UNSIGNED_APP: "Laptop reports an app without a valid signature",
  BLOCKED_APP: "Laptop reports a browser, chat, AI or recording app running",
  SCRIPT_ENGINE: "Laptop reports a command prompt or script running",
  AUDIO_DEVICE: "Laptop reports a Bluetooth or virtual audio device",
  CAPTURE_DEVICE: "Laptop reports a video capture device",
  USB_STORAGE: "Laptop reports a USB or removable drive",
  EXAM_WINDOW_LEFT: "Exam page not in view",
  CLIPBOARD_ATTEMPT: "Copy or paste attempt (blocked)",
  LOCKDOWN_ATTEMPT: "Tried to leave the locked exam window (blocked)",
  LOCKDOWN_UNAVAILABLE: "Laptop lock could not be turned on",
  APPS_LEFT_OPEN: "Candidate left other apps open before the exam",
  HINTS_INCONSISTENT: "Laptop checks reported conflicting values",
  HINTS_UNAVAILABLE: "Laptop checks not reporting",
  STREAM_STALLED: "A camera, microphone or screen share stopped working",
  NETWORK_LOCK_TAMPERED: "Laptop's internet block was removed during the exam",
  NETWORK_LOCK_OFF: "Laptop's internet block is not on",
  NETWORK_LOCK_UNAVAILABLE: "Laptop cannot block other internet access",
  NOT_ON_HOTSPOT: "Laptop not on the phone's hotspot",
  HOTSPOT_EXTRA_DEVICES: "Other devices on the phone's hotspot",
  NETWORK_DATA_SPIKE: "Unusually high network traffic on the laptop",
  PHONE_MOVED: "Phone moved from its place",
  PHONE_TO_EAR: "Phone held to the ear",
  PHONE_COVERED: "Phone covered or put away",
  MAGNETIC_ANOMALY: "Phone senses a magnet or device nearby",
  PHONE_SENSORS_UNAVAILABLE: "Phone sensors not reporting",
};

export const CLAIM_TTL_MS = 3 * 60_000;
export const RISK_REFRESH_MS = 30_000;
/** An alert dismissed while one of its episodes stays open re-queues after this long (or at once if its severity rises, #124). */
export const DISMISSED_REQUEUE_MS = 10 * 60_000;
export const SPOT_CHECK_REPEAT_MS = 30 * 60_000;
const EPISODES_KEPT = 100;
const SEEN_KEPT = 500;
const RESOLVED_KEPT = 5_000;
const MAX_PAST_MS = 12 * 3600_000;
const MAX_FUTURE_MS = 60_000;
/**
 * A closed exam still takes findings this long after it closed (#144 F1): the worker's outbox may
 * deliver late after a control-plane outage. Each must be dated in a span the session was in the exam.
 */
export const FINDING_LATE_MS = 15 * 60_000;

export type Evidence = { track_sid: string; stream: string; from: number; to: number };
/** Plain facts shown to staff with a finding (counts, names, reasons). Never biometric data. */
export type FindingDetails = Record<string, string | number | boolean | string[]>;
/** Who observed a finding: the AI worker, the candidate's laptop, exam page or phone (its sensors), or the server itself. */
export type FindingSource = "worker" | "laptop" | "exam_page" | "phone" | "server";
export type Episode = {
  id: string; type: FindingType; confidence: number; startedAt: number; endedAt?: number;
  evidence: Evidence[]; detector: string; detectorVersion: string; receivedAt: number;
  details?: FindingDetails; source?: FindingSource;
  /** Flag stills (evidence asset ids) the worker sent for this episode (stills.ts, #107). */
  stills?: string[];
};
export type SessionAi = { episodes: Episode[]; seen: string[] };
export type SessionRisk = { score: number; level?: TriageLevel; at: number };
export type TriageAction = "dismiss" | "warned" | "redo_placement" | "placement_accepted" | "paused" | "escalated";
export type TriageItem = {
  /** `system`: an exam-wide item with no candidate (sessionId ""), such as the AI worker going silent. */
  id: string; orgId: string; examId: string; sessionId: string; kind: "alert" | "spot_check" | "system"; severity: TriageLevel;
  reason: string; types: (FindingType | ReviewType)[]; episodeIds: string[]; evidence: Evidence[]; riskAtCreation: number;
  status: "open" | "resolved"; escalated?: boolean; createdAt: number; updatedAt: number;
  claimedBy?: string; claimUntil?: number; resolvedBy?: string; resolvedAt?: number; action?: TriageAction; note?: string;
  /** For `system` items: what the alarm is about, when it began and when it cleared. */
  /**
   * `worker_silent`: the AI worker stopped polling (#118); `worker_behind`: a worker shard reports it cannot
   * keep up (#154 item 4); `media_outage`: most of the room's streams dropped together (#144 L1).
   */
  /**
   * `ended` (media_outage, #152 F2): why it ended. `recovered`: live video came back; `capped`: the
   * holds ran out (or the server evidence stopped) while streams were still lost, which are now
   * flagged one by one; the media server may still be down.
   */
  alarm?: { kind: "worker_silent" | "worker_behind" | "media_outage"; since: number; recoveredAt?: number; ended?: "recovered" | "capped" };
  /**
   * For CLOCK_HOLD_REVIEW items: the facts behind the decision (#118), so the console words it at view time.
   * `offlineMs`: unconfirmed offline time when raised (under any hold, #121); `interruptedMs`: unconfirmed
   * time the laptop reported itself interrupted (#121); `pausedSince` / `capMs`: a staff hold past the
   * time-back limit, and `holdReason` which hold it is (`supervision_lost` is worded apart, #121).
   */
  review?: { offlineMs?: number; interruptedMs?: number; pausedSince?: number; capMs?: number; holdReason?: string };
  /** Flag stills linked while the item was open (stills.ts). Clips are listed from store.clips (clips.ts). */
  stills?: string[];
};

const LEVEL_RANK: Record<TriageLevel, number> = { high: 3, medium: 2, low: 1 };

// ---------------------------------------------------------------- risk math

const durationWeight = (ms: number) =>
  Math.min(RISK.duration.cap, Math.max(RISK.duration.floor, RISK.duration.floor + (Math.max(0, ms) / 60_000) * RISK.duration.perMinute));
const decay = (ageMs: number) => Math.pow(0.5, Math.max(0, ageMs) / RISK.halfLifeMs);

export type RiskPart = { kind: "episode" | "combo"; types: FindingType[]; value: number; episodeIds: string[] };

/**
 * A server episode closed as part of a wider outage (#144): a gateway-wide outage the server confirmed
 * (LAPTOP_DISCONNECTED, `outage: gateway`) or a media-server outage (STREAM_LOST, `outage: media`). It
 * stays on the timeline but carries no risk. Only the server's own episodes: worker details cannot set it.
 */
export const outageEpisode = (e: Pick<Episode, "source" | "details">) => e.source === "server" && typeof e.details?.outage === "string";

/** Risk of a set of episodes at `now`, with each contribution (for the queue's reason text). */
export function riskScore(episodes: readonly Episode[], now: number): { score: number; parts: RiskPart[] } {
  const parts: RiskPart[] = [];
  const live = episodes.filter((e) => !outageEpisode(e) && decay(now - (e.endedAt ?? now)) > 0.01);
  for (const e of live) {
    const end = e.endedAt ?? now;
    const value = RISK.severity[e.type].weight * e.confidence * durationWeight(end - e.startedAt) * decay(now - end);
    parts.push({ kind: "episode", types: [e.type], value, episodeIds: [e.id] });
  }
  for (const combo of RISK.combos) {
    const as = live.filter((e) => e.type === combo.a);
    const bs = live.filter((e) => e.type === combo.b);
    for (const a of as) for (const b of bs) {
      const aEnd = a.endedAt ?? now, bEnd = b.endedAt ?? now;
      const overlapEnd = Math.min(aEnd, bEnd);
      const overlap = overlapEnd - Math.max(a.startedAt, b.startedAt);
      if (overlap < -RISK.overlapSlackMs) continue;
      const value = combo.boost * Math.min(a.confidence, b.confidence) * durationWeight(overlap) * decay(now - overlapEnd);
      parts.push({ kind: "combo", types: [combo.a, combo.b], value, episodeIds: [a.id, b.id] });
    }
  }
  const score = parts.reduce((sum, part) => sum + part.value, 0);
  return { score, parts };
}

export function riskLevel(score: number): TriageLevel | undefined {
  return score >= RISK.thresholds.high ? "high" : score >= RISK.thresholds.medium ? "medium" : undefined;
}

/** One finding type in a session's AI summary. */
export type AiSummaryRow = { type: FindingType; label: string; episodes: number; open: number; total_ms: number; max_confidence: number;
  first_at: number; last_at: number; weight: number };
/**
 * A session's automatic-check summary (master analysis/session_analyzer.py, its FINAL_REPORT), for the
 * candidate drawer and the evidence pack: per finding type, how many episodes, how long in total (an
 * open one up to `now`, an instant none), the highest confidence and when; the current risk score.
 * Ordered by weight × episodes, then by type. Derived from the episodes the server already keeps; it
 * says what was flagged, never a verdict.
 */
export function aiSummary(episodes: readonly Episode[], now: number): { generated_at: number; risk: { score: number; level: TriageLevel | null };
  episodes: number; findings: AiSummaryRow[] } {
  const rows = new Map<FindingType, AiSummaryRow>();
  for (const e of episodes) {
    const row = rows.get(e.type) ?? { type: e.type, label: FINDING_LABELS[e.type] ?? e.type, episodes: 0, open: 0, total_ms: 0, max_confidence: 0,
      first_at: e.startedAt, last_at: e.endedAt ?? e.startedAt, weight: RISK.severity[e.type]?.weight ?? 0 };
    row.episodes += 1;
    if (e.endedAt === undefined) row.open += 1;
    row.total_ms += Math.max(0, (e.endedAt ?? now) - e.startedAt);
    row.max_confidence = Math.max(row.max_confidence, Math.round(e.confidence * 1000) / 1000);
    row.first_at = Math.min(row.first_at, e.startedAt);
    row.last_at = Math.max(row.last_at, e.endedAt ?? now);
    rows.set(e.type, row);
  }
  const score = riskScore(episodes, now).score;
  const findings = [...rows.values()].sort((a, b) => b.weight * b.episodes - a.weight * a.episodes || (a.type < b.type ? -1 : 1));
  return { generated_at: now, risk: { score: Math.round(score * 100) / 100, level: riskLevel(score) ?? null }, episodes: episodes.length, findings };
}

/**
 * The least level some evidence demands whatever the score (#118): an overlapping "queues"
 * combination, or an episode of a `queueAfterMs` type that has lasted long enough.
 */
export function floorLevel(parts: readonly RiskPart[], episodes: Map<string, Episode>, now: number): TriageLevel | undefined {
  for (const part of parts) {
    if (part.kind === "combo") {
      if (RISK.combos.some((c) => c.queues && c.a === part.types[0] && c.b === part.types[1])) return "medium";
      continue;
    }
    const e = episodes.get(part.episodeIds[0]);
    const after = e && RISK.queueAfterMs[e.type];
    if (e && after !== undefined && (e.endedAt ?? now) - e.startedAt >= after) return "medium";
  }
  return undefined;
}

const maxLevel = (a: TriageLevel | undefined, b: TriageLevel | undefined) => !a ? b : !b ? a : LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;

const round1 = (value: number) => Math.round(value * 10) / 10;

function describe(parts: RiskPart[], episodes: Map<string, Episode>, now: number) {
  const ordered = [...parts].sort((a, b) => b.value - a.value);
  const lines: string[] = [];
  for (const part of ordered) {
    const text = part.kind === "combo"
      ? `${FINDING_LABELS[part.types[0]]} while ${FINDING_LABELS[part.types[1]].toLowerCase()}`
      // Labels only: durations go stale in stored text, so the console renders them from each finding's times.
      : FINDING_LABELS[episodes.get(part.episodeIds[0])!.type];
    if (!lines.includes(text)) lines.push(text);
    if (lines.length === 3) break;
  }
  return lines.join(" · ");
}

// ---------------------------------------------------------------- persistence helpers

function persist(work: () => Promise<void>) {
  if (process.env.DATABASE_URL) enqueuePersist(work);
}
export const persistItem = (item: TriageItem) => persist(() => upsertTriageItem(item));

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;
const ended = (s: SessionRow) => s.desired === "ENDED" || s.observed === "ENDED";
/** Ended or removed (blocked): no more findings, risk refreshes or spot checks. */
const finished = (s: SessionRow) => ended(s) || s.desired === "BLOCKED" || s.observed === "BLOCKED";
export const isReviewItem = (item: TriageItem) => item.types.some((type) => (REVIEW_TYPES as readonly string[]).includes(type));

/** Recompute a session's risk, publish it to the live wall and open or update its queue item. */
export function evaluateSession(store: Store, session: SessionRow, now = Date.now(), trigger?: Episode) {
  const episodes = session.ai?.episodes ?? [];
  const { score, parts } = riskScore(episodes, now);
  const byId = new Map(episodes.map((e) => [e.id, e]));
  const level = maxLevel(riskLevel(score), floorLevel(parts, byId, now));
  const previous = session.risk;
  session.risk = { score: round1(score), ...(level ? { level } : {}), at: now };
  if (!previous || Math.abs(previous.score - session.risk.score) >= 0.1 || previous.level !== level) {
    store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { risk: session.risk.score } });
  }
  if (ended(session)) return undefined;

  const open = [...store.triageItems.values()].find((i) => i.sessionId === session.id && i.kind === "alert" && i.status === "open" && !isReviewItem(i));
  // A new high-severity finding (start or instant report) queues at once, whatever the score.
  const urgent = trigger && urgentEpisode(trigger) ? trigger : undefined;

  if (open) {
    // Fold new evidence into the item already waiting for an invigilator.
    const wanted: TriageLevel = urgent ? "high" : level ?? open.severity;
    let changed = false;
    if (LEVEL_RANK[wanted] > LEVEL_RANK[open.severity]) { open.severity = wanted; changed = true; }
    const contributing = new Set(parts.flatMap((p) => p.episodeIds));
    for (const id of contributing) if (!open.episodeIds.includes(id)) { open.episodeIds.push(id); changed = true; }
    if (trigger && !open.episodeIds.includes(trigger.id)) { open.episodeIds.push(trigger.id); changed = true; }
    const types = [...new Set(open.episodeIds.map((id) => byId.get(id)?.type).filter((t): t is FindingType => !!t))];
    if (types.join() !== open.types.join()) { open.types = types; changed = true; }
    const reason = describe(parts.filter((p) => p.episodeIds.some((id) => open.episodeIds.includes(id))), byId, now) || open.reason;
    if (reason !== open.reason) { open.reason = reason; changed = true; }
    if (changed) {
      open.evidence = collectEvidence(open.episodeIds, byId);
      open.updatedAt = now;
      persistItem(open);
    }
    return open;
  }

  // Only evidence newer than the last resolved alert can open a new item: a dismissed
  // flag does not come back on its own, unless its episode stays open (lingeringAfterDismissal).
  const lastItem = lastResolvedAlert(store, session.id);
  const lastResolved = lastItem?.resolvedAt ?? 0;
  const fresh = [...episodes.filter((e) => e.receivedAt > lastResolved && (e.endedAt ?? now) > lastResolved),
    ...lingeringAfterDismissal(episodes, lastItem, now)];
  const freshRisk = riskScore(fresh, now);
  const freshLevel = urgent && urgent.receivedAt > lastResolved ? "high" : maxLevel(riskLevel(freshRisk.score), floorLevel(freshRisk.parts, byId, now));
  if (!freshLevel) return undefined;
  const episodeIds = [...new Set([...(urgent ? [urgent.id] : []), ...freshRisk.parts.filter((p) => p.value > 0.05).flatMap((p) => p.episodeIds)])];
  const item: TriageItem = {
    id: randomUUID(), orgId: session.orgId, examId: session.examId, sessionId: session.id, kind: "alert", severity: freshLevel,
    reason: describe(freshRisk.parts, byId, now) || (urgent ? FINDING_LABELS[urgent.type] : "Flagged for review"),
    types: [...new Set(episodeIds.map((id) => byId.get(id)!.type))], episodeIds, evidence: collectEvidence(episodeIds, byId),
    riskAtCreation: round1(score), status: "open", createdAt: now, updatedAt: now,
  };
  store.triageItems.set(item.id, item);
  persistItem(item);
  return item;
}

/**
 * A new report that queues a high item at once, whatever the score: an `immediate` type, or the
 * phone's desk view lost mid-exam (STREAM_LOST of `phone:camera`, #124), which blinds the phone
 * evidence the way losing the phone does (PHONE_LOST).
 */
function urgentEpisode(e: Episode) {
  if (outageEpisode(e)) return false;
  // A desk view back within its grace period is only an instant in the timeline (#128), never urgent.
  return RISK.severity[e.type].immediate || (e.type === "STREAM_LOST" && e.details?.stream === "phone:camera" && e.details?.reason !== "brief")
    // Another program hidden from screen capture and running under the exam app's name (#124):
    // there is no innocent reason for that, so it reaches a person at once.
    || (e.type === "HIDDEN_OVERLAY" && e.details?.impersonation === true);
}

/** The session's most recently resolved finding alert (not a review item). */
function lastResolvedAlert(store: Store, sessionId: string) {
  let last: TriageItem | undefined;
  for (const i of store.triageItems.values()) {
    if (i.sessionId !== sessionId || i.kind !== "alert" || i.status !== "resolved" || isReviewItem(i)) continue;
    if (!last || (i.resolvedAt ?? 0) > (last.resolvedAt ?? 0)) last = i;
  }
  return last;
}

/**
 * Episodes received before the last alert was resolved (dismissed, warned, ...) that are still
 * open (#124). They count again once DISMISSED_REQUEUE_MS has passed since that resolution, or at
 * once when they would now queue at a higher severity than the resolved item had. Each new
 * resolution restarts the cooldown, so one long episode re-queues at most once per cooldown (and
 * once per severity step), never on every refresh.
 */
function lingeringAfterDismissal(episodes: readonly Episode[], last: TriageItem | undefined, now: number) {
  if (!last?.resolvedAt) return [];
  const resolvedAt = last.resolvedAt;
  const lingering = episodes.filter((e) => e.endedAt === undefined && e.receivedAt <= resolvedAt);
  if (!lingering.length) return [];
  if (now - resolvedAt >= DISMISSED_REQUEUE_MS) return lingering;
  const { score, parts } = riskScore(episodes.filter((e) => e.endedAt === undefined || e.endedAt > resolvedAt), now);
  const level = maxLevel(riskLevel(score), floorLevel(parts, new Map(episodes.map((e) => [e.id, e])), now));
  return level && LEVEL_RANK[level] > LEVEL_RANK[last.severity] ? lingering : [];
}

/**
 * Put a control-plane review item in the queue (#118), or refresh the open one of the same type
 * for the session (its reason, and a higher severity). Returns the item.
 */
export function raiseReviewItem(store: Store, session: SessionRow, type: ReviewType, reason: string, severity: TriageLevel, now = Date.now(),
  review?: TriageItem["review"]) {
  const open = [...store.triageItems.values()].find((i) => i.sessionId === session.id && i.status === "open" && i.types.includes(type));
  if (open) {
    open.reason = reason;
    if (review) open.review = { ...open.review, ...review };
    if (LEVEL_RANK[severity] > LEVEL_RANK[open.severity]) open.severity = severity;
    open.updatedAt = now;
    persistItem(open);
    return open;
  }
  const item: TriageItem = {
    id: randomUUID(), orgId: session.orgId, examId: session.examId, sessionId: session.id, kind: "alert", severity,
    reason, types: [type], episodeIds: [], evidence: [], riskAtCreation: session.risk?.score ?? 0,
    status: "open", createdAt: now, updatedAt: now, ...(review ? { review } : {}),
  };
  store.triageItems.set(item.id, item);
  persistItem(item);
  return item;
}

function collectEvidence(ids: string[], byId: Map<string, Episode>) {
  return ids.flatMap((id) => byId.get(id)?.evidence ?? []).slice(-20);
}

// ---------------------------------------------------------------- worker findings

const ID = z.string().regex(/^[A-Za-z0-9:_.-]{8,100}$/);
const MS = z.number().int().positive();
const evidenceSchema = z.strictObject({
  track_sid: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  // phone:camera is the phone's desk view (front camera since 2026-12-11), phone:front its room view (back camera, #115).
  stream: z.enum(["laptop:camera", "laptop:screen_share", "laptop:microphone", "phone:camera", "phone:front"]),
  from: MS,
  to: MS,
});
export const findingSchema = z.strictObject({
  finding_id: ID,
  episode_id: ID,
  session_id: z.string().uuid(),
  type: z.enum(WORKER_FINDING_TYPES),
  phase: z.enum(["start", "end", "instant"]),
  confidence: z.number().min(0).max(1),
  started_at: MS,
  ended_at: MS.optional(),
  evidence: z.array(evidenceSchema).max(10).default([]),
  detector: z.strictObject({ name: z.string().regex(/^[a-z0-9_.-]{1,40}$/), version: z.string().regex(/^[A-Za-z0-9_.+-]{1,40}$/) }),
  /**
   * A few plain facts for the timeline (direction, counts, similarity). Never biometric data. String
   * values may hold ':' (#134): stream names such as `laptop:screen_share` are facts the worker sends.
   */
  details: z.record(z.string().regex(/^[a-z_]{1,32}$/), z.union([z.string().regex(/^[a-z0-9_.: -]{1,32}$/), z.number().finite()]))
    .refine((value) => Object.keys(value).length <= 8, "at most 8 details").optional(),
}).superRefine((value, ctx) => {
  if (value.phase === "end" && value.ended_at === undefined) ctx.addIssue({ code: "custom", path: ["ended_at"], message: "an end report needs ended_at" });
  if (value.phase === "start" && value.ended_at !== undefined) ctx.addIssue({ code: "custom", path: ["ended_at"], message: "a start report has no ended_at" });
  if (value.ended_at !== undefined && value.ended_at < value.started_at) ctx.addIssue({ code: "custom", path: ["ended_at"], message: "ended_at is before started_at" });
  for (const [index, item] of value.evidence.entries()) {
    if (item.to < item.from) ctx.addIssue({ code: "custom", path: ["evidence", index, "to"], message: "to is before from" });
  }
});
export type FindingInput = z.infer<typeof findingSchema>;
/**
 * A batch is checked item by item (#134): only its envelope can fail the whole request. One malformed
 * finding is answered as `rejected` with code VALIDATION in its own result row, and the rest are stored.
 */
const findingsBatch = z.strictObject({ findings: z.array(z.unknown()).min(1).max(50) });

/** The result row for a finding that does not match `findingSchema`: never retryable (the same body fails again). */
function invalidFinding(raw: unknown, index: number, error: z.ZodError) {
  const id = (raw as { finding_id?: unknown } | null)?.finding_id;
  const issue = error.issues[0];
  const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
  return { index, ...(typeof id === "string" && id.length <= 100 ? { finding_id: id } : {}), status: "rejected" as const, code: "VALIDATION",
    error: `invalid finding: ${where}${issue?.message ?? "malformed"}`.slice(0, 300), retryable: false };
}

/**
 * The candidate is taking the exam, as far as the AI is concerned: staff want them in the exam and
 * the laptop is in it or reports itself DEGRADED (#121, round-2 red team). A laptop can say DEGRADED
 * on its own, so it must not blind the worker: its findings still count and it keeps analysing.
 */
const inExam = (s: SessionRow) => s.desired === "IN_EXAM" && (s.observed === "IN_EXAM" || s.observed === "DEGRADED");

/**
 * Why one finding cannot be stored, or undefined. Never mutates: a refused finding leaves no
 * trace (not even its id in the dedup window), so a corrected retry is not mistaken for a replay.
 * Findings count only for an exam that takes them (open, or just closed: takesFindings) and a
 * session that was in it when the finding was observed (#144 F1: `started_at` in one of its
 * in-exam spans, whatever its state now); an end report is accepted for an episode already stored.
 * A refusal for a session not in the exam is final (`retryable: false`): its spans never grow back.
 */
export function findingProblem(store: Store, examId: string, input: FindingInput, now = Date.now()): ApiError | undefined {
  if (!takesFindings(store.exams.get(examId), now)) return new ApiError("EXAM_CLOSED", "The exam is not open.", 409);
  const session = store.sessions.get(input.session_id);
  if (!session || session.examId !== examId) return new ApiError("NOT_FOUND", "session not found in this exam", 404);
  if (sessionErased(store, session)) return erasedError();
  for (const at of [input.started_at, input.ended_at ?? input.started_at, ...input.evidence.flatMap((e) => [e.from, e.to])]) {
    if (at < now - MAX_PAST_MS || at > now + MAX_FUTURE_MS) return new ApiError("VALIDATION", "finding timestamps are outside the accepted window", 400);
  }
  if (session.ai?.seen.includes(input.finding_id)) return undefined;
  const episode = session.ai?.episodes.find((e) => e.id === input.episode_id);
  if (episode && episode.type !== input.type) return new ApiError("CONFLICT", "episode_id belongs to another finding type", 409);
  if (input.phase === "end" && episode) return undefined;
  if (!observedInExam(session, input.started_at)) {
    return new ApiError("SESSION_NOT_IN_EXAM", "Findings count only while the session is in the exam.", 409);
  }
  return undefined;
}

// The erased-session check is shared with the store's human findings, appeals and uploads and with
// the media webhooks (#150): a late finding or still would recreate AI data, risk and an ai_finding row.
export { erasedError, sessionErased };

/** Allowance at the edges of an in-exam span for the worker's frame clock (#144 F1). */
const SPAN_SKEW_MS = 2_000;

/**
 * Whether a finding observed at `at` falls in a span when the session was in the exam (#144 F1).
 * Judged on the recorded lifecycle spans (store.ts examSpans), so a finding delivered late (the
 * control plane was unavailable, the outbox caught up) still counts once the candidate is paused or
 * has ended, and one dated before the exam, in a pause or after the end never does, whatever the
 * session's state now. A session with no recorded span (in the exam since before spans were kept)
 * falls back to its state now.
 */
function observedInExam(session: SessionRow, at: number) {
  const spans = session.examSpans;
  if (!spans?.length) return inExam(session);
  // The open span runs on (the timestamp window already bounds how far ahead a finding may be dated).
  return spans.some((span) => at >= span.from - SPAN_SKEW_MS && (span.to === undefined || at <= span.to + SPAN_SKEW_MS));
}

/**
 * The exam takes worker findings: open, or closed less than FINDING_LATE_MS ago (#144 F1). After
 * that the whole request is refused with EXAM_CLOSED, which tells the worker to drop its outbox; a
 * single finding is never refused with EXAM_CLOSED within the allowance (only SESSION_NOT_IN_EXAM).
 */
export function takesFindings(exam: { status: string; closedAt?: number } | undefined, now = Date.now()) {
  if (!exam) return false;
  if (exam.status === "OPEN") return true;
  return exam.status === "CLOSED" && exam.closedAt !== undefined && now - exam.closedAt <= FINDING_LATE_MS;
}

/** Store one worker finding. Replays (same finding_id) change nothing; refused findings change nothing. */
export function ingestFinding(store: Store, examId: string, input: FindingInput, now = Date.now()) {
  const problem = findingProblem(store, examId, input, now);
  if (problem) throw problem;
  const session = store.sessions.get(input.session_id)!;
  const ai = session.ai ??= { episodes: [], seen: [] };
  if (ai.seen.includes(input.finding_id)) return { duplicate: true, session };
  ai.seen.push(input.finding_id);
  if (ai.seen.length > SEEN_KEPT) ai.seen.splice(0, ai.seen.length - SEEN_KEPT);
  const { episode, item } = recordEpisode(store, session, {
    findingKey: input.finding_id, episodeId: input.episode_id, type: input.type, phase: input.phase, confidence: input.confidence,
    startedAt: input.started_at, endedAt: input.ended_at, evidence: input.evidence, detector: input.detector.name,
    detectorVersion: input.detector.version, details: input.details, source: "worker",
  }, now);
  return { duplicate: false, session, episode, item };
}

export type EpisodeReport = {
  findingKey: string; episodeId: string; type: FindingType; phase: "start" | "end" | "instant"; confidence: number;
  startedAt: number; endedAt?: number; evidence?: Evidence[]; detector: string; detectorVersion: string;
  details?: FindingDetails; source: FindingSource;
};

/**
 * Store one accepted report on its episode, put it on the timeline and in ai_finding, and
 * re-evaluate the session's risk and queue item. Shared by AI worker findings and the
 * control plane's own signals (signals.ts); callers have already checked and de-duplicated it.
 */
export function recordEpisode(store: Store, session: SessionRow, report: EpisodeReport, now = Date.now()) {
  const ai = session.ai ??= { episodes: [], seen: [] };
  const evidence = report.evidence ?? [];
  let episode = ai.episodes.find((e) => e.id === report.episodeId);
  const endedAt = report.phase === "instant" ? report.endedAt ?? report.startedAt : report.endedAt;
  if (!episode) {
    episode = { id: report.episodeId, type: report.type, confidence: report.confidence, startedAt: report.startedAt,
      evidence: [], detector: report.detector, detectorVersion: report.detectorVersion, receivedAt: now,
      ...(report.source !== "worker" ? { source: report.source } : {}) };
    ai.episodes.push(episode);
    if (ai.episodes.length > EPISODES_KEPT) {
      const closed = ai.episodes.findIndex((e) => e.endedAt !== undefined);
      ai.episodes.splice(closed >= 0 ? closed : 0, 1);
    }
  } else {
    episode.confidence = Math.max(episode.confidence, report.confidence);
    episode.startedAt = Math.min(episode.startedAt, report.startedAt);
  }
  if (report.details) episode.details = report.details;
  if (endedAt !== undefined) episode.endedAt = Math.min(Math.max(endedAt, episode.startedAt), now + MAX_FUTURE_MS);
  episode.evidence = [...episode.evidence, ...evidence].slice(-10);

  const at = Math.min(report.phase === "end" ? report.endedAt! : report.startedAt, now);
  store.recordServerEvent(session.id, "AI_FLAG", {
    type: report.type, phase: report.phase, confidence: Math.round(report.confidence * 100) / 100, episode_id: report.episodeId,
    started_at: episode.startedAt, ...(episode.endedAt !== undefined ? { ended_at: episode.endedAt, duration_ms: episode.endedAt - episode.startedAt } : {}),
    detector: `${report.detector}@${report.detectorVersion}`,
    ...(report.source !== "worker" ? { source: report.source } : {}),
    ...(report.details ? { details: report.details } : {}),
    ...(episode.evidence[0]?.stream ? { stream: episode.evidence[0].stream } : {}),
  }, at);
  persist(() => insertAiFinding({ id: randomUUID(), orgId: session.orgId, examId: session.examId, sessionId: session.id, findingKey: report.findingKey,
    episodeId: report.episodeId, type: report.type, phase: report.phase, confidence: report.confidence, startedAt: report.startedAt,
    endedAt: report.endedAt, evidence, detector: report.detector, detectorVersion: report.detectorVersion, receivedAt: now,
    ...(report.details ? { details: report.details } : {}) }));
  const item = evaluateSession(store, session, now, report.phase === "end" ? undefined : episode);
  return { episode, item };
}

// ---------------------------------------------------------------- queue

export function claimActive(item: TriageItem, now = Date.now()) {
  return !!item.claimedBy && (item.claimUntil ?? 0) > now;
}

/** Open items: exam-wide (system) alarms first, they affect every candidate (#134); then escalated, severity, oldest. */
/** Open queue order (the console mirrors it in admin/src/attention.ts queueOrder, #135). */
export function orderItems(a: Pick<TriageItem, "kind" | "escalated" | "severity" | "createdAt">, b: Pick<TriageItem, "kind" | "escalated" | "severity" | "createdAt">) {
  return Number(b.kind === "system") - Number(a.kind === "system")
    || Number(!!b.escalated) - Number(!!a.escalated)
    || LEVEL_RANK[b.severity] - LEVEL_RANK[a.severity]
    || a.createdAt - b.createdAt;
}

/** Items per queue page; `offset` pages through longer queues (the console says when a list is cut off, #145). */
export const QUEUE_PAGE_SIZE = 500;

export function listQueue(store: Store, ctx: StaffContext, examId: string, status: "open" | "resolved" = "open", now = Date.now(), offset = 0) {
  const items = [...store.triageItems.values()].filter((i) => i.examId === examId && i.status === status);
  items.sort(status === "open" ? orderItems : (a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
  const start = Math.max(0, Math.floor(offset) || 0);
  const view = items.slice(start, start + QUEUE_PAGE_SIZE).map((item) => {
    const session = item.sessionId ? store.sessions.get(item.sessionId) : undefined;
    const enrollment = session ? store.enrollments.get(session.enrollmentId) : undefined;
    const claimed = claimActive(item, now);
    const byId = new Map((session?.ai?.episodes ?? []).map((e) => [e.id, e]));
    // What each finding was, in plain facts (labels are applied by the console).
    const findings = item.episodeIds.map((id) => byId.get(id)).filter((e): e is Episode => !!e).slice(-20).map((e) => ({
      type: e.type, source: e.source ?? "worker", started_at: e.startedAt, ended_at: e.endedAt ?? null, confidence: Math.round(e.confidence * 100) / 100,
      ...(e.details ? { details: e.details } : {}),
      // The stream the flag points at, so the console can name it (#134).
      ...(e.evidence?.[0]?.stream ? { stream: e.evidence[0].stream } : {}),
    }));
    return {
      id: item.id, session_id: item.sessionId || null, display_name: item.kind === "system" ? "All candidates" : enrollment?.displayName ?? "Candidate", kind: item.kind,
      severity: item.severity, reason: item.reason, types: item.types, findings, evidence: item.evidence, risk: session?.risk?.score ?? 0,
      stills: itemStills(store, item), clips: clipsForItem(store, item.id).map(clipView),
      status: item.status, escalated: !!item.escalated, created_at: item.createdAt, updated_at: item.updatedAt,
      claimed_by: claimed ? item.claimedBy : null, claimed_by_me: claimed && item.claimedBy === ctx.userId,
      claim_until: claimed ? item.claimUntil : null,
      lifecycle: session?.observed, placement_accepted_at: session?.placementAcceptedAt ?? null,
      // Facts the console words at view time (durations are never baked into the reason text).
      ...(item.alarm ? { alarm: { kind: item.alarm.kind, since: item.alarm.since, recovered_at: item.alarm.recoveredAt ?? null,
        // How a media alarm ended (#152 F2): null while it is on.
        ...(item.alarm.kind === "media_outage" ? { ended: item.alarm.recoveredAt === undefined ? null : item.alarm.ended ?? "recovered" } : {}) } } : {}),
      ...(item.review ? { review: { offline_ms: item.review.offlineMs ?? null, interrupted_ms: item.review.interruptedMs ?? null,
        paused_since: item.review.pausedSince ?? null, cap_ms: item.review.capMs ?? null, hold_reason: item.review.holdReason ?? null } } : {}),
      ...(item.status === "resolved" ? { resolved_by: item.resolvedBy, resolved_at: item.resolvedAt, action: item.action, note: item.note } : {}),
    };
  });
  return { exam_id: examId, server_time: now, items: view, total: items.length, offset: start, ai_worker: aiWorkerStatus(store, examId, now) };
}

function itemFor(store: Store, examId: string, itemId: string) {
  const item = store.triageItems.get(itemId);
  if (!item || item.examId !== examId) throw new ApiError("NOT_FOUND", "not found", 404);
  return item;
}

/** Exclusive, expiring claim. The holder may renew it; anyone may take it once it has expired. */
export function claimItem(store: Store, ctx: StaffContext, examId: string, itemId: string, now = Date.now()) {
  const item = itemFor(store, examId, itemId);
  if (item.status !== "open") throw new ApiError("CONFLICT", "This item was already resolved.", 409);
  // An escalated item waits for a lead: nobody else can take it (and hold it away from the lead).
  if (item.escalated && !ctx.permissions.has("session.command")) {
    throw new ApiError("TENANT_DENIED", "Only a lead invigilator can take an escalated item.", 403);
  }
  if (claimActive(item, now) && item.claimedBy !== ctx.userId) throw new ApiError("CONFLICT", "Another invigilator is handling this item.", 409);
  item.claimedBy = ctx.userId;
  item.claimUntil = now + CLAIM_TTL_MS;
  item.updatedAt = now;
  store.audit.push({ orgId: item.orgId, actorId: ctx.userId, action: "queue.claim", payload: { itemId, sessionId: item.sessionId, examId } });
  persistItem(item);
  return item;
}

export function releaseItem(store: Store, ctx: StaffContext, examId: string, itemId: string, now = Date.now()) {
  const item = itemFor(store, examId, itemId);
  if (item.status !== "open" || !claimActive(item, now) || item.claimedBy !== ctx.userId) throw new ApiError("CONFLICT", "You are not handling this item.", 409);
  delete item.claimedBy;
  delete item.claimUntil;
  item.updatedAt = now;
  store.audit.push({ orgId: item.orgId, actorId: ctx.userId, action: "queue.release", payload: { itemId, sessionId: item.sessionId, examId } });
  persistItem(item);
  return item;
}

export const resolveSchema = z.strictObject({
  action: z.enum(["dismiss", "warned", "redo_placement", "placement_accepted", "paused", "escalated"]),
  /** Why the item was dismissed (required for dismiss), or a note for the record. */
  reason: z.string().trim().max(500).optional(),
  /** Message shown on the candidate's laptop for "warned". */
  message: z.string().trim().min(1).max(500).optional(),
});

const REDO_PLACEMENT_MESSAGE = "Please put your phone back where it was set up, so it shows your desk, your hands and this screen.";

/**
 * Record what the invigilator did. "warned", "redo_placement" and "paused" send the matching
 * command to the candidate's laptop in the same transaction; "escalated" hands the item to a
 * lead invigilator; "placement_accepted" makes the phone's current view the new reference.
 */
export function resolveItem(store: Store, ctx: StaffContext, examId: string, itemId: string, body: z.infer<typeof resolveSchema>, now = Date.now()) {
  const item = itemFor(store, examId, itemId);
  if (item.status !== "open") throw new ApiError("CONFLICT", "This item was already resolved.", 409);
  if (!claimActive(item, now) || item.claimedBy !== ctx.userId) throw new ApiError("CONFLICT", "Claim this item before acting on it.", 409);
  if (item.escalated && body.action !== "escalated") store.require(ctx, "session.command");
  if (item.kind === "system") {
    // An exam-wide alarm has no candidate to warn, pause or re-place: acknowledge or escalate it.
    if (body.action !== "dismiss" && body.action !== "escalated") throw new ApiError("VALIDATION", "This item is about the whole exam: acknowledge or escalate it.", 400);
  } else if (body.action === "dismiss" && (!body.reason || body.reason.length < 3)) throw new ApiError("VALIDATION", "Say why you are dismissing this item.", 400);
  const session = item.sessionId ? store.sessions.get(item.sessionId) : undefined;
  if (!session && item.kind !== "system") throw new ApiError("NOT_FOUND", "not found", 404);
  let command: { id: string; status: string } | undefined;
  if (body.action === "warned") command = store.acceptCommand(ctx, session!.id, "WARN", `triage:${item.id}:warn`, body.message ? { message: body.message } : {});
  if (body.action === "redo_placement") command = store.acceptCommand(ctx, session!.id, "WARN", `triage:${item.id}:placement`, { message: REDO_PLACEMENT_MESSAGE });
  if (body.action === "paused") command = store.acceptCommand(ctx, session!.id, "EXAM_PAUSE", `triage:${item.id}:pause`, {});
  if (body.action === "placement_accepted") {
    session!.placementAcceptedAt = now;
    store.recordServerEvent(session!.id, "PLACEMENT_ACCEPTED", { by: "invigilator" }, now);
  }
  const note = body.reason || undefined;
  store.audit.push({ orgId: item.orgId, actorId: ctx.userId, action: `queue.${body.action}`,
    payload: { itemId, sessionId: item.sessionId, examId, ...(note ? textFingerprint("note", note) : {}), ...(command ? { commandId: command.id } : {}) } });
  if (body.action === "escalated") {
    // Back in the queue, at the top, for a lead invigilator.
    item.escalated = true;
    item.severity = "high";
    item.note = note;
    delete item.claimedBy;
    delete item.claimUntil;
  } else {
    item.status = "resolved";
    item.resolvedBy = ctx.userId;
    item.resolvedAt = now;
    item.action = body.action;
    item.note = note;
  }
  item.updatedAt = now;
  persistItem(item);
  pruneResolved(store);
  return { item, command };
}

function pruneResolved(store: Store) {
  const resolved = [...store.triageItems.values()].filter((i) => i.status === "resolved");
  if (resolved.length <= RESOLVED_KEPT) return;
  resolved.sort((a, b) => (a.resolvedAt ?? 0) - (b.resolvedAt ?? 0));
  for (const item of resolved.slice(0, resolved.length - RESOLVED_KEPT)) store.triageItems.delete(item.id);
}

// ---------------------------------------------------------------- periodic work: risk refresh and spot checks

/**
 * End every open AI episode of a session that ended or whose exam closed (#118), now, and publish
 * the final score. Nothing reopens them: findings for the session are refused from now on.
 */
export function closeEpisodes(store: Store, session: SessionRow, now = Date.now()) {
  let closed = 0;
  for (const episode of session.ai?.episodes ?? []) {
    if (episode.endedAt !== undefined) continue;
    episode.endedAt = Math.max(episode.startedAt, now);
    closed += 1;
  }
  if (!closed) return 0;
  store.recordServerEvent(session.id, "AI_EPISODES_CLOSED", { count: closed, reason: ended(session) ? "session_ended" : "not_observed" }, now);
  // The final score for the record and the wall; never a new queue item for a session nobody can act on.
  const { score } = riskScore(session.ai?.episodes ?? [], now);
  const level = riskLevel(score);
  session.risk = { score: round1(score), ...(level ? { level } : {}), at: now };
  store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { risk: session.risk.score } });
  return closed;
}

function spotCandidates(store: Store, examId: string, sessions: SessionRow[], now: number) {
  const busy = new Set<string>();
  for (const item of store.triageItems.values()) {
    if (item.examId !== examId) continue;
    if (item.status === "open" || (item.kind === "spot_check" && now - item.createdAt < SPOT_CHECK_REPEAT_MS)) busy.add(item.sessionId);
  }
  return sessions.filter((s) => s.observed === "IN_EXAM" && s.desired === "IN_EXAM" && !busy.has(s.id) && !riskLevel(s.risk?.score ?? 0));
}

function openExamSessions(store: Store) {
  const byExam = new Map<string, SessionRow[]>();
  for (const s of store.sessions.values()) {
    if (store.exams.get(s.examId)?.status !== "OPEN" || finished(s)) continue;
    let rows = byExam.get(s.examId);
    if (!rows) byExam.set(s.examId, rows = []);
    rows.push(s);
  }
  return byExam;
}

/** A session that can still raise queue items: its exam is open and it has not ended or been removed. */
const live = (store: Store, s: SessionRow) => store.exams.get(s.examId)?.status === "OPEN" && !finished(s);
/** AI episodes still open on a session that ended (or whose exam closed): the worker will never end them. */
const strandedEpisodes = (store: Store, s: SessionRow) => !live(store, s) && !!s.ai?.episodes.some((e) => e.endedAt === undefined);

/** True when triageTick would change state. Must not mutate anything. */
export function triageDue(store: Store, now = Date.now(), spotCheckMs = 0) {
  // Laptop, exam-page and server signals with a transition due, and AI worker liveness (signals.ts).
  if (signalsDue(store, now)) return true;
  for (const s of store.sessions.values()) {
    if (strandedEpisodes(store, s)) return true;
    if (live(store, s) && s.risk && s.risk.score > 0 && now - s.risk.at >= RISK_REFRESH_MS) return true;
  }
  if (spotCheckMs <= 0) return false;
  for (const [examId, sessions] of openExamSessions(store)) {
    const last = store.triageSampledAt.get(examId);
    if (last !== undefined && now - last < spotCheckMs) continue;
    if (spotCandidates(store, examId, sessions, now).length) return true;
  }
  return false;
}

/** Refresh decaying risk scores (which may open items) and add random spot checks. */
export function triageTick(store: Store, now = Date.now(), spotCheckMs = 0) {
  signalsTick(store, now);
  for (const s of store.sessions.values()) {
    // Ended sessions and closed exams (#118): close their open episodes once, then leave them alone.
    if (strandedEpisodes(store, s)) closeEpisodes(store, s, now);
    else if (live(store, s) && s.risk && s.risk.score > 0 && now - s.risk.at >= RISK_REFRESH_MS) evaluateSession(store, s, now);
  }
  if (spotCheckMs <= 0) return;
  for (const [examId, sessions] of openExamSessions(store)) {
    const last = store.triageSampledAt.get(examId);
    if (last !== undefined && now - last < spotCheckMs) continue;
    const candidates = spotCandidates(store, examId, sessions, now);
    if (!candidates.length) continue;
    store.triageSampledAt.set(examId, now);
    // The first interval after an exam goes live only starts the clock.
    if (last === undefined) continue;
    const session = candidates[randomInt(candidates.length)];
    const item: TriageItem = {
      id: randomUUID(), orgId: session.orgId, examId, sessionId: session.id, kind: "spot_check", severity: "low",
      reason: "Random spot check: watch this candidate for a minute", types: [], episodeIds: [], evidence: [],
      riskAtCreation: session.risk?.score ?? 0, status: "open", createdAt: now, updatedAt: now,
    };
    store.triageItems.set(item.id, item);
    persistItem(item);
  }
}

// ---------------------------------------------------------------- worker credentials (#108)

const digest = (value: string) => createHash("sha256").update(value).digest();
const bearer = (authorization: string | undefined) => authorization ? /^Bearer\s+(\S{1,512})$/i.exec(authorization.trim())?.[1] : undefined;

/** Lifetime of an exam-scoped worker credential. The worker refreshes it before it ends. */
export const WORKER_CREDENTIAL_TTL_S = 30 * 60;
const CREDENTIAL_PREFIX = "pwc1";

/**
 * Constant-time check of `Authorization: Bearer <WORKER_SERVICE_TOKEN>`: the deployment's
 * bootstrap secret. It can only mint exam-scoped credentials; no worker route accepts it.
 */
export function bootstrapAuthorized(cfg: Pick<AppConfig, "WORKER_SERVICE_TOKEN">, authorization: string | undefined) {
  const expected = cfg.WORKER_SERVICE_TOKEN?.trim();
  const presented = bearer(authorization);
  if (!expected || !presented) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Kept for callers of the earlier name: the bootstrap check. */
export const workerAuthorized = bootstrapAuthorized;

/** Default absolute limit on a chain of refreshed credentials (config WORKER_CREDENTIAL_CHAIN_MAX_S). */
export const WORKER_CREDENTIAL_CHAIN_MAX_S = 12 * 3600;

/**
 * Claims of a worker credential. `root` is when the first credential of its refresh chain was
 * issued and `chain` that credential's id; a refresh copies both (#116).
 */
export type WorkerCredential = { id: string; org: string; exam: string; iat: number; exp: number; root?: number; chain?: string };

/** The server's record of a live worker credential (#116), checked on every use. */
export type WorkerCredentialRecord = { id: string; orgId: string; examId: string; chain: string; root: number; iat: number; exp: number;
  revokedAt?: number; revokedBy?: string };

/**
 * A short-lived credential bound to one organisation and exam: `pwc1.<claims>.<key id>.<mac>` (keyring purpose "worker").
 * `chain` continues a refresh chain: the credential never outlives `rootMs + maxChainS`. It is recorded in
 * store.workerCredentials, and only recorded, unrevoked credentials are accepted.
 */
export function mintWorkerCredential(store: Store, exam: { id: string; orgId: string }, now = Date.now(),
  chain: { rootMs?: number; chain?: string; maxChainS?: number } = {}) {
  const { id: keyId, key } = store.keyring.current("worker");
  const iat = Math.floor(now / 1000);
  const root = chain.rootMs === undefined ? iat : Math.floor(chain.rootMs / 1000);
  const id = randomUUID();
  const claims: WorkerCredential = { id, org: exam.orgId, exam: exam.id, iat,
    exp: Math.min(iat + WORKER_CREDENTIAL_TTL_S, root + (chain.maxChainS ?? WORKER_CREDENTIAL_CHAIN_MAX_S)), root, chain: chain.chain ?? id };
  // Expired records are useless (the claims are refused anyway); revoked ones stay until they expire.
  for (const [recordId, row] of store.workerCredentials) if (row.exp * 1000 <= Date.now()) store.workerCredentials.delete(recordId);
  store.workerCredentials.set(id, { id, orgId: exam.orgId, examId: exam.id, chain: claims.chain!, root, iat, exp: claims.exp });
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const mac = createHmac("sha256", key).update(`worker.v1:${keyId}:${body}`).digest("base64url");
  return { credential: `${CREDENTIAL_PREFIX}.${body}.${keyId}.${mac}`, claims };
}

/** The credential's claims when it is authentic and unexpired; undefined otherwise. */
export function readWorkerCredential(store: Store, authorization: string | undefined, now = Date.now()): WorkerCredential | undefined {
  const token = bearer(authorization);
  const parts = token?.split(".");
  if (!parts || parts.length !== 4 || parts[0] !== CREDENTIAL_PREFIX) return;
  const [, body, keyId, mac] = parts;
  const key = store.keyring.find("worker", keyId);
  if (!key) return;
  const expected = Buffer.from(createHmac("sha256", key).update(`worker.v1:${keyId}:${body}`).digest("base64url"));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as WorkerCredential;
    if (typeof claims?.exam !== "string" || typeof claims.org !== "string" || typeof claims.exp !== "number" || typeof claims.id !== "string") return;
    if (claims.exp * 1000 <= now) return;
    // Authentic is not enough: the server must still hold a live, unrevoked record of it (#116).
    const row = store.workerCredentials.get(claims.id);
    if (!row || row.revokedAt !== undefined || row.examId !== claims.exam || row.orgId !== claims.org) return;
    return claims;
  } catch { return; }
}

/** A worker credential for exactly this exam (and its organisation). */
export function workerCredentialFor(store: Store, authorization: string | undefined, examId: string, now = Date.now()) {
  const claims = readWorkerCredential(store, authorization, now);
  const exam = store.exams.get(examId);
  if (!claims || !exam || claims.exam !== exam.id || claims.org !== exam.orgId) return;
  return claims;
}

/**
 * Write-queue admission for worker routes: an exam-scoped credential for the exam in the path.
 * The credential route also admits the bootstrap secret (or falls through to staff sign-in).
 */
export function workerAdmission(store: Store, cfg: Pick<AppConfig, "WORKER_SERVICE_TOKEN">) {
  return (authorization: string | undefined, examId: string, mint: boolean) =>
    !!workerCredentialFor(store, authorization, examId) || (mint && bootstrapAuthorized(cfg, authorization));
}

// ---------------------------------------------------------------- routes

export function installTriage(app: Express, store: Store, cfg: AppConfig, staffFrom: (req: Request) => StaffContext) {
  const handle = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    try { fn(req, res, next); } catch (error) { next(error); }
  };
  /** Worker routes need an unexpired credential minted for the exam in the path (never the bootstrap secret). */
  const worker = (req: Request) => {
    const exam = store.exams.get(String(req.params.id));
    const claims = workerCredentialFor(store, req.get("authorization"), String(req.params.id));
    if (!claims || !exam) throw new ApiError("AUTH_DENIED", "invalid worker credential", 401);
    return { exam, claims };
  };
  const openOnly = (exam: { status: string }) => {
    if (exam.status !== "OPEN") throw new ApiError("EXAM_CLOSED", "The exam is not open.", 409);
  };
  /** Exam-scoped staff routes use the roles assigned on this exam (store.examContext). */
  const staffExam = (req: Request, permission: string) => {
    const ctx = staffFrom(req);
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    return { ctx: store.requireOnExam(ctx, permission, exam.id), exam };
  };

  /**
   * Mint an exam-scoped worker credential (≤ 30 min). Accepted callers: an exam admin (or
   * platform ops) of the exam's organisation after step-up; the worker's current credential for
   * this exam (refresh); or the deployment's bootstrap secret WORKER_SERVICE_TOKEN, which can do
   * nothing else. Every mint is audited.
   */
  app.post("/api/v1/exams/:id/worker/credential", handle((req, res) => {
    const examId = String(req.params.id);
    const authorization = req.get("authorization");
    const exam = store.exams.get(examId);
    let via: "staff" | "refresh" | "bootstrap";
    let actorId: string | undefined;
    const previous = exam ? workerCredentialFor(store, authorization, examId) : undefined;
    if (previous) via = "refresh";
    else if (bearer(authorization) && bootstrapAuthorized(cfg, authorization)) via = "bootstrap";
    else if (bearer(authorization)) throw new ApiError("AUTH_DENIED", "invalid worker credential", 401);
    else {
      const ctx = staffFrom(req);
      if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
      store.assertOrg(ctx, exam.orgId);
      if (ctx.permissions.has("platform.ops")) store.require(ctx, "platform.ops");
      else store.requireOnExam(ctx, "exam.end", exam.id);
      if ((ctx.stepUpUntil || 0) < Date.now()) throw new ApiError("STEP_UP_REQUIRED", "recent auth required", 403);
      via = "staff";
      actorId = ctx.userId;
    }
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    openOnly(exam);
    // A refresh continues its chain, which ends WORKER_CREDENTIAL_CHAIN_MAX_S after its first credential (#116).
    const maxChainS = cfg.WORKER_CREDENTIAL_CHAIN_MAX_S ?? WORKER_CREDENTIAL_CHAIN_MAX_S;
    const root = previous ? previous.root ?? previous.iat : undefined;
    if (root !== undefined && Date.now() / 1000 - root >= maxChainS) {
      throw new ApiError("AUTH_DENIED", "This worker credential chain reached its time limit. Start a new one.", 401);
    }
    const { credential, claims } = mintWorkerCredential(store, exam, Date.now(),
      previous ? { rootMs: root! * 1000, chain: previous.chain ?? previous.id, maxChainS } : { maxChainS });
    store.audit.push({ orgId: exam.orgId, actorId, action: "worker.credential_issued", payload: { examId: exam.id, credentialId: claims.id, via,
      chainId: claims.chain, chainStartedAt: claims.root! * 1000, expiresAt: claims.exp * 1000 } });
    res.status(201).json({ credential, credential_id: claims.id, exam_id: exam.id, expires_at: new Date(claims.exp * 1000).toISOString(),
      expires_in_s: Math.max(0, claims.exp - claims.iat) });
  }));

  /** Staff who may mint worker credentials for an exam may also list and revoke them (recent step-up). */
  const credentialAdmin = (req: Request) => {
    const ctx = staffFrom(req);
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    if (ctx.permissions.has("platform.ops")) store.require(ctx, "platform.ops");
    else store.requireOnExam(ctx, "exam.end", exam.id);
    if ((ctx.stepUpUntil || 0) < Date.now()) throw new ApiError("STEP_UP_REQUIRED", "recent auth required", 403);
    return { ctx, exam };
  };
  const liveCredentials = (examId: string) => [...store.workerCredentials.values()].filter((row) => row.examId === examId && row.exp * 1000 > Date.now());

  // Live worker credentials of the exam (no secrets: ids and times only).
  app.get("/api/v1/exams/:id/worker-credentials", handle((req, res) => {
    const { exam } = credentialAdmin(req);
    res.json({ items: liveCredentials(exam.id).map((row) => ({ credential_id: row.id, chain_id: row.chain,
      issued_at: new Date(row.iat * 1000).toISOString(), chain_started_at: new Date(row.root * 1000).toISOString(),
      expires_at: new Date(row.exp * 1000).toISOString(), revoked_at: row.revokedAt ? new Date(row.revokedAt).toISOString() : null })) });
  }));

  // Revoke one credential's whole refresh chain, or (no credential_id) every live worker credential of the exam. Audited.
  app.post("/api/v1/exams/:id/worker-credentials/revoke", handle((req, res) => {
    const { ctx, exam } = credentialAdmin(req);
    const body = parseBody(z.strictObject({ credential_id: z.string().uuid().optional() }), req.body, "worker credential revocation");
    let targets = liveCredentials(exam.id);
    if (body.credential_id) {
      const named = store.workerCredentials.get(body.credential_id);
      if (!named || named.examId !== exam.id) throw new ApiError("NOT_FOUND", "Worker credential not found.", 404);
      targets = targets.filter((row) => row.chain === named.chain);
    }
    const now = Date.now();
    const revoked = targets.filter((row) => row.revokedAt === undefined).map((row) => {
      row.revokedAt = now;
      row.revokedBy = ctx.userId;
      return row.id;
    });
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "worker.credential_revoked", payload: { examId: exam.id,
      credentialIds: revoked, ...(body.credential_id ? { credentialId: body.credential_id } : { all: true }) } });
    // The LiveKit subscribers those credentials opened are queued for eviction now, in this
    // transaction, rather than at the next worker tick (#122).
    reconcileGrants(store, now);
    res.json({ revoked });
  }));

  // Subscribe-only, hidden LiveKit token for the AI worker.
  app.post("/api/v1/exams/:id/media/worker-token", handle((req, res) => {
    const { exam, claims } = worker(req);
    if (!mediaEnabled(cfg)) throw new ApiError("UNAVAILABLE", "Live media is not configured.", 503);
    openOnly(exam);
    if (mediaPolicy(store, exam.id).transport !== "livekit") throw new ApiError("CONFLICT", "This exam does not use live media.", 409);
    const identity = `ai-worker:${randomBytes(4).toString("hex")}`;
    const room = roomName(exam.id);
    const issued = accessToken(cfg, { identity, room, canPublish: false, canSubscribe: true, hidden: true, ttlS: WORKER_MEDIA_TOKEN_TTL_S });
    // Bound to the requesting credential and its chain: revoking or outliving them evicts this subscriber (#122).
    recordGrant(store, { room, identity, examId: exam.id, orgId: exam.orgId, kind: "worker", credentialId: claims.id, chain: claims.chain ?? claims.id,
      expiresAt: Date.parse(issued.expires_at) });
    store.audit.push({ orgId: exam.orgId, action: "media.worker_token", payload: { examId: exam.id, identity, credentialId: claims.id } });
    res.json({ url: cfg.LIVEKIT_URL!.trim(), room, identity, ...issued });
  }));

  // What the worker needs to know about each session (no names or other personal data). The
  // worker runs detectors only for sessions with in_exam, and stops when status is not OPEN.
  /** `?shard=i&shards=n` (both or neither; 0 <= i < n <= MAX_WORKER_SHARDS). Without them: the one and only shard. */
  const workerShard = (query: Record<string, unknown>) => {
    if (query.shard === undefined && query.shards === undefined) return { index: 0, count: 1 };
    const raw = [query.shard, query.shards];
    if (!raw.every((v) => typeof v === "string" && /^\d{1,3}$/.test(v))) {
      throw new ApiError("VALIDATION", `shard must be 0..shards-1 and shards 1..${MAX_WORKER_SHARDS}`, 400);
    }
    const [index, count] = raw.map(Number);
    if (count < 1 || count > MAX_WORKER_SHARDS || index >= count) {
      throw new ApiError("VALIDATION", `shard must be 0..shards-1 and shards 1..${MAX_WORKER_SHARDS}`, 400);
    }
    return { index, count };
  };
  /**
   * #154 item 4: the shard's load report, `behind=0|1` with optional `tier0` (its Tier 0 sample ratio)
   * and `tier1` (its Tier 1 share), each 0..1. Without `behind`: no report (an older worker).
   */
  const workerHealthQuery = (query: Record<string, unknown>) => {
    if (query.behind === undefined) {
      if (query.tier0 !== undefined || query.tier1 !== undefined) throw new ApiError("VALIDATION", "tier0 and tier1 come with behind", 400);
      return undefined;
    }
    if (query.behind !== "0" && query.behind !== "1") throw new ApiError("VALIDATION", "behind must be 0 or 1", 400);
    const ratio = (name: "tier0" | "tier1") => {
      const value = query[name];
      if (value === undefined) return undefined;
      if (typeof value !== "string" || !/^(0(\.\d{1,3})?|1(\.0{1,3})?)$/.test(value)) throw new ApiError("VALIDATION", `${name} must be a number from 0 to 1`, 400);
      return Number(value);
    };
    return { behind: query.behind === "1", tier0: ratio("tier0"), tier1: ratio("tier1") };
  };
  app.get("/api/v1/exams/:id/worker/state", handle((req, res) => {
    const { exam } = worker(req);
    // Sharded workers (#127): ?shard=i&shards=n lists only the sessions that hash to shard i.
    const shard = workerShard(req.query);
    // The worker's heartbeat: a silent worker (or shard) raises an exam-wide alarm (signals.ts, #118);
    // its load report a "behind" warning (#154 item 4).
    noteWorkerPoll(store, exam.id, Date.now(), shard, workerHealthQuery(req.query));
    const policy = mediaPolicy(store, exam.id);
    const sessions = exam.status !== "OPEN" ? [] : [...store.sessions.values()].filter((s) => s.examId === exam.id && !ended(s)
      && shardOf(s.id, shard.count) === shard.index).map((s) => ({
      session_id: s.id, lifecycle: s.observed, desired: s.desired, in_exam: inExam(s), placement_accepted_at: s.placementAcceptedAt ?? null,
      /** Current risk score: at or above the worker's threshold it runs Tier 1 detectors (#100). */
      risk: s.risk?.score ?? 0,
      /** Pre-exam checks the worker verifies, with their evidence windows (server times). */
      checks: workerChecks(s),
      /** Baselines the control plane holds for the session (GET /worker/baselines): a restarted worker fetches them. */
      baselines: baselineKinds(store, s.id),
      /** The server reports this session's desk view lost (STREAM_LOST): the worker's missing-desk-view check stays quiet (#124). */
      desk_view_lost: deskViewLost(s),
      /** Required streams the server reports lost (#128): the worker's missing-track checks stay quiet for them. */
      streams_lost: lostStreams(store, s),
    }));
    res.json({ exam_id: exam.id, status: exam.status, server_time: Date.now(), screen_code_window_ms: SCREEN_CODE_WINDOW_MS,
      phone_camera: policy.camera && policy.phoneEvidence, microphone: policy.microphone,
      // Laptop streams the exam requires (#128): the worker reports one that never reaches its room.
      laptop_camera: policy.camera, screen: policy.screen, shard, sessions });
  }));

  // Read-only: is `code` this session's current screen code at `observed_at`?
  app.post("/api/v1/exams/:id/worker/screen-code-check", handle((req, res) => {
    const { exam } = worker(req);
    openOnly(exam);
    const body = parseBody(z.strictObject({ session_id: z.string().uuid(), code: z.string().min(1).max(64), observed_at: MS }), req.body, "screen code check");
    const session = store.sessions.get(body.session_id);
    if (!session || session.examId !== exam.id) throw new ApiError("NOT_FOUND", "session not found in this exam", 404);
    const now = Date.now();
    // The worker samples live frames: an observation is never older than a minute or in the future.
    const at = Math.min(now, Math.max(now - 60_000, body.observed_at));
    const code = body.code.trim().toUpperCase().replace(/^PPSC1:/, "");
    const valid = verifyScreenCode(store, session.id, code, at);
    let stale = false;
    if (!valid && /^[A-Z0-9]{6}$/.test(code)) {
      // A code from the last ten minutes: a recording or photo of this screen is being replayed.
      for (let k = 2; k <= 50 && !stale; k++) stale = screenCode(store, session.id, at - k * SCREEN_CODE_WINDOW_MS).code === code;
    }
    res.json({ valid, stale });
  }));

  /**
   * Findings. A batch is answered item by item: each finding is checked before it changes
   * anything, accepted ones are stored, refused ones are reported with their code (and whether
   * retrying can help), so the worker retries only what failed. A single finding keeps the
   * earlier shape and fails as a whole.
   */
  app.post("/api/v1/exams/:id/worker/findings", handle((req, res) => {
    const { exam } = worker(req);
    const now = Date.now();
    // A just-closed exam still takes findings observed while it ran (#144 F1); after that, EXAM_CLOSED.
    if (!takesFindings(exam, now)) openOnly({ status: "CLOSED" });
    const accepted = (finding: FindingInput) => {
      const result = ingestFinding(store, exam.id, finding, now);
      return { finding_id: finding.finding_id, status: result.duplicate ? "duplicate" : "accepted", duplicate: result.duplicate,
        risk: result.session.risk?.score ?? 0, placement_accepted_at: result.session.placementAcceptedAt ?? null,
        ...(result.item ? { queue_item_id: result.item.id } : {}) };
    };
    const isBatch = typeof req.body === "object" && req.body !== null && "findings" in req.body;
    if (!isBatch) { res.json(accepted(parseBody(findingSchema, req.body, "finding"))); return; }
    const body = parseBody(findingsBatch, req.body, "finding batch");
    // One row per finding, in request order (`index`), whatever happened to the others.
    const results = body.findings.map((raw, index) => {
      const parsed = findingSchema.safeParse(raw);
      if (!parsed.success) return invalidFinding(raw, index, parsed.error);
      const finding = parsed.data;
      const problem = findingProblem(store, exam.id, finding, now);
      if (problem) return { index, finding_id: finding.finding_id, status: "rejected", code: problem.code, error: problem.message, retryable: false };
      return { index, ...accepted(finding) };
    });
    res.json({ results });
  }));

  // ---- invigilator queue
  app.get("/api/v1/exams/:id/queue", handle((req, res) => {
    const { ctx, exam } = staffExam(req, "session.live_view");
    const status = req.query.status === "resolved" ? "resolved" : "open";
    const offset = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number.parseInt(String(req.query.offset ?? "0"), 10) || 0));
    res.json(listQueue(store, ctx, exam.id, status, Date.now(), offset));
  }));

  app.post("/api/v1/exams/:id/queue/:itemId/claim", handle((req, res) => {
    const { ctx, exam } = staffExam(req, "queue.handle");
    const item = claimItem(store, ctx, exam.id, String(req.params.itemId));
    res.json({ id: item.id, claimed_by: item.claimedBy, claim_until: item.claimUntil });
  }));

  app.post("/api/v1/exams/:id/queue/:itemId/release", handle((req, res) => {
    const { ctx, exam } = staffExam(req, "queue.handle");
    const item = releaseItem(store, ctx, exam.id, String(req.params.itemId));
    res.json({ id: item.id, claimed_by: null });
  }));

  app.post("/api/v1/exams/:id/queue/:itemId/resolve", handle((req, res) => {
    const { ctx, exam } = staffExam(req, "queue.handle");
    const body = parseBody(resolveSchema, req.body, "resolution");
    const { item, command } = resolveItem(store, ctx, exam.id, String(req.params.itemId), body);
    res.json({ id: item.id, status: item.status, escalated: !!item.escalated, action: item.action ?? (item.escalated ? "escalated" : undefined),
      ...(command ? { command_id: command.id, command_status: command.status } : {}) });
  }));
}
