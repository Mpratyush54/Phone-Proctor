/** Plain-language explanations for the exam's live desk header (#120). Pure so it can be unit tested. */
import { formatDuration, nameList, plural, statusLabel } from "./labels.ts";
import { SLOT_LABELS } from "./livekit-view.ts";

/** Phone lockdown mode: the tile's words for each sensor state the server reports (phone_sensors.flags). */
const PHONE_SENSOR_LABELS: Record<string, string> = {
  moved: "Phone moved from its place", to_ear: "Phone held to the ear", covered: "Phone covered or put away",
  magnetic: "Phone senses a magnet or device nearby", unavailable: "Phone sensors not reporting",
};

/**
 * The live tile's lines for the phone's sensor state (server: signals.ts phoneSensorState), most
 * telling first. Unknown words from a newer server are left out rather than shown raw.
 */
export function phoneSensorObservations(state: unknown): { label: string; at?: number }[] {
  const value = state as { flags?: unknown; at?: unknown } | undefined;
  if (!value || !Array.isArray(value.flags)) return [];
  const at = typeof value.at === "number" ? value.at : undefined;
  return Object.keys(PHONE_SENSOR_LABELS).filter((flag) => (value.flags as unknown[]).includes(flag))
    .map((flag) => ({ label: PHONE_SENSOR_LABELS[flag], ...(at !== undefined ? { at } : {}) }));
}

/** "0 of 3 joined" when the roster size is known, else the joined count alone. */
export function joinedLabel(joined: number, roster?: number): string {
  if (roster == null) return plural(joined, "candidate");
  return `${joined.toLocaleString()} of ${roster.toLocaleString()} joined`;
}

/** A wall tile's footer status: an offline laptop says so first, with the last state it reported. */
export function seatState(seat: { state: string; connection?: string }): string {
  if (seat.connection && seat.connection !== "online") return `Laptop ${statusLabel(seat.connection).toLowerCase()} · last reported ${seat.state.toLowerCase()}`;
  return seat.state;
}

/** Header indicator text: the desk updates itself while pushed or polled; it isn't the exam's status. */
export function liveIndicatorLabel(state: "connecting" | "connected" | "reconnecting"): string {
  return state === "connected" ? "Updating live" : state === "connecting" ? "Connecting…" : "Reconnecting…";
}

export type DeskFacts = {
  /** Server exam status: DRAFT, OPEN or CLOSED. */
  examStatus?: string;
  /** Server readiness: Ready, Degraded, Incident or Blocked. */
  readiness?: string;
  joined: number;
  roster?: number;
  /** Candidates whose laptop reported BLOCKED before starting. */
  blocked: number;
  /** Candidates whose laptop is offline or interrupted, or who haven't opened the exam page. */
  unsettled: number;
  /** Who is offline, and whose exam is interrupted, so the sentence names them (roster order). */
  offlineNames?: string[];
  interruptedNames?: string[];
};

/** "Ana and Ben are offline. Cy's exam is interrupted." Empty when no names are known. */
export function whoIsUnsettled(offline: readonly string[] = [], interrupted: readonly string[] = []): string {
  const parts: string[] = [];
  if (offline.length) parts.push(`${nameList(offline)} ${offline.length === 1 ? "is" : "are"} offline.`);
  if (interrupted.length) parts.push(interrupted.length === 1 ? `${interrupted[0]}'s exam is interrupted.` : `Exams interrupted: ${nameList(interrupted)}.`);
  return parts.join(" ");
}

/** One sentence saying why the exam isn't ready, or null when it is. */
export function readinessReason(facts: DeskFacts): string | null {
  const status = (facts.examStatus || "").toUpperCase();
  if (status === "CLOSED") return "This exam is closed.";
  switch (facts.readiness) {
    case "Blocked":
      if (status === "DRAFT") return "Enrollment isn't open yet. Open enrollment in Exam setup so candidates can join.";
      if (facts.joined === 0) return facts.roster === 0
        ? "No candidates are on the roster. Import them in Exam setup."
        : "No candidate has joined yet. Candidates join from the installed app with their laptop token.";
      if (facts.blocked > 0) return `${plural(facts.blocked, "candidate is", "candidates are")} blocked before starting. Open a candidate to see why.`;
      return "Candidates can't start yet.";
    case "Degraded":
      if (facts.offlineNames?.length || facts.interruptedNames?.length) return whoIsUnsettled(facts.offlineNames, facts.interruptedNames);
      return facts.unsettled > 0
        ? `${plural(facts.unsettled, "candidate is", "candidates are")} offline, interrupted or not yet on the exam page.`
        : "Some candidates are offline, interrupted or not yet on the exam page.";
    case "Incident":
      return "A flag is open for at least one candidate. Review it from the queue.";
    default:
      return null;
  }
}

export type StartFacts = {
  connected: boolean;
  examStatus?: string;
  joined: number;
  ready: number;
  startable: number;
  liveRequired: boolean;
  /** Online laptops held back only because the phone the policy requires is not paired and connected. */
  phoneMissing?: number;
};

/** Why "Start ready candidates" is unavailable, or null when it can be used. */
export function startUnavailableReason(facts: StartFacts): string | null {
  if (facts.startable > 0 && facts.connected && (facts.examStatus || "").toUpperCase() === "OPEN") return null;
  if ((facts.examStatus || "").toUpperCase() === "DRAFT") return "Open enrollment before starting candidates.";
  if ((facts.examStatus || "").toUpperCase() === "CLOSED") return "This exam is closed.";
  if (!facts.connected) return "Waiting for the live desk to connect.";
  if (facts.joined === 0) return "No candidate has joined yet.";
  if (facts.liveRequired && facts.ready > 0) return "Start live viewing first.";
  if (facts.phoneMissing) return `Phone not paired for ${facts.phoneMissing === 1 ? "1 candidate" : `${facts.phoneMissing} candidates`}. They scan the code shown in the desktop app with the Phone Proctor app.`;
  return "No candidate is ready yet. A laptop is ready when it is online and its checks before the exam have passed.";
}

/** Why "Resume interrupted candidates" is unavailable, or null when it can be used. */
export function resumeUnavailableReason(facts: { connected: boolean; interrupted: number; recoverable: number }): string | null {
  if (facts.recoverable > 0 && facts.connected) return null;
  if (!facts.connected) return "Waiting for the live desk to connect.";
  if (facts.interrupted > 0) return "Start live viewing first.";
  return "No candidate's exam is interrupted.";
}

/** Why "Message all candidates" is unavailable, or null when it can be used. */
export function messageUnavailableReason(facts: { connected: boolean; active: number }): string | null {
  if (facts.active > 0 && facts.connected) return null;
  if (!facts.connected) return "Waiting for the live desk to connect.";
  return "No active candidates to message.";
}

/** What the candidate page says about one session (#134): the requested state, what the laptop reports, its connection. */
export type SessionFacts = { desired: string; observed: string; connectivity: string; pendingRequest: boolean };

/**
 * The notice under the candidate's status rail, or null when nothing needs saying (#134). A laptop that
 * reports itself interrupted (DEGRADED) is a problem on the laptop, not a request waiting to be
 * confirmed, so it says so and what to do; only a request actually in flight points at Requests.
 */
export function sessionNotice(facts: SessionFacts): { tone: "warning" | "info"; text: string } | null {
  const { desired, observed, connectivity, pendingRequest } = facts;
  if (desired === observed) return null;
  if (connectivity !== "online") return { tone: "warning", text: `The laptop is ${statusLabel(connectivity).toLowerCase()}. It applies the latest request once it reconnects.` };
  if (observed === "DEGRADED" && desired === "IN_EXAM") return pendingRequest
    ? { tone: "info", text: "The laptop reported a problem with its exam app. Your request to let the candidate continue is on its way; the status updates once the laptop confirms it." }
    : { tone: "warning", text: "The laptop reported a problem with its exam app, so the exam is interrupted. Check the timeline for what it reported, then let the candidate continue when the laptop is ready." };
  if (pendingRequest) return { tone: "info", text: "The laptop hasn't confirmed the latest request yet. See Requests below." };
  return { tone: "warning", text: `The laptop reports ${statusLabel(observed).toLowerCase()}, not ${statusLabel(desired).toLowerCase()}. Check the timeline for what it reported.` };
}

/**
 * Why the candidate page's primary exam control is unavailable, matching the status shown above it
 * (#134): an interrupted or paused exam is not "waiting for the candidate to join".
 */
export function controlUnavailableReason(action: string, facts: Pick<SessionFacts, "connectivity">): string {
  if (facts.connectivity !== "online") return "The laptop is offline. This becomes available once it reconnects.";
  if (action === "RECOVER") return "The laptop reported a problem. You can let the candidate continue once the laptop is back on the exam page with the webcam and screen shared.";
  if (action === "EXAM_RESUME") return "You can resume once the candidate's laptop has the exam page open and the webcam and screen shared.";
  return "Waiting for the candidate to join in the installed app and allow the required permissions.";
}

/** The live desk's phone snapshot state (server live-desk read). */
export type PhoneFeed = { state: "disabled" | "unavailable" | "not_paired" | "waiting" | "snapshot" | "stale"; url?: string; at?: number; stale_after_s?: number };
const PHONE_MESSAGES: Record<PhoneFeed["state"], string> = { disabled: "Disabled by policy", unavailable: "Unavailable", not_paired: "Phone unpaired",
  waiting: "Waiting for snapshot", snapshot: "Waiting for snapshot", stale: "Snapshot stale" };

/**
 * The phone's tile without live video: its latest snapshot is the desk view (front camera), so the tile
 * says "Phone – desk view" like the live one, and the snapshot's age goes through formatDuration (#145).
 */
export function phoneSnapshot(feed: PhoneFeed | undefined, now?: number): { image?: string; message: string; badge?: string; tone?: "attention"; label: string } {
  const label = SLOT_LABELS.phone;
  if ((feed?.state === "snapshot" || feed?.state === "stale") && feed.url) {
    const age = `${formatDuration(now != null && feed.at != null ? Math.max(0, now - feed.at) : 0)} ago`;
    return { label, image: feed.url, message: "Snapshot unavailable", badge: feed.state === "stale" ? `Stale · ${age}` : age, tone: feed.state === "stale" ? "attention" : undefined };
  }
  return { label, message: feed ? PHONE_MESSAGES[feed.state] : "Waiting for snapshot" };
}

/** A wall tile's text while its candidate is not being shown live (#145: interrupted and blocked say so). */
export function seatPlaceholder(row: Record<string, unknown>, view: { canWatch: boolean; watching: boolean; index: number; limit?: number }): string {
  if (!view.canWatch) return "Invigilator access required";
  if (!view.watching) return "Viewing off";
  if (view.index >= (view.limit ?? 100)) return "Outside live coverage";
  if (row.connectivity !== "online") return "Offline";
  if (row.desired === "PAUSED" || row.lifecycle === "PAUSED") return "Paused";
  if (row.desired === "ENDED" || row.lifecycle === "ENDED") return "Session ended";
  if (row.lifecycle === "DEGRADED") return statusLabel("DEGRADED");
  if (row.lifecycle === "BLOCKED") return statusLabel("BLOCKED");
  return "Waiting for session";
}
