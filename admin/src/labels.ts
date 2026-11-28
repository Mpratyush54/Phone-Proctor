/**
 * One place for user-facing wording: plurals, status labels and status tones.
 * Raw server values (IN_EXAM, acked, …) never reach the screen directly.
 */

/** "1 candidate", "3 candidates". Pass `many` for irregular plurals. */
export function plural(n: number, one: string, many = one + "s"): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/**
 * The one duration format in the console: "45 s", "12 min", "1 h 42 min", "3 h". The server sends
 * numbers and timestamps; every duration on screen goes through this.
 */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cy", "Ana, Ben and 3 others". */
export function nameList(names: readonly string[], max = 3): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length > max) return `${names.slice(0, max - 1).join(", ")} and ${plural(names.length - max + 1, "other")}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export type Tone = "good" | "warning" | "bad" | "info" | "neutral";

const statusLabels: Record<string, string> = {
  // Session lifecycle (requested and device-confirmed)
  in_exam: "In progress",
  ready: "Ready",
  paused: "Paused",
  degraded: "Interrupted",
  blocked: "Blocked",
  ended: "Ended",
  waiting: "Waiting",
  enrolled: "Enrolled",
  // Connectivity
  online: "Online",
  offline: "Offline",
  connecting: "Connecting",
  connected: "Live",
  reconnecting: "Reconnecting…",
  // Command receipts
  accepted: "Sent",
  dispatched: "Delivered to device",
  acked: "Confirmed by device",
  acknowledged: "Confirmed by device",
  failed: "Rejected by device",
  expired: "Expired",
  superseded: "Replaced by a newer request",
  // Exams
  draft: "Draft",
  open: "Open",
  closed: "Closed",
  // Exam readiness
  incident: "Incident",
  // Findings and appeals
  provisional: "Awaiting review",
  confirmed: "Confirmed",
  cleared: "Cleared",
  pending: "Pending",
  upheld: "Upheld",
  overturned: "Overturned",
  modified: "Modified",
  // Evidence and services
  verified: "Verified",
  unverified: "Not verified",
  quarantined: "Quarantined",
  pending_verification: "Being verified",
  ok: "Healthy",
  up: "Healthy",
  running: "Running",
  memory: "Temporary storage",
  unconfigured: "Not configured",
  unavailable: "Unavailable",
  down: "Down",
  error: "Error",
  unknown: "Unknown",
  live: "Live",
  active: "Active",
  revoked: "Revoked",
  rejected: "Rejected",
  succeeded: "Succeeded",
};

const tones: Record<string, Tone> = {
  in_exam: "good", ready: "good", online: "good", connected: "good", acked: "good", acknowledged: "good",
  verified: "good", ok: "good", up: "good", running: "good", open: "good", live: "good", active: "good",
  cleared: "good", succeeded: "good", overturned: "good",
  paused: "warning", degraded: "warning", reconnecting: "warning", connecting: "info", pending: "warning",
  provisional: "warning", memory: "warning", unconfigured: "warning", unverified: "warning",
  pending_verification: "info", accepted: "info", dispatched: "info", incident: "bad",
  blocked: "bad", offline: "bad", failed: "bad", expired: "bad", down: "bad", error: "bad",
  unavailable: "bad", revoked: "bad", rejected: "bad", quarantined: "bad", confirmed: "bad",
};

function key(value: unknown): string {
  return value == null ? "" : String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** A plain-language label for any raw status value from the server. */
export function statusLabel(value: unknown): string {
  const k = key(value);
  if (!k) return "Unknown";
  if (statusLabels[k]) return statusLabels[k];
  const words = k.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function statusTone(value: unknown): Tone {
  return tones[key(value)] ?? "neutral";
}

/** Short, human reference for a long identifier (e.g. a session UUID). */
export function shortReference(id: string): string {
  return id.replace(/-/g, "").slice(0, 8).toUpperCase();
}

/** A typed candidate reference ("c2599f2d", "C259 9F2D") as shown on the candidate page, or null. */
export function parseReference(text: string): string | null {
  const compact = text.replace(/[\s-]/g, "").toUpperCase();
  return /^[0-9A-F]{8}$/.test(compact) ? compact : null;
}

/** First 12 characters of a receipt digest in groups of four: "AbCd EfGh IjKl". */
export function shortDigest(digest: string): string {
  return (digest.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12).match(/.{1,4}/g) || []).join(" ");
}

/** Initials from a display name, falling back to the local part of an email. */
export function initials(name?: string | null, email?: string | null): string {
  const source = (name || "").trim() || (email || "").split("@")[0].replace(/[._-]+/g, " ").trim();
  if (!source) return "?";
  const parts = source.split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2);
  return letters.toUpperCase();
}

export function greeting(hour: number): string {
  return hour < 5 ? "Good evening" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

const roles: Record<string, string> = {
  exam_admin: "Exam administrator", lead_invigilator: "Lead invigilator", invigilator: "Invigilator",
  reviewer: "Reviewer", platform_ops: "Platform operations",
};
export function roleLabel(role: string): string {
  return roles[role] || role.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
}
