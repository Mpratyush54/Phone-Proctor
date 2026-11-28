/** Invigilator queue: wording and rules shared by the Queue page (server: server/src/triage.ts). */

export type QueueEvidence = { track_sid: string; stream: string; from: number; to: number };
export type QueueItem = {
  id: string; session_id: string; display_name: string; kind: "alert" | "spot_check"; severity: "high" | "medium" | "low";
  reason: string; types: string[]; evidence: QueueEvidence[]; risk: number; status: "open" | "resolved"; escalated: boolean;
  created_at: number; updated_at: number; claimed_by: string | null; claimed_by_me: boolean; claim_until: number | null;
  lifecycle?: string; resolved_by?: string; resolved_at?: number; action?: QueueAction; note?: string;
};
export type QueueList = { exam_id: string; server_time: number; items: QueueItem[]; total: number };
export type QueueAction = "dismiss" | "warned" | "redo_placement" | "placement_accepted" | "paused" | "escalated";

/** Severity chip: label and the status tone used by `.status-*`. */
export function severityChip(item: Pick<QueueItem, "severity" | "kind" | "escalated">): { label: string; tone: "bad" | "warning" | "info" } {
  if (item.escalated) return { label: "Escalated", tone: "bad" };
  if (item.kind === "spot_check") return { label: "Spot check", tone: "info" };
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
};

/** What an invigilator can do with an item they are handling. Every action is confirmed first. */
/** Escalated items wait for a lead invigilator: only someone who can command sessions may take one (#111). */
export function canClaim(item: Pick<QueueItem, "escalated" | "claimed_by">, can: (permission: string) => boolean) {
  return can("queue.handle") && !item.claimed_by && (!item.escalated || can("session.command"));
}

export function actionsFor(item: Pick<QueueItem, "types" | "escalated">, can: (permission: string) => boolean): ActionSpec[] {
  const out: ActionSpec[] = [
    { action: "dismiss", button: "Dismiss", title: "Dismiss this item?", description: "Nothing is sent to the candidate. Say what you saw so the decision can be reviewed later.",
      confirm: "Dismiss", busy: "Dismissing…", needsReason: true },
    { action: "warned", button: "Warn candidate", title: "Warn the candidate?", description: "Your message appears on the candidate's laptop. The laptop confirms when it is on screen.",
      confirm: "Send warning", busy: "Sending…", message: true, permission: "session.warn" },
  ];
  if (item.types.includes("CLOCK_HOLD_REVIEW")) {
    // Offline time the server could not confirm (#118): added back only if an invigilator approves it.
    out.unshift(
      { action: "dismiss", clock: "approve_credit", button: "Add the time back", title: "Add the offline time back?",
        description: "The time this laptop was offline is added to the candidate's deadline, within the exam's time-back limit. Say why it was a genuine outage.",
        confirm: "Add time back", busy: "Saving…", needsReason: true, permission: "session.command" },
      { action: "dismiss", clock: "deny_credit", button: "Don't add time", title: "Keep the time as used?",
        description: "The offline time stays counted against the candidate. Say why.", confirm: "Don't add time", busy: "Saving…", needsReason: true, permission: "session.command" });
  }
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

const STREAM_NAMES: Record<string, string> = { "laptop:camera": "Webcam", "laptop:screen_share": "Screen", "laptop:microphone": "Microphone", "phone:camera": "Phone camera" };

/** Evidence pointers as plain text: "Phone camera 10:02:03–10:02:15". Duplicate streams are merged. */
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
