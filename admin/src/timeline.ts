/**
 * The candidate page's timeline: server events and the laptop's own reports in one list, newest
 * first, each as a plain sentence (no key/value pairs, no JSON). Pure so it can be unit tested.
 */
import { stepName, describeReasons } from "./checks.ts";
import { formatDuration, statusLabel } from "./labels.ts";
import { describeFindingDetails, findingLabel, type FindingDetailValue } from "./queue.ts";

export type ServerEvent = { id: number; at: number; event_type: string; details?: Record<string, unknown> };
export type LaptopEvent = { seq: number; payload: Record<string, unknown> };
export type TimelineEntry = { key: string; at: number | null; title: string; text: string; source: "server" | "laptop"; event_type?: string;
  /** A link after the sentence, added by the page (the queue item an entry waits on, #134). */
  link?: { to: string; label: string } };

/** Open queue items a timeline can point at: one candidate's, with their kinds. */
type OpenItem = { id: string; session_id: string | null; types: string[]; status: string };

/**
 * #134: an automatic resume's interrupted time waits for an invigilator, so its entry links to the
 * candidate's open time-review item in the queue when there is one.
 */
export function linkTimeline(entries: TimelineEntry[], items: readonly OpenItem[] = [], sessionId: string, examId: string): TimelineEntry[] {
  const review = items.find((item) => item.status === "open" && item.session_id === sessionId && item.types.includes("CLOCK_HOLD_REVIEW"));
  if (!review) return entries;
  return entries.map((entry) => entry.event_type === "LAPTOP_AUTO_RESUMED"
    ? { ...entry, link: { to: `/exams/${examId}/queue#item-${review.id}`, label: "Review the interrupted time in the queue" } } : entry);
}

const SERVER_TITLES: Record<string, string> = {
  DISCONNECTED: "Laptop disconnected", RECONNECTED: "Laptop reconnected", PHONE_LOST: "Phone stopped responding",
  PHONE_RESTORED: "Phone responding again", PHONE_UNPAIRED: "Phone unpaired by the candidate",
  EXAM_CLOCK_STOPPED: "Exam clock stopped", EXAM_CLOCK_ADJUSTED: "Exam time added back",
  STREAM_LOST: "Live stream stopped", STREAM_RESTORED: "Live stream restored",
  AI_FLAG: "Automatic flag", PLACEMENT_ACCEPTED: "Phone placement accepted", LAPTOP_AUTO_RESUMED: "Exam resumed automatically",
  CHECK_STARTED: "Check started", CHECK_SUBMITTED: "Check sent", CHECK_PASSED: "Check passed", CHECK_NEEDS_REVIEW: "Check needs review",
  CHECK_FAILED: "Check not passed", CHECK_APPROVED: "Check approved", CHECK_REDO: "Asked to redo a check", CHECK_CANCELLED: "Check left before it finished",
};
const STREAMS: Record<string, string> = { "laptop:camera": "Webcam", "laptop:screen_share": "Screen share", "laptop:microphone": "Microphone",
  "phone:camera": "Phone – desk view", "phone:front": "Phone – room view" };
const CLOCK_REASONS: Record<string, string> = {
  paused_by_staff: "paused by staff", device_offline: "laptop offline", device_interrupted: "laptop interrupted", server_unavailable: "exam service unavailable",
  supervision_lost: "live supervision lost", phone_lost: "phone not connected", rescan_required: "room scan needed again",
};
const SOURCES: Record<string, string> = { laptop: " Reported by the candidate's laptop.", exam_page: " Reported by the exam page.", phone: " From the phone's sensors." };
const ms = (value: unknown) => formatDuration(Number(value || 0));

/** A server event as one sentence. */
export function describeServerEvent(event: ServerEvent): string {
  const d = event.details || {};
  switch (event.event_type) {
    case "EXAM_CLOCK_ADJUSTED": return `${ms(d.credited_ms)} added back (${CLOCK_REASONS[String(d.reason)] || "interruption"})${d.cap_reached ? ". The time-back limit was reached." : "."}`;
    case "EXAM_CLOCK_STOPPED": return `Clock stopped: ${CLOCK_REASONS[String(d.reason)] || "interruption"}.`;
    case "STREAM_LOST": return `${STREAMS[String(d.stream)] || "A stream"} stopped${d.reason === "participant_left" ? " (the device left the media room)" : ""}.`;
    case "STREAM_RESTORED": return `${STREAMS[String(d.stream)] || "A stream"} back after ${ms(d.lost_ms)}.`;
    case "PHONE_LOST": return `No contact from the phone for ${ms(d.silent_ms)}.`;
    // #127: a clean reconnect (same laptop, its records all received, nothing else wrong) resumes without an invigilator.
    // #134: the interrupted time is not added back by the resume; it waits for an invigilator in the queue.
    case "LAPTOP_AUTO_RESUMED": return `The laptop reconnected cleanly and the exam resumed without an invigilator. The ${ms(d.degraded_ms)} it was interrupted is added back only if an invigilator approves it in the queue.`;
    case "AI_FLAG": {
      // The phone's room view (back camera, #115) reports its flags with details.view = room.
      const flagDetails = (d.details || {}) as Record<string, FindingDetailValue>;
      const stream = typeof d.stream === "string" ? d.stream : undefined;
      // findingLabel adds "(Phone – room view)" itself, so the queue and the timeline agree (#145).
      const label = findingLabel(String(d.type), flagDetails, stream);
      // Counts that keep growing are as of this entry ("by then"): the queue shows them now ("so far", #136).
      // The server dates these flags when their threshold was crossed, with the first leave as a detail (#139).
      const detail = describeFindingDetails(String(d.type), flagDetails, stream, "by_then");
      const from = SOURCES[String(d.source)] ?? "";
      if ((d.type === "LOOKING_AWAY_PATTERN" || d.type === "GLANCE_TARGET_PATTERN") && detail) return `${label}: ${detail}.`;
      const name = detail ? `${label} (${detail})` : label;
      return (d.phase === "end" ? `${name}: ended after ${ms(d.duration_ms)}.` : d.phase === "instant" ? `${name}.` : `${name}: started.`) + from;
    }
  }
  if (event.event_type.startsWith("CHECK_")) {
    const reasons = describeReasons(Array.isArray(d.reasons) ? d.reasons.map(String) : []);
    return `${stepName(String(d.step))}, attempt ${Number(d.attempt || 1)}${reasons.length ? `: ${reasons.join(", ")}` : ""}.`;
  }
  return "";
}

const CAPABILITIES: Record<string, string> = { camera: "the webcam", screen: "screen sharing", microphone: "the microphone", workspace: "the laptop checks",
  connection: "the connection to the exam service", beacon: "the audio check" };
const UNAVAILABLE_REASONS: Record<string, string> = { camera_start_failed: "the camera could not start", no_audio_output: "no speaker or headphones found" };
const list = (value: unknown) => Array.isArray(value) ? value.map(String).filter(Boolean) : [];
const names = (values: string[]) => values.length > 1 ? `${values.slice(0, -1).join(", ")} and ${values[values.length - 1]}` : values[0] ?? "";

/** What the laptop's own checks reported, as one sentence. */
export function describeIntegrity(hints: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof hints.monitor_count === "number" && hints.monitor_count > 1) parts.push(`${hints.monitor_count} displays connected`);
  if (hints.remote_session === true) parts.push("a remote desktop session");
  if (list(hints.remote_tools).length) parts.push(`remote-access apps running (${names(list(hints.remote_tools))})`);
  if (hints.hypervisor === true) parts.push("a virtual machine");
  if (list(hints.virtual_cameras).length) parts.push(`a virtual camera (${names(list(hints.virtual_cameras))})`);
  if (list(hints.capture_excluded_windows).length) parts.push(`windows hidden from screen capture (${names(list(hints.capture_excluded_windows))})`);
  if (!parts.length) return list(hints.errors).length ? "Some laptop checks could not run." : "Nothing unusual: one display, no remote access, no virtual camera.";
  return `Found ${names(parts)}.`;
}

/** The laptop's internet block (NETWORK_LOCK events, server/src/network.ts). */
const NETWORK_LOCK_STATES: Record<string, string> = {
  ready: "The laptop can block other internet access.",
  engaged: "Other internet access on the laptop is blocked.",
  released: "The laptop's internet block was lifted.",
  failed: "The laptop could not block other internet access.",
  tampered: "The laptop's internet block was removed.",
  unavailable: "This laptop cannot block other internet access.",
};
const NETWORK_LOCK_REASONS: Record<string, string> = {
  pause: "the exam was paused", end: "the exam ended", kick: "the candidate was removed", exit: "the app was closed", crash: "the app stopped unexpectedly",
  heartbeat_lost: "the exam app stopped responding", service_stopped: "the blocking service was stopped", filters_removed: "the block was removed from Windows",
  shutdown: "the laptop shut down", boot: "the laptop restarted", service_missing: "the blocking service is not installed", unsupported_os: "not supported on this computer",
  development: "development version", pipe_denied: "the app could not reach the blocking service",
};

/** A laptop report as a title and one sentence. Unknown reports get a plain title and no raw fields. */
export function describeLaptopEvent(payload: Record<string, unknown>): { title: string; text: string } {
  const type = String(payload.event_type || payload.type || "");
  switch (type) {
    case "CAMERA_OBSERVATION": {
      const faces = Number(payload.face_count);
      return { title: "Webcam check", text: !Number.isFinite(faces) ? "The laptop checked the webcam view." : faces === 0 ? "No face visible on the webcam."
        : faces === 1 ? "One face visible on the webcam." : `${faces} faces visible on the webcam.` };
    }
    case "OBSERVATION_UNAVAILABLE": {
      const what = CAPABILITIES[String(payload.capability)] || "an exam check";
      const why = UNAVAILABLE_REASONS[String(payload.reason)];
      return { title: "Laptop reported a problem", text: `The laptop could not use ${what}${why ? `: ${why}` : ""}.` };
    }
    case "INTEGRITY_HINT":
      return { title: "Laptop checks", text: describeIntegrity((payload.hints || {}) as Record<string, unknown>) };
    case "NETWORK_LOCK": {
      const why = NETWORK_LOCK_REASONS[String(payload.reason)];
      const text = NETWORK_LOCK_STATES[String(payload.state)] ?? "The laptop reported its internet block.";
      return { title: "Internet block", text: why ? `${text.replace(/\.$/, "")}: ${why}.` : text };
    }
    case "NETWORK_STATUS":
      if (payload.withheld) return { title: "Network check", text: "The laptop's network report was not kept." };
      return { title: "Network check", text: payload.wifi_connected !== true ? "The laptop is not on Wi-Fi."
        : `The laptop is on Wi-Fi${typeof payload.hotspot_peers === "number" ? `, ${payload.hotspot_peers === 0 ? "no other devices" : payload.hotspot_peers === 1 ? "1 other device" : `${payload.hotspot_peers} other devices`} on its network` : ""}.` };
    case "CONSENT_CHANGED":
      return { title: "Consent changed", text: `The candidate ${payload.granted === true ? "allowed" : "withdrew permission for"} ${CAPABILITIES[String(payload.capability)] || "a device"}.` };
    case "BEACON_PLAYED":
      return { title: "Audio check", text: payload.audible === false ? "The laptop played a quiet check tone." : "The laptop played an audio check tone." };
    default:
      return { title: type ? statusLabel(type) : "Laptop report", text: "The laptop sent a report." };
  }
}

/** Seconds (the agent's `observed_at`) or milliseconds since the epoch, else null. */
function laptopTime(payload: Record<string, unknown>): number | null {
  const value = Number(payload.observed_at ?? payload.at);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? Math.round(value * 1000) : value;
}

/** Both kinds of event, newest first. Laptop reports without a time keep their order after the rest. */
export function buildTimeline(server: readonly ServerEvent[] = [], laptop: readonly LaptopEvent[] = []): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    ...server.map((event) => ({ key: `server-${event.id}`, at: event.at, title: SERVER_TITLES[event.event_type] || statusLabel(event.event_type),
      text: describeServerEvent(event), source: "server" as const, event_type: event.event_type })),
    ...laptop.map((event) => ({ key: `laptop-${event.seq}`, at: laptopTime(event.payload), ...describeLaptopEvent(event.payload), source: "laptop" as const })),
  ];
  return entries.map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.at == null ? 1 : 0) - (b.entry.at == null ? 1 : 0) || (b.entry.at ?? 0) - (a.entry.at ?? 0) || b.index - a.index)
    .map(({ entry }) => entry);
}
