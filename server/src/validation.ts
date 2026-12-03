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
  /**
   * Block every other app's internet access on the (Windows) laptop while the exam runs (network
   * lock service). A laptop that reports it cannot apply the lock (no installer, macOS) cannot start.
   */
  network_lock_required: z.boolean().optional(),
  /** The laptop must be connected over Wi-Fi to the paired phone's hotspot (network.ts). Off by default. */
  hotspot_required: z.boolean().optional(),
  /**
   * Hotspot exams only (network.ts). Wi-Fi network names (SSIDs) the laptop may use; empty or absent:
   * any network that is verifiably the paired phone's hotspot. A name outside the list counts as not on
   * the hotspot (`ssid_not_allowed`). Compared on arrival and never stored (only per-session hashes are).
   */
  hotspot_allowed_ssids: z.array(z.string().trim().min(1).max(32)).max(20)
    .refine((names) => new Set(names).size === names.length, "network names must not repeat").optional(),
  /** Other devices allowed on the phone's hotspot besides the laptop (default 0). */
  hotspot_max_devices: z.number().int().min(0).max(20).optional(),
  /**
   * Laptop traffic (kbit/s, sustained for a minute) that counts as a data spike (NETWORK_DATA_SPIKE).
   * Defaults 8000 up and 20000 down (network.ts NETWORK_LIMITS); the exam's own live media sends up to about 4000.
   */
  data_spike_tx_kbps: z.number().int().min(1_000).max(1_000_000).optional(),
  data_spike_rx_kbps: z.number().int().min(1_000).max(10_000_000).optional(),
  /**
   * Windows exam lockdown in the candidate desktop app: while the exam runs the app blocks the shortcuts
   * that leave the exam window, keeps it on top and reports attempts (LOCKDOWN events, signals.ts).
   * Default on for new exams (SECURE_DEFAULT_POLICY); absent on an older policy means off.
   */
  lockdown: z.boolean().optional(),
  /** Windows' assistive technology whose shortcuts stay available while locked. Absent: all three. */
  lockdown_assistive: z.array(z.enum(["narrator", "magnifier", "on_screen_keyboard"])).max(3)
    .refine((tools) => new Set(tools).size === tools.length, "tools must not repeat").optional(),
  /** Time added back for pauses and outages (assessment clock). */
  max_clock_extension_minutes: z.number().finite().min(0).max(240).optional(),
  /** An outage at least this long requires a fresh room scan and placement check before the paper reopens (0 = never, #118). */
  rescan_after_offline_seconds: z.number().int().min(0).max(86_400).optional(),
};

/** Pre-exam check steps, in the order a candidate does them (docs/prechecks-contract.md). */
export const CHECK_STEPS = ["pair_phone", "id_face", "room_scan", "desk_sweep", "ear_check", "placement", "gaze_calibration", "voice_sample", "beacon_sync"] as const;
export type CheckStep = typeof CHECK_STEPS[number];

/**
 * Pre-exam checks (#101). Absent or `true`: the default steps (#118: a policy without `prechecks`
 * gets the secure default, not none); an object may list the required steps; `false` turns them off.
 */
export const prechecksSchema = z.union([
  z.boolean(),
  z.strictObject({
    enabled: z.boolean().optional(),
    required: z.array(z.enum(CHECK_STEPS)).max(CHECK_STEPS.length)
      .refine((steps) => new Set(steps).size === steps.length, "steps must not repeat").optional(),
  }),
]);

/** Exam policy body. Capabilities may be given at the top level, under `capabilities`, or both (the console sends both). */
export const policySchema = z.object({
  ...capabilityShape,
  capabilities: z.object(capabilityShape).strict().optional(),
  /** Live media transport: "preview" (JPEG previews over the gateway, default) or "livekit" (WebRTC). */
  media_transport: z.enum(["preview", "livekit"]).optional(),
  /** Days flagged evidence is kept after the exam closes; clamped to the organisation's override bounds (retention.ts). */
  retention_days: z.number().int().min(7).max(1095).optional(),
  /** Pre-exam checks the candidate must pass before the exam can start (prechecks.ts). */
  prechecks: prechecksSchema.optional(),
}).strict();

/**
 * Policy for an exam created without one (#118), and the console's default: camera and screen,
 * phone evidence, the audio beacon, the Windows laptop lock, the laptop network lock and the default pre-exam checks.
 */
export const SECURE_DEFAULT_POLICY = Object.freeze({ camera: true, screen: true, phone_evidence: true, audio_beacon: true, lockdown: true, prechecks: true, network_lock_required: true });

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
