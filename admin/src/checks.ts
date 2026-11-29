/**
 * Pre-exam checks in the console (#101, docs/prechecks-contract.md): wording, ordering and the
 * small summaries shown on the live desk tiles. The server decides; the console only shows.
 */
import type { Tone } from "./labels";

export type CheckState = "pending" | "in_progress" | "submitted" | "passed" | "needs_review" | "failed";
export type CheckStep = {
  step: string; state: CheckState; attempt: number; required?: boolean; performed_on?: "phone" | "laptop";
  started_at?: number | null; ended_at?: number | null; still_asset_id?: string | null; reasons?: string[];
  message?: string | null; decided_via?: string | null; decided_at?: number | null;
};
export type SessionChecks = { session_id: string; candidate: string | null; ready: boolean; steps: CheckStep[] };
export type ExamChecks = { exam_id: string; required: string[]; items: SessionChecks[]; next_cursor: number | null; total: number };
/** Counts the server adds to each live desk row (`checks` in the console snapshot). */
export type ChecksSummary = { required: number; passed: number; review: number; ready: boolean };

export const MAX_ATTEMPTS = 3;

export const stepNames: Record<string, string> = {
  pair_phone: "Phone paired", id_face: "ID card and face", room_scan: "Room scan", desk_sweep: "Desk check",
  ear_check: "Ear check", placement: "Phone placement", gaze_calibration: "Looking at dots", voice_sample: "Voice sample",
  beacon_sync: "Sound check",
};

const stateLabels: Record<CheckState, { label: string; tone: Tone }> = {
  pending: { label: "Not started", tone: "neutral" },
  in_progress: { label: "In progress", tone: "info" },
  submitted: { label: "Checking", tone: "info" },
  passed: { label: "Approved", tone: "good" },
  needs_review: { label: "Needs review", tone: "warning" },
  failed: { label: "Not passed", tone: "bad" },
};

export function stepName(step: string) { return stepNames[step] || step.replaceAll("_", " "); }
/** A passed step reads "Approved" when an invigilator decided it, "Passed" when the automatic check did. */
export function checkState(state: string, decidedVia?: string | null) {
  if (state === "passed" && decidedVia !== "staff") return { label: "Passed", tone: "good" as Tone };
  return stateLabels[state as CheckState] || { label: state.replaceAll("_", " "), tone: "neutral" as Tone };
}

/** Plain reasons from the automatic checks. */
const reasonLabels: Record<string, string> = {
  one_face: "One face seen", no_face: "No face seen", multiple_faces: "More than one face seen",
  multiple_people: "More than one person seen", coverage_low: "The room scan did not cover the whole room",
  // #131, #151: why a room scan with enough measured turning still needs a person to look.
  sparse_frames: "Too few frames to measure the turn — watch the recording",
  no_loop_closure: "The scan did not come back to where it started (the phone may have been moved, not turned) — watch the recording",
  screen_code_and_face: "Screen code and face seen together", screen_code_mismatch: "Wrong screen code seen",
  screen_code_not_seen: "Screen code not seen", not_in_same_frame: "Screen code and face not seen at the same time",
  no_frames: "No video received", too_few_frames: "Too little video received", worker_timeout: "The automatic check did not answer",
  staff_review_required: "Needs a person to look", staff_approved: "Approved by an invigilator", window_recorded: "Recorded",
  phone_paired: "Phone paired", phone_not_paired: "No phone paired", phone_camera_not_live: "Phone camera not sending video",
  no_id_still: "No ID photo", beacon_played: "Sound played",
  id_match_ok: "ID photo matches the face", id_match_low: "ID photo may not match the face — compare them",
  id_match_marginal: "ID photo match is uncertain — compare them", id_photo_not_found: "No face found on the ID photo",
  id_still_unavailable: "ID photo could not be read", id_still_unreadable: "ID photo could not be read",
  selfie_frames_low: "Too little face video to compare with the ID", identity_unchecked: "ID photo not compared automatically",
};
export function describeReasons(reasons: readonly string[] | undefined) {
  return (reasons || []).map((reason) => {
    const [key, value] = reason.split(":");
    if (key === "coverage_deg") return `About ${Number(value)}° of the room covered`;
    if (key === "one_face_pct") return `One face in ${Number(value)}% of the video`;
    if (key === "id_match") return `ID photo similarity ${Number(value).toFixed(2)} (match from 0.36)`;
    if (key === "id_emb") return `ID photo reference ${value}`;
    if (key === "selfie_frames") return `${Number(value)} face frames compared`;
    return reasonLabels[key] || reason.replaceAll("_", " ");
  });
}

/** Evidence window as a time range, e.g. "10:02:05–10:02:41 (36 s)". */
export function windowText(step: Pick<CheckStep, "started_at" | "ended_at">, locale?: string) {
  if (!step.started_at) return "";
  const time = (at: number) => new Date(at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  if (!step.ended_at) return `Started ${time(step.started_at)}`;
  return `${time(step.started_at)}–${time(step.ended_at)} (${Math.max(0, Math.round((step.ended_at - step.started_at) / 1000))} s)`;
}

export const canApprove = (step: CheckStep) => step.state !== "passed";
export const canRedo = (step: CheckStep) => step.state !== "pending" && step.step !== "beacon_sync" && step.attempt < MAX_ATTEMPTS;

/** "3/8" with whether it needs a person: the live desk tile indicator. */
export function tileChecks(summary: ChecksSummary | undefined): { text: string; label: string; attention: boolean } | undefined {
  if (!summary || !summary.required) return undefined;
  const text = `${summary.passed}/${summary.required}`;
  const label = summary.ready ? "Checks before the exam passed" : summary.review
    ? `Checks before the exam: ${summary.passed} of ${summary.required} passed, ${summary.review} need review`
    : `Checks before the exam: ${summary.passed} of ${summary.required} passed`;
  return { text, label, attention: summary.review > 0 };
}

/** Sessions needing a person first, then failed, then waiting for the automatic check, then not done, then ready. */
export function reviewRank(item: SessionChecks) {
  if (item.steps.some((s) => s.state === "needs_review")) return 0;
  if (item.steps.some((s) => s.state === "failed")) return 1;
  if (item.steps.some((s) => s.state === "submitted")) return 2;
  return item.ready ? 4 : 3;
}
export function reviewFirst(items: readonly SessionChecks[]) {
  return [...items].sort((a, b) => reviewRank(a) - reviewRank(b) || String(a.candidate || "").localeCompare(String(b.candidate || ""), undefined, { numeric: true }));
}
export function counts(item: SessionChecks) {
  const required = item.steps.filter((s) => s.required !== false);
  return { passed: required.filter((s) => s.state === "passed").length, total: required.length, review: required.filter((s) => s.state === "needs_review" || s.state === "failed").length };
}
