/** Plain-language explanations for the exam's live desk header (#120). Pure so it can be unit tested. */
import { plural } from "./labels.ts";

/** "0 of 3 joined" when the roster size is known, else the joined count alone. */
export function joinedLabel(joined: number, roster?: number): string {
  if (roster == null) return plural(joined, "candidate");
  return `${joined.toLocaleString()} of ${roster.toLocaleString()} joined`;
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
};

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
      return facts.unsettled > 0
        ? `${plural(facts.unsettled, "candidate is", "candidates are")} offline, interrupted or not yet on the exam page.`
        : "Some candidates are offline, interrupted or not yet on the exam page.";
    case "Incident":
      return "A finding is open for at least one candidate. Review it from the queue.";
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
};

/** Why "Start ready candidates" is unavailable, or null when it can be used. */
export function startUnavailableReason(facts: StartFacts): string | null {
  if (facts.startable > 0 && facts.connected && (facts.examStatus || "").toUpperCase() === "OPEN") return null;
  if ((facts.examStatus || "").toUpperCase() === "DRAFT") return "Open enrollment before starting candidates.";
  if ((facts.examStatus || "").toUpperCase() === "CLOSED") return "This exam is closed.";
  if (!facts.connected) return "Waiting for the live desk to connect.";
  if (facts.joined === 0) return "No candidate has joined yet.";
  if (facts.liveRequired && facts.ready > 0) return "Start live viewing first.";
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
