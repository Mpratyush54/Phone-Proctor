/**
 * Flag stills and evidence clips (#107): wording and rules shared by the queue and the candidate
 * page (server: server/src/stills.ts, server/src/clips.ts).
 */
import { stepName } from "./checks";

export type EvidenceStill = { asset_id: string; url: string; type: string | null; stream: string | null; captured_at: number | null };
export type ClipStatus = "requested" | "recording" | "stopping" | "ingesting" | "stored" | "failed" | "cancelled";
export type EvidenceClip = {
  id: string; asset_id: string | null; reason: "flag" | "check"; step: string | null; stream: string; status: ClipStatus;
  started_at: number | null; ended_at: number | null; content_type: string | null; bytes: number | null; url: string | null;
  starts_at_trigger: true; error: string | null;
};
/** A camera the candidate's flags came from whose recording the candidate hasn't agreed to (or withdrew), so its stills are refused (#134). */
export type StillsWithheld = { stream: string; withdrawn: boolean };
export type SessionEvidence = { session_id: string; clips_enabled: boolean; stills: EvidenceStill[]; clips: EvidenceClip[]; stills_without_consent?: StillsWithheld[] };

const STREAMS: Record<string, string> = { "laptop:camera": "Webcam", "laptop:screen_share": "Screen", "laptop:microphone": "Microphone", "phone:camera": "Phone camera", "phone:front": "Phone room view" };
export const streamName = (stream: string | null | undefined) => (stream && STREAMS[stream]) || "Camera";

const CONSENT_NAMES: Record<string, string> = { "laptop:camera": "the webcam", "laptop:screen_share": "screen sharing", "phone:camera": "phone video", "phone:front": "phone video" };

/**
 * Why flags have no stills when the candidate hasn't agreed to (or withdrew) recording from a camera
 * (#134), or null when consent explains nothing. "The candidate withdrew consent for the webcam, so
 * frames from its flags are not kept."
 */
export function stillsConsentNote(withheld: readonly StillsWithheld[] = []): string | null {
  if (!withheld.length) return null;
  const names = [...new Set(withheld.map((w) => CONSENT_NAMES[w.stream] ?? "a camera"))];
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
  const withdrawn = withheld.every((w) => w.withdrawn), some = withheld.some((w) => w.withdrawn);
  const why = withdrawn ? `The candidate withdrew consent for recording from ${list}`
    : some ? `The candidate hasn't agreed to, or withdrew, recording from ${list}` : `The candidate hasn't agreed to recording from ${list}`;
  return `${why}, so frames from ${names.length > 1 ? "their" : "its"} flags are not kept. The flags themselves stand and are in the queue.`;
}

/** Flag names as invigilators read them (server: FINDING_LABELS in triage.ts). */
export const FLAG_NAMES: Record<string, string> = {
  FACE_ABSENT: "Face not visible", MULTIPLE_FACES: "More than one face visible", SCREEN_CODE_MISSING: "Phone camera cannot see the screen code",
  SCREEN_CODE_MISMATCH: "Phone camera shows a wrong or old screen code", PHONE_VIEW_CHANGED: "Phone camera view changed", SPEECH_DETECTED: "Speech detected",
  IDENTITY_MISMATCH: "Face does not match the candidate's check-in photo", SECOND_PERSON: "Another person in view", PHONE_ON_DESK: "A phone in view",
  BOOK_OR_PAPER: "A book in view", LOOKING_AWAY_PATTERN: "Repeatedly looking away the same way",
  // #134: the frame of a frozen or looped camera (the reason is worded on the flag itself).
  STREAM_STALLED: "Camera picture frozen or repeating",
};
export const flagName = (type: string | null | undefined) => (type && FLAG_NAMES[type]) || "Flag";

/** Said wherever a flag clip is shown: egress cannot record the past. */
export const CLIP_STARTS_AT_FLAG = "Clips start when the flag is raised. Nothing before the flag is recorded.";

/** Where a clip stands, in plain words. */
export function clipStatusText(clip: Pick<EvidenceClip, "status" | "error">): string {
  switch (clip.status) {
    case "requested": return "Starting the recording…";
    case "recording": return "Recording…";
    case "stopping": case "ingesting": return "Saving the recording…";
    case "stored": return "Recorded";
    case "cancelled": return "Discarded";
    default: return clip.error === "not_started" || clip.error?.startsWith("not_started") ? "Could not be recorded (recording service unavailable)" : "Could not be recorded";
  }
}

/** "Webcam, 0:24 from the flag" or "Room scan, phone camera, 1:05". */
export function clipTitle(clip: Pick<EvidenceClip, "reason" | "step" | "stream" | "started_at" | "ended_at">): string {
  const length = clip.started_at && clip.ended_at && clip.ended_at > clip.started_at ? duration(clip.ended_at - clip.started_at) : "";
  if (clip.reason === "check") return [stepName(clip.step ?? ""), streamName(clip.stream).toLowerCase(), length].filter(Boolean).join(", ");
  return `${streamName(clip.stream)}${length ? `, ${length} from the flag` : ", from the flag"}`;
}

/** m:ss */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Only stored clips with a URL can be played; audio-only clips get an audio player. */
export function playable(clip: Pick<EvidenceClip, "status" | "url" | "content_type">): "video" | "audio" | null {
  if (clip.status !== "stored" || !clip.url) return null;
  return clip.content_type?.startsWith("audio/") ? "audio" : "video";
}

/** Flag clips for the queue: playable first, then in-progress, failures last. */
export function orderClips<T extends Pick<EvidenceClip, "status" | "started_at" | "stream">>(clips: T[]): T[] {
  const rank = (c: T) => (c.status === "stored" ? 0 : c.status === "failed" ? 2 : 1);
  return [...clips].sort((a, b) => rank(a) - rank(b) || (a.started_at ?? 0) - (b.started_at ?? 0) || a.stream.localeCompare(b.stream));
}

/** Recorded checks grouped by step, in check order. */
export function checkVideos(clips: EvidenceClip[]): { step: string; title: string; clips: EvidenceClip[] }[] {
  const order = ["id_face", "room_scan", "desk_sweep", "ear_check", "placement"];
  const groups = new Map<string, EvidenceClip[]>();
  for (const clip of clips) if (clip.reason === "check" && clip.step) groups.set(clip.step, [...(groups.get(clip.step) ?? []), clip]);
  return [...groups].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])).map(([step, rows]) => ({ step, title: stepName(step), clips: orderClips(rows) }));
}

/** Alt text for a flag still. */
export function stillLabel(still: Pick<EvidenceStill, "stream" | "captured_at">, flag: string, format: (ms: number) => string = (ms) => new Date(ms).toLocaleTimeString()) {
  return `${flag}: ${streamName(still.stream).toLowerCase()} frame${still.captured_at ? ` at ${format(still.captured_at)}` : ""}`;
}

/** Visible caption under a flag still: "Webcam · 10:02:03". */
export function stillCaption(still: Pick<EvidenceStill, "stream" | "captured_at">, format: (ms: number) => string = (ms) => new Date(ms).toLocaleTimeString()) {
  return [streamName(still.stream), still.captured_at ? format(still.captured_at) : ""].filter(Boolean).join(" · ");
}
