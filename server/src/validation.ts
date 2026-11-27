import { z } from "zod";
import { ApiError } from "./store.js";

/** Observation capabilities an exam policy can switch on. Unknown keys are rejected. */
const capabilityShape = {
  camera: z.boolean().optional(),
  microphone: z.boolean().optional(),
  screen: z.boolean().optional(),
  keystrokes: z.boolean().optional(),
  network_monitor: z.boolean().optional(),
  phone_evidence: z.boolean().optional(),
  /** Laptop plays server-scheduled near-ultrasonic chirps (#97) so recordings can be aligned. */
  audio_beacon: z.boolean().optional(),
  /** Use the audible 2-4 kHz fallback tones (laptop speakers that cannot play 18.5 kHz). Never chosen by a device. */
  audio_beacon_audible: z.boolean().optional(),
  /** Time added back for pauses and outages (assessment clock). */
  max_clock_extension_minutes: z.number().finite().min(0).max(240).optional(),
};

/** Exam policy body. Capabilities may be given at the top level, under `capabilities`, or both (the console sends both). */
export const policySchema = z.object({
  ...capabilityShape,
  capabilities: z.object(capabilityShape).strict().optional(),
  /** Live media transport: "preview" (JPEG previews over the gateway, default) or "livekit" (WebRTC). */
  media_transport: z.enum(["preview", "livekit"]).optional(),
  /** Days flagged evidence is kept after the exam closes; clamped to the organisation's override bounds (retention.ts). */
  retention_days: z.number().int().min(7).max(1095).optional(),
}).strict();

export const examCreateSchema = z.object({
  code: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  policy: policySchema.optional(),
}).strict();

/** Readable summary of validation issues, e.g. `policy.camera: Invalid input: expected boolean, received string`. */
export function describeIssues(error: z.ZodError) {
  return error.issues.slice(0, 10).map((issue) => `${issue.path.length ? issue.path.join(".") : "body"}: ${issue.message}`).join("; ");
}

/** Parse a request body or throw a 400 naming each invalid or unknown field. */
export function parseBody<T extends z.ZodType>(schema: T, body: unknown, label = "request body"): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError("VALIDATION", `Invalid ${label}: ${describeIssues(parsed.error)}`, 400);
  return parsed.data;
}
