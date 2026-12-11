/** Invigilator queue: wording and rules shared by the Queue page (server: server/src/triage.ts). */
import type { EvidenceClip, EvidenceStill } from "./evidence";
import { formatDuration } from "./labels";

export type QueueEvidence = { track_sid: string; stream: string; from: number; to: number };
export type FindingDetailValue = string | number | boolean | string[];
/** One finding behind a queue item, as plain facts (server: listQueue). */
export type QueueFinding = {
  type: string; source: "worker" | "laptop" | "exam_page" | "phone" | "server"; started_at: number; ended_at: number | null; confidence?: number;
  details?: Record<string, FindingDetailValue>;
  /** The stream the flag's evidence points at ("laptop:camera"), so a worker flag names it (#134). Older servers omit it. */
  stream?: string;
};
export type QueueItem = {
  /** `system`: about the whole exam (for example the automatic checks stopping), with no candidate. */
  id: string; session_id: string | null; display_name: string; kind: "alert" | "spot_check" | "system"; severity: "high" | "medium" | "low";
  reason: string; types: string[]; findings?: QueueFinding[]; evidence: QueueEvidence[]; risk: number; status: "open" | "resolved"; escalated: boolean;
  created_at: number; updated_at: number; claimed_by: string | null; claimed_by_me: boolean; claim_until: number | null;
  lifecycle?: string; resolved_by?: string; resolved_at?: number; action?: QueueAction; note?: string;
  /** The frames that raised the item's flags (#107). Older servers omit them. */
  stills?: EvidenceStill[];
  /** Clips recorded from the flag onward (#107). */
  clips?: EvidenceClip[];
  /**
   * System items (server: signals.ts): the automatic checks stopped (`worker_silent`) or fell behind
   * (`worker_behind`, #154), or live video stopped for most of the exam's candidates at once
   * (`media_outage`, #144); when, and when it came back.
   * `ended` (#152 F2): `capped` when a media alarm ended with streams still lost (the holds ran out, or
   * the server's evidence of an outage stopped): they are flagged one by one and the media server may
   * still be down. Older servers omit it (read as `recovered` once `recovered_at` is set).
   */
  alarm?: { kind: "worker_silent" | "worker_behind" | "media_outage"; since: number; recovered_at: number | null; ended?: "recovered" | "capped" | null };
  /**
   * Clock-hold items (#118): unconfirmed offline or interrupted time (#121), or a hold past the time-back
   * limit (`hold_reason`: a staff pause, or lost supervision, #121). Older servers omit the newer fields.
   */
  review?: { offline_ms: number | null; interrupted_ms?: number | null; paused_since: number | null; cap_ms: number | null; hold_reason?: string | null };
};
/**
 * Whether the AI checks are running for the exam (server: signals.ts aiWorkerStatus). `behind` (#154): a
 * worker shard cannot keep up; since when, how many shards, the lowest Tier 0 sample ratio and Tier 1 share.
 */
export type AiWorkerStatus = { state: "idle" | "ok" | "down" | "behind"; last_seen_at: number | null; silent_s?: number;
  since?: number; shards_behind?: number; tier0_ratio?: number | null; tier1_scale?: number | null };
export type QueueList = { exam_id: string; server_time: number; items: QueueItem[]; total: number; ai_worker?: AiWorkerStatus };

/** Plain wording for every finding type (server: FINDING_LABELS in server/src/triage.ts). */
export const FINDING_LABELS: Record<string, string> = {
  FACE_ABSENT: "Face not visible", MULTIPLE_FACES: "More than one face visible", SCREEN_CODE_MISSING: "Phone camera cannot see the screen code",
  SCREEN_CODE_MISMATCH: "Phone camera shows a wrong or old screen code", PHONE_VIEW_CHANGED: "Phone camera view changed", SPEECH_DETECTED: "Speech detected",
  IDENTITY_MISMATCH: "Face does not match the candidate's check-in photo", SECOND_PERSON: "Another person in view", PHONE_ON_DESK: "A phone in view",
  BOOK_OR_PAPER: "A book in view", LOOKING_AWAY_PATTERN: "Repeatedly looking away the same way",
  SPEECH_NOT_CANDIDATE: "Voice heard while the candidate's lips were still", GLANCE_TARGET_PATTERN: "Keeps glancing at the same spot off the screen",
  EXTRA_SCREEN: "Another laptop, monitor or TV in view",
  // The laptop's running-app and device audit (server: signals.ts noteIntegrityHint).
  UNSIGNED_APP: "Laptop reports an app without a valid signature", BLOCKED_APP: "Laptop reports a browser, chat, AI or recording app running",
  SCRIPT_ENGINE: "Laptop reports a command prompt or script running", AUDIO_DEVICE: "Laptop reports a Bluetooth or virtual audio device",
  CAPTURE_DEVICE: "Laptop reports a video capture device", USB_STORAGE: "Laptop reports a removable drive (memory stick)",
  PHONE_UNPAIRED: "Phone unpaired during the exam", PHONE_LOST: "Phone stopped responding", STREAM_LOST: "Live webcam, screen or phone desk view stream stopped",
  LAPTOP_DISCONNECTED: "Laptop disconnected", LAPTOP_DEGRADED: "Laptop reported a problem with its exam app", HIDDEN_OVERLAY: "Laptop reports a window hidden from screen capture", REMOTE_CONTROL: "Laptop reports remote access",
  MULTI_MONITOR: "Laptop reports more than one display", VIRTUAL_CAMERA: "Laptop reports a virtual camera", VM: "Laptop reports a virtual machine",
  EXAM_WINDOW_LEFT: "Exam page not in view", CLIPBOARD_ATTEMPT: "Copy or paste attempt (blocked)",
  HINTS_INCONSISTENT: "Laptop checks reported conflicting values", HINTS_UNAVAILABLE: "Laptop checks not reporting",
  STREAM_STALLED: "A camera, microphone or screen share stopped working",
  CONSENT_WITHDRAWN: "Candidate withdrew consent the exam requires",
  CODE_SIMILARITY: "Code very similar to another candidate's (compare in Results)",
  NETWORK_LOCK_TAMPERED: "Laptop's internet block was removed during the exam", NETWORK_LOCK_OFF: "Laptop's internet block is not on",
  NETWORK_LOCK_UNAVAILABLE: "Laptop cannot block other internet access", NOT_ON_HOTSPOT: "Laptop not on the phone's hotspot",
  HOTSPOT_EXTRA_DEVICES: "Other devices on the phone's hotspot", NETWORK_DATA_SPIKE: "Unusually high network traffic on the laptop",
  // Phone lockdown mode: the paired phone's sensors, judged by the server.
  PHONE_MOVED: "Phone moved from its place", PHONE_TO_EAR: "Phone held to the ear", PHONE_COVERED: "Phone covered or put away",
  MAGNETIC_ANOMALY: "Phone senses a magnet or device nearby", PHONE_SENSORS_UNAVAILABLE: "Phone sensors not reporting",
  LOCKDOWN_ATTEMPT: "Tried to leave the locked exam window (blocked)", LOCKDOWN_UNAVAILABLE: "Laptop lock could not be turned on",
  APPS_LEFT_OPEN: "Candidate left other apps open before the exam",
  // The laptop's running-app and device audit (laptop.integrity.v2).
  UNSIGNED_APP: "App without a valid code signature running on the laptop", BLOCKED_APP: "Chat, AI, recording or other blocked app running",
  SCRIPT_ENGINE: "Command prompt or script running on the laptop", AUDIO_DEVICE: "Bluetooth, virtual or loopback audio device in use",
  CAPTURE_DEVICE: "Video capture card connected to the laptop", USB_STORAGE: "Removable drive, such as a memory stick, connected to the laptop",
};

const LOOK_DIRECTIONS: Record<string, string> = { left: "to their left", right: "to their right", down: "down" };
const HINT_FIELDS: Record<string, string> = {
  monitor_count: "number of displays", remote_session: "remote session", remote_tools: "remote-access apps", hypervisor: "virtual machine",
  virtual_cameras: "virtual cameras", capture_excluded_windows: "hidden windows", hints: "the whole report",
};
const SENSOR_GAPS: Record<string, string> = {
  not_received: "nothing received since the phone should have started sending", stopped: "stopped arriving while the phone was still connected",
  no_sensors: "the phone reports no motion, light or proximity sensors", not_consented: "the phone app did not show the sensor notice (an outdated or altered app)",
};
const HINT_GAPS: Record<string, string> = {
  not_received: "nothing received since the exam started", stopped: "reports stopped arriving while the laptop was online",
  probe_failed: "every check failed on the laptop", unreadable: "the report could not be read",
};
/** Why the server reports a stream loss (#128): toggled under the grace period, back quickly, or still down when the exam resumed. */
const STREAM_LOSS: Record<string, string> = {
  intermittent: "lost again and again, each time briefly", brief: "back within 15 s", absent_on_resume: "still missing when the exam resumed",
};
/** The capability a candidate withdrew consent for (#128). */
const CAPABILITIES: Record<string, string> = {
  camera: "webcam", screen: "screen sharing", microphone: "microphone", integrity: "laptop integrity checks", snapshot: "phone photos", live_video: "phone video",
};
const STREAMS: Record<string, string> ={ "laptop:camera": "Webcam", "laptop:screen_share": "Screen share", "laptop:microphone": "Microphone", "phone:camera": "Phone camera" };
/** Stream names at the start of a stall sentence (#134). */
const STALL_STREAMS: Record<string, string> = { "laptop:camera": "Webcam", "laptop:screen_share": "Screen share", "laptop:microphone": "Microphone",
  "phone:camera": "Phone desk view", "phone:front": "Phone room view" };

/**
 * Why the worker raised STREAM_STALLED (ai_worker/stall.py, desk_view.py), as one plain sentence per
 * reason (#134): a muted or silent track (#119), a required stream missing from the room (#124), frozen,
 * looped, dark or very slow camera content (#121, #128). Each names the stream when it is known. A still
 * central area (`region: centre`, #136) is frozen where the candidate sits while the edges still change (#138).
 */
export function stallLabel(details: Record<string, FindingDetailValue> = {}, stream?: string): string {
  const reason = String(details.reason ?? "");
  const key = String(details.stream ?? stream ?? "");
  const named = STALL_STREAMS[key] ?? (details.view === "desk" ? STALL_STREAMS["phone:camera"] : details.view === "room" ? STALL_STREAMS["phone:front"] : undefined);
  const audio = key === "laptop:microphone" || reason === "silent";
  const video = named ?? "Camera";
  switch (reason) {
    case "no_frames": return audio ? `${named ?? "Microphone"} stopped sending sound` : `${named ?? "A camera or screen share"} stopped sending video`;
    case "muted": return `${named ?? "A camera or microphone"} turned off or muted`;
    case "muted_often": return `${named ?? "A camera or microphone"} turned off again and again (much of the last few minutes)`;
    case "silent": return `${named ?? "Microphone"} sends only silence (muted on the computer or with a switch)`;
    case "frozen": return details.region === "centre" ? `${video} picture frozen where the candidate sits (only the edges change)`
      : `${video} picture frozen: nothing in it changes`;
    case "looped": return `${video} picture repeats in a loop, like a recording`;
    // #136: the microphone's rate is milliseconds of sound, not frames.
    case "low_rate": return audio ? `${named ?? "Microphone"} sends sound only now and then, too little to listen to` : `${video} sends very few frames, too few to watch`;
    case "dark": return `${video} picture dark`;
    case "missing": return `${named ?? "A required camera or screen share"} not shared: the device isn't sending it`;
    default: return named ? `${named} stopped working` : FINDING_LABELS.STREAM_STALLED;
  }
}

/**
 * A flag's headline: the plain label, worded from the details where the type alone would mislead
 * (#134): each stall reason, and an identity mismatch at the keyboard while another face matches.
 */
export function findingLabel(type: string, details: Record<string, FindingDetailValue> = {}, stream?: string): string {
  if (type === "STREAM_STALLED") return stallLabel(details, stream);
  // A flag from the phone's room view (front camera, #115) says so wherever it is shown (#145).
  if (details.view === "room" || stream === "phone:front") {
    const { view: _view, ...rest } = details;
    return `${findingLabel(type, rest)} (Phone – room view)`;
  }
  if (type === "EXAM_WINDOW_LEFT") return windowLabel(details);
  // #151: turned away and back again and again, rather than moved once.
  if (type === "PHONE_VIEW_CHANGED" && details.reason === "changed_often") return "Phone camera turned away from its accepted view again and again";
  if (type === "IDENTITY_MISMATCH" && (details.main_face === 1 || details.main_face === true)) {
    return "The person at the keyboard doesn't match the check-in photo; another face in view does";
  }
  return FINDING_LABELS[type] || "Flag";
}
/** The whole-exam rule reached by time away in fewer than two leaves (#138). */
const singleLongLeave = (details: Record<string, FindingDetailValue>) => details.reason === "cumulative" && Number(details.leaves || 0) < 2;
/** How the exam page was left (server signals.ts `how`). */
const WINDOW_HOW: Record<string, string> = {
  hidden: "page hidden or another window in front", fullscreen_left: "left full screen", focus_lost: "another window had the focus",
  no_report: "no report from the exam page after the exam resumed",
};
/** A single way of leaving the page that the headline itself names (#136): the details then do not repeat it. */
const WINDOW_LABELS: Record<string, string> = {
  focus_lost: "Another window had the focus over the exam page", fullscreen_left: "Exam page left full screen",
  // #139 G4: the page did not say where it stood once the exam was live again (it may have been left meanwhile).
  no_report: "Exam page did not report back after the exam resumed",
};

/**
 * EXAM_WINDOW_LEFT worded from how the page was left (#136): focus lost to another window is not "not
 * in view" (an always-on-top window leaves the page visible). Repeated or whole-exam leaving has its own words;
 * a whole-exam total reached in fewer than two leaves is time away, not leaving again and again (#138).
 */
function windowLabel(details: Record<string, FindingDetailValue>): string {
  if (singleLongLeave(details)) return "Exam page away for a long time in total";
  if (details.reason === "frequent" || details.reason === "cumulative") return "Exam page left again and again";
  const how = list(details.how);
  return (how.length === 1 && WINDOW_LABELS[how[0]]) || FINDING_LABELS.EXAM_WINDOW_LEFT;
}

/**
 * The AI worker's quality details for a stall (#134, #136): how far apart the samples it judged were,
 * and for a low rate what arrived against the floor (frames per about 10 s; the microphone in ms of sound).
 */
function stallQuality(details: Record<string, FindingDetailValue>, stream?: string): string {
  const parts: string[] = [];
  if (details.reason === "low_rate" && typeof details.received === "number" && typeof details.expected_min === "number") {
    const key = String(details.stream ?? stream ?? "");
    if (key === "laptop:microphone") {
      const s = (ms: number) => `${Math.round(ms / 100) / 10} s`;
      parts.push(`${s(details.received)} of sound received where at least ${s(details.expected_min)} was expected (about 10 s)`);
    } else {
      parts.push(`${plain(details.received, "frame")} received where at least ${details.expected_min} ${details.expected_min === 1 ? "was" : "were"} expected (about 10 s)`);
    }
  }
  if (typeof details.sample_gap_ms === "number") parts.push(`judged on samples ${formatDuration(details.sample_gap_ms)} apart`);
  return parts.join("; ");
}
/** The laptop's internet block and the phone's hotspot (server/src/network.ts). */
const LOCK_STATES: Record<string, string> = { failed: "could not be applied", unavailable: "not available on this laptop", released: "lifted during the exam",
  ready: "not applied during the exam" };
const LOCK_REASONS: Record<string, string> = {
  not_reported: "the laptop app never reported it", service_missing: "the blocking service is not installed", unsupported_os: "not supported on this computer",
  service_stopped: "the blocking service was stopped", filters_removed: "the block was removed from Windows", heartbeat_lost: "the exam app stopped responding",
  pipe_denied: "the app could not reach the blocking service", crash: "the exam app stopped unexpectedly", exit: "the exam app was closed",
  development: "development version",
};
const HOTSPOT_REASONS: Record<string, string> = {
  not_wifi: "the laptop is not on Wi-Fi", bssid_mismatch: "on a different Wi-Fi network", ssid_mismatch: "on a different Wi-Fi network",
  phone_hotspot_off: "the phone's hotspot is off", unverifiable: "the hotspot could not be confirmed", phone_not_reported: "the phone has not reported its hotspot",
};
const mbps = (kbps: number) => `${Math.round(kbps / 100) / 10} Mbit/s`;
const list = (value:FindingDetailValue | undefined) => Array.isArray(value) ? value.map(String) : [];
const plain = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Kinds of shortcut the Windows exam lock swallowed (server: signals.ts LOCKDOWN_KEYS). */
const LOCKDOWN_KEYS: Record<string, string> = {
  windows_key: "Windows key", windows_shortcut: "Windows key shortcut", task_view: "Task view", show_desktop: "show desktop", search: "Windows search",
  virtual_desktop: "virtual desktops", alt_tab: "Alt+Tab", alt_esc: "Alt+Esc", ctrl_esc: "Ctrl+Esc", task_manager: "Task Manager shortcut",
  alt_f4: "Alt+F4", alt_space: "Alt+Space", print_screen: "PrintScreen", launch_key: "app key",
};
const LOCKDOWN_UNAVAILABLE: Record<string, string> = {
  hook_refused: "Windows refused the keyboard lock", hook_failed: "the keyboard lock stopped working", hook_removed: "Windows removed the keyboard lock",
  unsupported_platform: "not a Windows laptop", not_responding: "the exam app stopped responding",
};
function lockdownDetail(details: Record<string, FindingDetailValue>) {
  const n = (key: string) => typeof details[key] === "number" ? details[key] as number : 0;
  const keys = list(details.keys).map((k) => LOCKDOWN_KEYS[k]).filter(Boolean);
  return [n("attempts") ? `${plain(n("attempts"), "shortcut")} blocked${keys.length ? ` (${keys.join(", ")})` : ""}` : "",
    n("returns") ? `another app brought forward ${plain(n("returns"), "time")}, exam window brought back` : "",
    n("virtual_desktop") ? `switched to another virtual desktop ${plain(n("virtual_desktop"), "time")}, exam window moved there` : "",
    n("secure_desktop") ? `Ctrl+Alt+Del or lock screen ${plain(n("secure_desktop"), "time")}` : ""].filter(Boolean).join("; ");
}
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/**
 * A finding's details as one plain sentence fragment (no JSON): "2 displays", "Running: anydesk.exe",
 * "overlay.exe: Notes". Empty when there is nothing to add to the label.
 */
export function describeFindingDetails(type: string, details: Record<string, FindingDetailValue> = {}, stream?: string,
  /** For counts that keep growing (frequent, whole-exam leaves): "so far" on an open flag, "by then" in the timeline (#136). */
  tense: "so_far" | "by_then" | "" = ""): string {
  const asOf = tense === "so_far" ? " so far" : tense === "by_then" ? " by then" : "";
  // #139: these flags are dated when their threshold was crossed; the first leave behind them is a detail.
  const firstAt = typeof details.first_at === "number" ? `, the first at ${clock(details.first_at)}` : "";
  switch (type) {
    case "MULTI_MONITOR": return typeof details.monitors === "number" ? `${details.monitors} displays connected` : "";
    case "REMOTE_CONTROL": return [details.remote_session === true ? "remote desktop session" : "", list(details.tools).length ? `running: ${list(details.tools).join(", ")}` : ""]
      .filter(Boolean).join("; ");
    case "VIRTUAL_CAMERA": return list(details.cameras).length ? `camera devices: ${list(details.cameras).join(", ")}` : "";
    case "HIDDEN_OVERLAY": return list(details.windows).length ? `windows: ${list(details.windows).join("; ")}` : "";
    case "EXAM_WINDOW_LEFT":
      if (details.reason === "frequent") {
        return `left ${plain(Number(details.leaves || 0), "time")} within 5 minutes${asOf}${firstAt}${typeof details.away_s === "number" ? `, ${formatDuration(details.away_s * 1000)} away in total` : ""}`;
      }
      if (singleLongLeave(details)) {
        return [typeof details.away_s === "number" ? `${formatDuration(details.away_s * 1000)} away during the exam${asOf}` : `away during the exam${asOf}`,
          details.leaves === 1 ? "in one leave" : ""].filter(Boolean).join(", ");
      }
      if (details.reason === "cumulative") {
        return `left ${plain(Number(details.leaves || 0), "time")} during the exam${asOf}${firstAt}${typeof details.away_s === "number" ? `, ${formatDuration(details.away_s * 1000)} away in total` : ""}`;
      }
      if (details.reason === "brief" && typeof details.leaves === "number" && details.leaves > 1) {
        // Several short leaves (a batch from the page, or same-cause flags collapsed): one count, one total.
        return [`${details.leaves} short leaves`, typeof details.away_ms === "number" ? `${formatDuration(details.away_ms)} away in total` : "", "each back within 5 s"]
          .filter(Boolean).join(", ");
      }
      {
        // The headline already names a single way of leaving (windowLabel).
        const how = list(details.how);
        const named = how.length === 1 && WINDOW_LABELS[how[0]] && details.reason !== "frequent" && details.reason !== "cumulative";
        return [named ? "" : how.map((h) => WINDOW_HOW[h] ?? "left the exam page").join(" and "),
          details.reason === "brief" ? "back within 5 s" : ""].filter(Boolean).join(", ");
      }
    case "CLIPBOARD_ATTEMPT": return typeof details.attempts === "number" ? plain(details.attempts, "attempt") : "";
    case "HINTS_UNAVAILABLE": return HINT_GAPS[String(details.reason)] ?? "";
    case "NETWORK_LOCK_OFF": case "NETWORK_LOCK_TAMPERED": case "NETWORK_LOCK_UNAVAILABLE":
      return [details.state && LOCK_STATES[String(details.state)] ? LOCK_STATES[String(details.state)] : "",
        details.reason !== undefined ? LOCK_REASONS[String(details.reason)] ?? "" : ""].filter(Boolean).join(": ");
    case "NOT_ON_HOTSPOT": return HOTSPOT_REASONS[String(details.reason)] ?? "";
    case "HOTSPOT_EXTRA_DEVICES": return typeof details.devices === "number" ? `${plain(details.devices, "other device")} seen on the hotspot` : "";
    case "NETWORK_DATA_SPIKE": return [typeof details.tx_kbps === "number" ? `sending ${mbps(details.tx_kbps)}` : "",
      typeof details.rx_kbps === "number" ? `receiving ${mbps(details.rx_kbps)}` : ""].filter(Boolean).join(", ");
    case "HINTS_INCONSISTENT": return list(details.fields).length ? `about ${list(details.fields).map((f) => HINT_FIELDS[f] ?? "another value").join(", ")}` : "";
    case "STREAM_LOST": return [STREAMS[String(details.stream)] ?? "", STREAM_LOSS[String(details.reason)] ?? ""].filter(Boolean).join(", ")
      + (details.reason === "intermittent" && typeof details.losses === "number" ? ` (${details.losses} ${details.losses === 1 ? "loss" : "losses"} in 5 minutes)` : "");
    case "LOCKDOWN_ATTEMPT": return lockdownDetail(details);
    case "LOCKDOWN_UNAVAILABLE": return LOCKDOWN_UNAVAILABLE[String(details.reason)] ?? "";
    case "APPS_LEFT_OPEN": return list(details.apps).length ? `still open: ${list(details.apps).join(", ")}` : "";
    case "UNSIGNED_APP": return list(details.apps).join("; ");
    case "BLOCKED_APP": return [list(details.apps).join(", "), list(details.connected).length ? `online: ${list(details.connected).join(", ")}` : ""].filter(Boolean).join("; ");
    case "SCRIPT_ENGINE": return list(details.engines).join(", ");
    case "AUDIO_DEVICE": case "CAPTURE_DEVICE": case "USB_STORAGE": return list(details.devices).join(", ");
    case "CONSENT_WITHDRAWN": return [CAPABILITIES[String(details.capability)] ?? "", details.device === "phone" ? "on the phone" : ""].filter(Boolean).join(" ");
    // The label is the sentence (findingLabel); the details add the worker's quality facts (#136).
    case "STREAM_STALLED": return stallQuality(details, stream);
    case "PHONE_VIEW_CHANGED": return typeof details.changed_share === "number"
      ? `away from it ${Math.round(Math.min(1, Math.max(0, details.changed_share)) * 100)}% of the last 2 minutes` : "";
    case "PHONE_LOST": return typeof details.silent_s === "number" ? `no contact for ${formatDuration(details.silent_s * 1000)}` : "";
    case "PHONE_MOVED": return details.reason === "motion"
      ? `carried or shaken${typeof details.motion === "number" ? ` (${details.motion} m/s²)` : ""}`
      : typeof details.tilt_deg === "number" ? `turned ${details.tilt_deg}° from where it lay at the start` : "";
    case "PHONE_TO_EAR": return typeof details.tilt_deg === "number" ? `something close to the screen with the phone raised ${details.tilt_deg}°` : "";
    case "PHONE_COVERED": return details.camera_dark === true ? `dark and covered, and its camera shows nothing` : "";
    case "MAGNETIC_ANOMALY": return typeof details.change_ut === "number" ? `magnetic field changed by ${details.change_ut} µT` : "";
    case "PHONE_SENSORS_UNAVAILABLE": return SENSOR_GAPS[String(details.reason)] ?? "";
    case "LOOKING_AWAY_PATTERN": return details.direction
      ? `${Number(details.excursions || 0)} times ${LOOK_DIRECTIONS[String(details.direction)] || String(details.direction)} within 2 minutes${details.cue === "eyes" ? ", with the eyes only" : ""}` : "";
    case "GLANCE_TARGET_PATTERN": return details.direction
      ? `${Number(details.glances || 0)} glances ${LOOK_DIRECTIONS[String(details.direction)] || String(details.direction)} at the same spot${typeof details.span_s === "number" ? ` over ${formatDuration(details.span_s * 1000)}` : ""}` : "";
    case "SPEECH_NOT_CANDIDATE": return typeof details.speech_ms === "number" ? `${formatDuration(details.speech_ms)} of speech in 10 s, lips still in ${Number(details.samples || 0)} frames` : "";
    case "EXTRA_SCREEN": return typeof details.screens === "number" ? `${details.screens} extra ${details.screens === 1 ? "screen" : "screens"}` : "";
    default: return "";
  }
}

/**
 * The open media-outage alarm, if any (#152 F3): live video stopped for most candidates at once and
 * their streams are not flagged one by one, so staff must watch directly.
 */
export function activeMediaOutage(items: readonly Pick<QueueItem, "kind" | "status" | "alarm">[] | undefined) {
  return (items ?? []).find((item) => item.kind === "system" && item.status === "open" && item.alarm?.kind === "media_outage" && item.alarm.recovered_at == null);
}

/** The banner text for an open media-outage alarm (#152 F3), its duration worded at view time. */
export function mediaAlarmText(since: number, now: number): string {
  return `Live video stopped for most candidates at once ${formatDuration(Math.max(0, now - since))} ago, a media server problem. Their lost streams are not flagged one by one: watch candidates directly until it is back.`;
}

/** The exam-wide alarm shown when the automatic checks stop (server: signals.ts). */
export function aiAlarmText(silentS?: number): string {
  const since = silentS ? ` for ${formatDuration(silentS * 1000)}` : "";
  return `Automatic checks have not run${since}. Nothing new will be flagged until they are back: watch candidates directly.`;
}

/** The exam-wide notice while the automatic checks are behind (#154; server: signals.ts). */
export function aiBehindText(status: AiWorkerStatus, now: number): string {
  const since = status.since != null ? ` (for ${formatDuration(Math.max(0, now - status.since))})` : "";
  return `Automatic checks are behind${since}. They still run, but flags may come late and some may be missed: watch candidates directly until this clears.`;
}

/** Durations the server wrote into older reason text ("(6094 s, ongoing)"): removed, the console words them from data. */
const LEGACY_DURATION = / \(\d+ s(?:, ongoing)?\)/g;

/**
 * The sentence under an item's name, worded now from the item's facts so durations never go stale.
 * Null when the item's flags (listed under it) already say everything.
 */
export function itemSummary(item: Pick<QueueItem, "kind" | "reason" | "findings" | "alarm" | "review" | "types">, now: number): string | null {
  if (item.alarm?.kind === "worker_silent") {
    const { since, recovered_at: back } = item.alarm;
    return back != null
      ? `Automatic checks are running again after ${formatDuration(back - since)} without them (from ${clock(since)}). Review what happened meanwhile, then acknowledge.`
      : `Automatic checks have not run for ${formatDuration(now - since)} (since ${clock(since)}). Watch candidates directly until this clears.`;
  }
  if (item.alarm?.kind === "worker_behind") {
    const { since, recovered_at: back } = item.alarm;
    return back != null
      ? `Automatic checks caught up after ${formatDuration(back - since)} behind (from ${clock(since)}). Review what happened meanwhile, then acknowledge.`
      : `Automatic checks have been behind for ${formatDuration(now - since)} (since ${clock(since)}): flags may come late and some may be missed. Watch candidates directly until this clears.`;
  }
  if (item.alarm?.kind === "media_outage") {
    const { since, recovered_at: back, ended } = item.alarm;
    if (back != null && ended === "capped") {
      return `Live video has not come back after ${formatDuration(back - since)} (from ${clock(since)}); streams still lost are now flagged one by one. The media server may still be down: keep watching candidates directly, then acknowledge.`;
    }
    return back != null
      ? `Live video is back after ${formatDuration(back - since)} (from ${clock(since)}). Review what happened meanwhile, then acknowledge. Anyone whose video is still missing is flagged on their own.`
      : `Live video stopped for most candidates at once ${formatDuration(now - since)} ago (since ${clock(since)}), a media server problem. Their streams are not flagged one by one: watch candidates directly until it is back.`;
  }
  if (item.types.includes("CLOCK_HOLD_REVIEW")) {
    const facts = clockFacts(item);
    const parts: string[] = [];
    if (facts.pastCap) {
      const limit = facts.capMs != null ? `the ${formatDuration(facts.capMs)} time-back limit` : "the time-back limit";
      const since = facts.pausedSince != null ? ` since ${clock(facts.pausedSince)}` : "";
      parts.push(facts.supervision
        ? `Live supervision lost${since}, past ${limit}: the paper stays locked, the candidate is not submitted automatically and no more time is added back. Restore supervision on the live desk, or end the exam.`
        : `Paused${since}, past ${limit}: the paper stays locked and no more time is added back. Resume or end the exam.`);
    }
    if (facts.offline || facts.interrupted) {
      const spans = [
        facts.offline ? `offline${facts.offlineMs ? ` for at least ${formatDuration(facts.offlineMs)}` : ""}` : "",
        facts.interrupted ? `reported itself interrupted${facts.interruptedMs ? ` for at least ${formatDuration(facts.interruptedMs)}` : ""}` : "",
      ].filter(Boolean);
      parts.push(`Laptop ${spans.join(" and ")} with no wider outage: the time is added back only if you approve it.`);
    }
    return parts.join(" ") || item.reason;
  }
  if (item.findings?.length) return null;
  return item.reason.replace(LEGACY_DURATION, "") || null;
}

/**
 * What a clock-hold item asks for: approving offline or interrupted time (#121), deciding a hold past
 * the cap (a staff pause, or lost supervision, #121), or both.
 */
export function clockFacts(item: Pick<QueueItem, "reason" | "review">) {
  const review = item.review;
  // Items raised before the server sent facts are recognised by their wording.
  const pastCap = review ? review.paused_since != null || review.cap_ms != null : /time-back limit/i.test(item.reason);
  const interrupted = review ? review.interrupted_ms != null : !pastCap && /interrupt/i.test(item.reason);
  const offline = review ? review.offline_ms != null : !pastCap && (!interrupted || /offline/i.test(item.reason));
  const supervision = review ? review.hold_reason === "supervision_lost" : pastCap && /supervision/i.test(item.reason);
  return {
    pastCap, offline, interrupted, supervision, offlineMs: review?.offline_ms ?? null, interruptedMs: review?.interrupted_ms ?? null,
    pausedSince: review?.paused_since ?? null, capMs: review?.cap_ms ?? null,
  };
}

const SOURCES: Record<string, string> ={ laptop: "reported by the candidate's laptop", exam_page: "reported by the exam page", phone: "from the phone's sensors" };

/** One line per flag for the queue: label, details, how long, and who reported it. */
export function describeFinding(finding: QueueFinding & { repeats?: number; overExamTotal?: boolean }, now: number): string {
  const label = findingLabel(finding.type, finding.details, finding.stream);
  // Open flags have no end (null, or omitted by older servers): they are ongoing.
  const open = finding.ended_at == null;
  const detail = describeFindingDetails(finding.type, finding.details, finding.stream, open ? "so_far" : "");
  const ms = (open ? now : finding.ended_at!) - finding.started_at;
  const length = ms >= 2000 ? formatDuration(ms) : "";
  // Whole-exam totals stay open until the exam ends, and short leaves are many periods: their own counts say it (#136).
  const counted = finding.type === "EXAM_WINDOW_LEFT" && (finding.details?.reason === "cumulative" || finding.details?.reason === "brief");
  const span = counted ? "" : open ? (length ? `ongoing for ${length}` : "ongoing") : length ? `for ${length}` : "";
  // A frequent-leaving flag counts leaves in its details; its repeats are separate bursts, not more leaves (#136).
  const bursts = finding.type === "EXAM_WINDOW_LEFT" && finding.details?.reason === "frequent";
  const repeats = finding.repeats && finding.repeats > 1 ? bursts ? `${finding.repeats} separate bursts, the latest shown` : `${finding.repeats} times` : "";
  // #139: the whole-exam total reached by this one leave, merged into it (collapseFindings).
  const total = finding.overExamTotal ? "over the exam's limit for time away" : "";
  return [detail ? `${label}: ${detail}` : label, span, total, repeats, SOURCES[finding.source] ?? ""].filter(Boolean).join(" · ");
}

/** What makes two flags the same cause: the type and the stream, and for a stall also its reason (#134). */
function causeKey(finding: QueueFinding): string {
  const details = finding.details ?? {};
  const stream = String(details.stream ?? finding.stream ?? details.view ?? "");
  const variant = finding.type === "STREAM_STALLED" ? String(details.reason ?? "")
    : finding.type === "IDENTITY_MISMATCH" ? String(details.main_face ?? "") : finding.type === "CONSENT_WITHDRAWN" ? String(details.capability ?? "")
    // #136: short leaves, repeated leaving and whole-exam totals are different causes, each with its own count.
    : finding.type === "EXAM_WINDOW_LEFT" ? [String(details.reason ?? ""), list(details.how).join("+")].join("/") : "";
  return [finding.type, stream, variant, finding.source].join("|");
}

/**
 * One line per cause (#134): repeated flags of the same type on the same stream collapse into one,
 * spanning the first start to the last end (ongoing if any is still open), worded from the open one
 * (else the longest), with how many times it was reported. Order follows each cause's first flag.
 */
export function collapseFindings(findings: readonly QueueFinding[], now: number): Array<QueueFinding & { repeats: number; overExamTotal?: boolean }> {
  return mergeSingleLeaveTotal(collapseCauses(findings, now));
}

/** An ongoing leave from the exam page, worded by how it was left (no frequent, whole-exam or brief reason). */
const ongoingLeave = (f: QueueFinding) => f.type === "EXAM_WINDOW_LEFT" && f.ended_at == null && f.details?.reason === undefined;

/**
 * One ongoing leave is one line (#139): a whole-exam total reached by that single leave (`leaves` under
 * two) is not listed again beside it; the leave's line says it went over the limit. Only the leave the
 * total began with (#140: its `first_at` is that leave's start): a stale total never marks a later leave.
 * #141 J9-3: a leave paused under its grace starts its episode at the resume; it carries its first live
 * start as `left_at`, and that is what the total's `first_at` names.
 */
const leaveStart = (f: QueueFinding) => typeof f.details?.left_at === "number" ? f.details.left_at : f.started_at;
function mergeSingleLeaveTotal<T extends QueueFinding & { repeats: number }>(lines: T[]): Array<T & { overExamTotal?: boolean }> {
  const total = lines.find((f) => f.type === "EXAM_WINDOW_LEFT" && f.ended_at == null && singleLongLeave(f.details ?? {}));
  const first = total?.details?.first_at;
  const leave = typeof first === "number" ? lines.find((f) => ongoingLeave(f) && leaveStart(f) === first) : undefined;
  if (!total || !leave) return lines;
  return lines.filter((f) => f !== total).map((f) => f === leave ? { ...f, overExamTotal: true } : f);
}

function collapseCauses(findings: readonly QueueFinding[], now: number): Array<QueueFinding & { repeats: number }> {
  const groups = new Map<string, QueueFinding[]>();
  for (const finding of findings) {
    const key = causeKey(finding);
    const group = groups.get(key);
    if (group) group.push(finding); else groups.set(key, [finding]);
  }
  return [...groups.values()].map((group) => {
    const length = (f: QueueFinding) => (f.ended_at ?? now) - f.started_at;
    // Bursts of frequent leaving: the latest burst leads (its counts are the newest, #136).
    const latestFirst = group[0].type === "EXAM_WINDOW_LEFT" && group[0].details?.reason === "frequent";
    const lead = [...group].sort((a, b) => Number(b.ended_at == null) - Number(a.ended_at == null)
      || (latestFirst ? b.started_at - a.started_at : length(b) - length(a)))[0];
    const open = group.some((f) => f.ended_at == null);
    const merged = { ...lead, started_at: Math.min(...group.map((f) => f.started_at)), ended_at: open ? null : Math.max(...group.map((f) => f.ended_at!)), repeats: group.length };
    if (lead.type === "EXAM_WINDOW_LEFT" && lead.details?.reason === "brief") {
      // Short leaves add up into one count (a page batch carries several, #136), not "N times" of something else.
      const leaves = group.reduce((n, f) => n + (typeof f.details?.leaves === "number" ? f.details.leaves : 1), 0);
      const timed = group.every((f) => typeof f.details?.away_ms === "number");
      const details: Record<string, FindingDetailValue> = { ...lead.details, leaves };
      if (timed) details.away_ms = group.reduce((n, f) => n + Number(f.details!.away_ms), 0); else delete details.away_ms;
      return { ...merged, details, repeats: 1 };
    }
    return merged;
  });
}

/**
 * A short headline for an item (#134), for the wall tile and the alert list: the latest open flag's
 * label (else the latest flag's), or what the item asks for. Chosen from the queue's own lines
 * (collapseFindings, #140): a whole-exam total merged into its leave's line never leads.
 */
export function itemHeadline(item: Pick<QueueItem, "kind" | "types" | "findings" | "alarm" | "review" | "reason">, now = Date.now()): string {
  if (item.kind === "system") {
    const back = item.alarm?.recovered_at != null;
    if (item.alarm?.kind === "media_outage") return back ? "Live video was lost" : "Live video lost";
    if (item.alarm?.kind === "worker_behind") return back ? "Automatic checks were behind" : "Automatic checks behind";
    return back ? "Automatic checks were stopped" : "Automatic checks stopped";
  }
  if (item.types.includes("CLOCK_HOLD_REVIEW")) return clockFacts(item).pastCap ? "Paused past the time-back limit" : "Time waiting for your approval";
  // Code similarity (question types): a reason to compare two answers in Results, never a finding.
  if (item.types.includes("CODE_SIMILARITY")) return "Code very similar to another candidate's";
  if (item.kind === "spot_check") return "Random spot check";
  const findings = item.findings ?? [];
  // Each line ranks by its newest flag (a line spans its cause's first start).
  const newest = new Map<string, number>();
  for (const f of findings) newest.set(causeKey(f), Math.max(newest.get(causeKey(f)) ?? -Infinity, f.started_at));
  const lines = collapseFindings(findings, now);
  const latest = [...lines].sort((a, b) => Number(b.ended_at == null) - Number(a.ended_at == null)
    || (newest.get(causeKey(b)) ?? b.started_at) - (newest.get(causeKey(a)) ?? a.started_at))[0];
  if (latest) return findingLabel(latest.type, latest.details, latest.stream);
  const type = item.types.find((t) => FINDING_LABELS[t]);
  return type ? FINDING_LABELS[type] : "Waiting in the queue";
}

/** How many open problems an item stands for: its causes still going on after collapsing, at least one (#134). */
export function problemCount(item: Pick<QueueItem, "findings">, now: number): number {
  return Math.max(1, collapseFindings(item.findings ?? [], now).filter((f) => f.ended_at == null).length);
}
export type QueueAction = "dismiss" | "warned" | "redo_placement" | "placement_accepted" | "paused" | "escalated";

/** Severity chip: label and the status tone used by `.status-*`. */
export function severityChip(item: Pick<QueueItem, "severity" | "kind" | "escalated">): { label: string; tone: "bad" | "warning" | "info" } {
  if (item.escalated) return { label: "Escalated", tone: "bad" };
  if (item.kind === "spot_check") return { label: "Spot check", tone: "info" };
  if (item.kind === "system") return { label: "Whole exam", tone: "bad" };
  return item.severity === "high" ? { label: "High", tone: "bad" } : item.severity === "medium" ? { label: "Medium", tone: "warning" } : { label: "Low", tone: "info" };
}

export const ACTION_LABELS: Record<QueueAction, string> = {
  dismiss: "Dismissed", warned: "Candidate warned", redo_placement: "Asked to fix phone placement",
  placement_accepted: "New phone placement accepted", paused: "Exam paused", escalated: "Escalated to a lead invigilator",
};

export type ActionSpec = {
  action: QueueAction; button: string; title: string; description: string; confirm: string; busy: string;
  danger?: boolean; needsReason?: boolean; note?: boolean; message?: boolean; permission?: string;
  /** Exam-clock decision sent first (POST /sessions/:id/exam-clock, #118); the item is then resolved with `action`. */
  clock?: "approve_credit" | "deny_credit";
  /** Session command sent first (POST /sessions/:id/commands): resume or end a pause past the time-back limit. */
  command?: "EXAM_RESUME" | "EXAM_END";
  /** What the success notice says after the candidate's name. */
  done?: string;
};

/** What an invigilator can do with an item they are handling. Every action is confirmed first. */
/** Escalated items wait for a lead invigilator: only someone who can command sessions may take one (#111). */
export function canClaim(item: Pick<QueueItem, "escalated" | "claimed_by">, can: (permission: string) => boolean) {
  return can("queue.handle") && !item.claimed_by && (!item.escalated || can("session.command"));
}

export function actionsFor(item: Pick<QueueItem, "types" | "escalated"> & Partial<Pick<QueueItem, "kind" | "reason" | "review">>, can: (permission: string) => boolean): ActionSpec[] {
  if (item.kind === "system") {
    // About the whole exam: nobody to warn or pause. Acknowledge it, or hand it to a lead.
    return [
      { action: "dismiss", button: "Acknowledge", title: "Acknowledge this alarm?", description: "Use this once you have checked the exam. The item moves to Resolved.",
        confirm: "Acknowledge", busy: "Saving…", note: true },
      ...(!item.escalated ? [{ action: "escalated" as const, button: "Escalate", title: "Escalate to a lead invigilator?", description: "The item goes back to the top of the queue for a lead invigilator.",
        confirm: "Escalate", busy: "Escalating…", note: true }] : []),
    ];
  }
  if (item.types.includes("CLOCK_HOLD_REVIEW")) {
    // The exam clock waits on this decision (#118): every way out of the item is a clock decision, so
    // nothing here can leave the candidate's time stuck (no Dismiss, no Warn).
    const facts = clockFacts({ reason: item.reason ?? "", review: item.review });
    const out: ActionSpec[] = [];
    if (facts.pastCap) out.push(
      { action: "dismiss", command: "EXAM_RESUME", button: "Resume exam", title: "Resume this candidate's exam?",
        description: facts.supervision
          ? "Restore live supervision on the live desk first: the paper stays locked while nobody can watch the candidate. Once supervision is back, the paper reopens and the clock runs again. Time beyond the time-back limit is not added back. Say why you are resuming."
          : "The paper reopens and the clock runs again. Time paused beyond the time-back limit is not added back. Say why you are resuming.",
        confirm: "Resume exam", busy: "Resuming…", needsReason: true, permission: "session.command", done: "exam resumed" },
      { action: "dismiss", command: "EXAM_END", button: "End exam", title: "End this candidate's exam?",
        description: "The exam ends now and the answers saved so far are submitted. This can't be undone, and you need to have verified your identity recently. Say why.",
        confirm: "End exam", busy: "Ending…", needsReason: true, danger: true, permission: "exam.end", done: "exam ended" });
    if (facts.offline || facts.interrupted) {
      // One decision covers all of the laptop's unconfirmed time, offline and interrupted alike (server: decideClock).
      const what = facts.offline && facts.interrupted ? "offline or interrupted" : facts.interrupted ? "interrupted" : "offline";
      out.push(
        { action: "dismiss", clock: "approve_credit", button: "Add the time back", title: `Add the ${what} time back?`,
          description: `The time this laptop was ${what} is added to the candidate's deadline, within the exam's time-back limit. Say why it was a genuine ${facts.offline ? "outage" : "interruption"}.`,
          confirm: "Add time back", busy: "Saving…", needsReason: true, permission: "session.command", done: `${what} time added back` },
        { action: "dismiss", clock: "deny_credit", button: "Don't add time", title: "Keep the time as used?",
          description: `The ${what} time stays counted against the candidate. Say why.`, confirm: "Don't add time", busy: "Saving…", needsReason: true,
          permission: "session.command", done: `${what} time not added back` });
    }
    if (!item.escalated) out.push({ action: "escalated", button: "Escalate", title: "Escalate to a lead invigilator?",
      description: "The item goes back to the top of the queue for a lead invigilator to decide.", confirm: "Escalate", busy: "Escalating…", note: true });
    return out.filter((spec) => !spec.permission || can(spec.permission));
  }
  const out: ActionSpec[] = [
    { action: "dismiss", button: "Dismiss", title: "Dismiss this item?", description: "Nothing is sent to the candidate. Say what you saw so the decision can be reviewed later.",
      confirm: "Dismiss", busy: "Dismissing…", needsReason: true },
    { action: "warned", button: "Warn candidate", title: "Warn the candidate?", description: "Your message appears on the candidate's laptop. The laptop confirms when it is on screen.",
      confirm: "Send warning", busy: "Sending…", message: true, permission: "session.warn" },
  ];
  if (item.types.some((t) => t === "PHONE_VIEW_CHANGED" || t === "SCREEN_CODE_MISSING")) {
    out.push({ action: "redo_placement", button: "Ask to fix phone placement", title: "Ask the candidate to fix their phone?",
      description: "The candidate is asked to put the phone back so it shows their desk, hands and screen.", confirm: "Send request", busy: "Sending…", permission: "session.warn" });
  }
  if (item.types.includes("PHONE_VIEW_CHANGED")) {
    out.push({ action: "placement_accepted", button: "Accept new placement", title: "Accept the phone's new position?",
      description: "Use this when the new view still shows the desk, hands and screen. Later checks compare against this view.", confirm: "Accept placement", busy: "Saving…" });
  }
  out.push({ action: "paused", button: "Pause exam", title: "Pause this candidate's exam?", description: "The exam clock stops until someone resumes it from the live desk.",
    confirm: "Pause exam", busy: "Pausing…", danger: true, permission: "session.command" });
  if (!item.escalated) {
    out.push({ action: "escalated", button: "Escalate", title: "Escalate to a lead invigilator?", description: "The item goes back to the top of the queue for a lead invigilator to decide.",
      confirm: "Escalate", busy: "Escalating…", note: true });
  }
  return out.filter((spec) => !spec.permission || can(spec.permission));
}

/** "just now", "3 min ago", "1 h 5 min ago" relative to the server's clock. */
export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""} ago`;
}

const STREAM_NAMES: Record<string, string> = { "laptop:camera": "Webcam", "laptop:screen_share": "Screen", "laptop:microphone": "Microphone",
  "phone:camera": "Phone – desk view", "phone:front": "Phone – room view" };

/** Evidence pointers as plain text: "Phone – desk view 10:02:03–10:02:15". Duplicate streams are merged. */
export function describeEvidence(evidence: QueueEvidence[], format: (ms: number) => string = (ms) => new Date(ms).toLocaleTimeString()): string[] {
  const byStream = new Map<string, { from: number; to: number }>();
  for (const e of evidence) {
    const range = byStream.get(e.stream);
    byStream.set(e.stream, range ? { from: Math.min(range.from, e.from), to: Math.max(range.to, e.to) } : { from: e.from, to: e.to });
  }
  return [...byStream].map(([stream, range]) => `${STREAM_NAMES[stream] || "Stream"} ${format(range.from)}–${format(range.to)}`);
}

/** Risk at which the server queues a candidate (server/src/triage.ts thresholds.medium). */
export const FLAGGED_RISK = 4;

/** Flagged candidates first, highest risk first; everyone else keeps roster order. */
export function flaggedFirst<T extends { risk?: number }>(rows: T[]): T[] {
  const flagged = (row: T) => ((row.risk ?? 0) >= FLAGGED_RISK ? row.risk ?? 0 : 0);
  return rows.map((row, index) => ({ row, index })).sort((a, b) => flagged(b.row) - flagged(a.row) || a.index - b.index).map(({ row }) => row);
}

/** How a handled item reads in the Handled view: clock decisions are not "Dismissed". */
export function handledLabel(item: Pick<QueueItem, "action" | "types" | "kind">): string {
  if (item.types.includes("CLOCK_HOLD_REVIEW") && (item.action ?? "dismiss") === "dismiss") return "Clock decision recorded";
  if (item.kind === "system" && (item.action ?? "dismiss") === "dismiss") return "Acknowledged";
  return ACTION_LABELS[item.action ?? "dismiss"];
}
