import path from "node:path";
import { z } from "zod";
import { KEY_ENV, KEY_PURPOSES } from "./keyring.js";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.string().default("info"),
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  GATEWAY_HOST: z.string().default("127.0.0.1"),
  GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(8081),
  WORKER_HOST: z.string().default("127.0.0.1"),
  WORKER_PORT: z.coerce.number().int().min(1).max(65535).default(8082),
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),
  OBJECT_STORE_ENDPOINT: z.string().default("http://127.0.0.1:9000"),
  OBJECT_STORE_BUCKET: z.string().default("phone-proctor"),
  OIDC_ISSUER: z.string().default("http://127.0.0.1:5556"),
  OIDC_CLIENT_ID: z.string().default("phone-proctor"),
  // No default: institution sign-in is reported as unavailable until a client secret is configured.
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_REDIRECT_URL: z.string().default("http://127.0.0.1:8080/api/v1/auth/callback"),
  // Space- or comma-separated ACR values that satisfy step-up (sent as acr_values, checked against the acr claim).
  OIDC_STEP_UP_ACR: z.string().optional(),
  // Optional RP-initiated logout return URL; must be registered with the provider.
  OIDC_POST_LOGOUT_REDIRECT_URL: z.string().optional(),
  DEV_LOGIN_ENABLED: z.enum(["true", "false"]).default("false"),
  DEV_LOGIN_SECRET: z.string().optional(),
  ALLOW_INSECURE_DEV: z.string().optional(),
  // Express "trust proxy" setting: "false" (default), "loopback", a hop count, or proxy addresses/CIDRs. Never "true".
  TRUST_PROXY: z.string().default("false"),
  METRICS_TOKEN: z.string().optional(),
  SESSION_SECRET: z.string().default("dev-session-secret-change-me"),
  DESKTOP_GATEWAY_KEY: z.string().optional(),
  TOKEN_PEPPER: z.string().default("dev-pepper"),
  // Optional dedicated per-purpose keys (see keyring.ts). Unset: derived from SESSION_SECRET.
  CHECKPOINT_KEY: z.string().optional(),
  CHECKPOINT_KEY_PREVIOUS: z.string().optional(),
  EVIDENCE_KEY: z.string().optional(),
  EVIDENCE_KEY_PREVIOUS: z.string().optional(),
  DESKTOP_PROOF_KEY: z.string().optional(),
  DESKTOP_PROOF_KEY_PREVIOUS: z.string().optional(),
  RECEIPT_KEY: z.string().optional(),
  RECEIPT_KEY_PREVIOUS: z.string().optional(),
  SCREEN_CODE_KEY: z.string().optional(),
  SCREEN_CODE_KEY_PREVIOUS: z.string().optional(),
  BEACON_KEY: z.string().optional(),
  BEACON_KEY_PREVIOUS: z.string().optional(),
  WORKER_CREDENTIAL_KEY: z.string().optional(),
  WORKER_CREDENTIAL_KEY_PREVIOUS: z.string().optional(),
  WORKER_BASELINE_KEY: z.string().optional(),
  WORKER_BASELINE_KEY_PREVIOUS: z.string().optional(),
  ORIGIN_ALLOWLIST: z.string().default("http://127.0.0.1:8080,http://localhost:5173"),
  /**
   * The API origin phones reach (the pairing QR code the candidate's laptop shows). Set it to the same
   * address as the console's VITE_PUBLIC_API_ORIGIN. Unset: the address the laptop used to reach the API.
   */
  PUBLIC_API_ORIGIN: z.string().optional(),
  LIVEKIT_URL: z.string().optional(),
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  /**
   * HTTP(S) base URL of the LiveKit server API (RoomService), used to evict participants whose
   * access ended. Unset: derived from LIVEKIT_URL (ws -> http, wss -> https).
   */
  LIVEKIT_API_URL: z.string().optional(),
  /**
   * Bootstrap credential of the server-side AI worker (ai_worker/). It can only mint short-lived,
   * exam-scoped worker credentials (POST /exams/:id/worker/credential); every other worker route
   * needs such a credential. Unset: only an exam admin can mint worker credentials.
   */
  WORKER_SERVICE_TOKEN: z.string().optional(),
  /**
   * Absolute limit, in seconds, on a chain of refreshed worker credentials (#116), counted from the
   * first credential of the chain. After it a refresh is refused and the worker starts a new chain
   * with WORKER_SERVICE_TOKEN (or an exam admin mints one). Default 12 hours.
   */
  WORKER_CREDENTIAL_CHAIN_MAX_S: z.coerce.number().int().min(60).max(7 * 86400).default(12 * 3600),
  /** Minutes between random spot checks of quiet candidates in each live exam (0 turns them off). */
  TRIAGE_SPOT_CHECK_MINUTES: z.coerce.number().min(0).max(240).default(5),
  /** Automatic deletion of expired evidence (retention.ts, #104). "false" leaves only the preview and manual runs. */
  RETENTION_JOB_ENABLED: z.enum(["true", "false"]).default("true"),
  /** Grace period before an evidence file with no database row is treated as orphaned and deleted. */
  RETENTION_ORPHAN_GRACE_MINUTES: z.coerce.number().int().min(10).max(10080).default(60),
  /**
   * Evidence clips (#107, clips.ts): record LiveKit Track Egress clips when a queue alert opens and
   * during recorded pre-exam checks. Needs live media, EVIDENCE_DIR, a LiveKit egress service and
   * EGRESS_OUTPUT_DIR. Off by default: without it the console shows stills only.
   */
  CLIPS_ENABLED: z.enum(["true", "false"]).default("false"),
  /** Absolute directory where the egress service's files appear for the control plane (a shared volume). */
  EGRESS_OUTPUT_DIR: z.string().optional(),
  /** The same directory as the egress service sees it (the file path sent with each egress request). */
  EGRESS_FILE_PREFIX: z.string().default("/out"),
  /** Length of a flag clip, from the flag onward (egress cannot record the past). */
  CLIP_SECONDS: z.coerce.number().int().min(5).max(120).default(30),
  /** Longest recording of one pre-exam check. */
  CHECK_CLIP_MAX_SECONDS: z.coerce.number().int().min(30).max(600).default(180),
  /** Flag clips (one per recorded track) a session may start per hour; later flags keep their stills only. */
  CLIPS_PER_SESSION_HOUR: z.coerce.number().int().min(1).max(500).default(30),
  /**
   * "true": hot standby. The instance waits for the database advisory lock (held by the active
   * instance), retrying every second, then loads the checkpoint and serves. See docs/runbooks/high-availability.md.
   */
  CONTROL_PLANE_STANDBY: z.enum(["true", "false"]).default("false"),
  /**
   * Laptop agent sockets one gateway accepts (#127). Default 1500: 1000 seats plus 50 % headroom,
   * because during a reconnect wave the dropped socket and its replacement both count until the old
   * one closes. All upgrades together (agents, staff consoles, sockets still authenticating) are
   * capped at twice this. Size it at least 1.2 x the largest exam (or exams) served at once;
   * docs/capacity-and-cost.md has the per-candidate CPU and memory numbers behind a seat count.
   */
  GATEWAY_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(10000).default(1500),
  /**
   * Agent sockets that have not proved a credential yet, per client address and in total (#127).
   * The laptop agent authenticates in the upgrade request, so a classroom behind one NAT address is
   * never limited by these; they bound unauthenticated sockets (older agents send hello/resume first).
   */
  GATEWAY_PENDING_PER_ADDRESS: z.coerce.number().int().min(1).max(10000).default(8),
  GATEWAY_PENDING_TOTAL: z.coerce.number().int().min(1).max(100000).default(128),
  COMMAND_POLL_MS: z.coerce.number().int().min(10).max(60000).default(500),
  /**
   * How often the worker lists each open live-media exam's LiveKit room and repairs track state
   * that missed webhooks left wrong (#127, media-reconcile.ts). 0 switches it off.
   */
  MEDIA_RECONCILE_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
});

export type AppConfig = z.infer<typeof schema> & {
  origins: string[];
  production: boolean;
  oidcEnabled: boolean;
  trustProxy: boolean | number | string;
};

/** Values shipped in examples, scripts or earlier defaults. A production deployment must never use them. */
export const KNOWN_DEFAULT_SECRETS = new Set([
  "dev-secret", "dev-session-secret-change-me", "dev-pepper", "change-me", "changeme", "secret", "password",
]);

export function isLoopbackHost(host: string) {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || value === "::ffff:127.0.0.1" || /^127(?:\.\d{1,3}){3}$/.test(value);
}

function parseTrustProxy(raw: string): boolean | number | string {
  const value = raw.trim();
  if (!value || value === "false" || value === "0") return false;
  if (value === "true") {
    throw new Error("refusing to start: TRUST_PROXY=true trusts any client-supplied X-Forwarded-For; use \"loopback\", a hop count, or the proxy addresses");
  }
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

/** Dedicated per-purpose keys: long, distinct, and never a shipped default. */
function checkDedicatedKeys(cfg: z.infer<typeof schema>, production: boolean) {
  const values = cfg as unknown as Record<string, string | undefined>;
  const seen = new Map<string, string>();
  for (const purpose of KEY_PURPOSES) {
    const name = KEY_ENV[purpose];
    const value = values[name];
    const previous = values[name + "_PREVIOUS"];
    if (previous !== undefined && value !== undefined && previous === value) {
      throw new Error(`refusing to start: ${name}_PREVIOUS must differ from ${name}`);
    }
    if (value === undefined) continue;
    if (value.trim().length < 32) throw new Error(`refusing to start: ${name} must be at least 32 characters`);
    if (!production) continue;
    if (KNOWN_DEFAULT_SECRETS.has(value.trim().toLowerCase())) throw new Error(`refusing to start: ${name} uses a known development default value`);
    for (const [other, otherValue] of [["SESSION_SECRET", cfg.SESSION_SECRET], ["TOKEN_PEPPER", cfg.TOKEN_PEPPER],
      ["DESKTOP_GATEWAY_KEY", cfg.DESKTOP_GATEWAY_KEY], ...seen] as [string, string | undefined][]) {
      if (otherValue !== undefined && otherValue === value) throw new Error(`refusing to start: ${name} must differ from ${other}`);
    }
    seen.set(name, value);
  }
}

/**
 * LiveKit media: enabled only when URL, API key and API secret are all set. Production refuses a
 * partial configuration, a non-wss URL and a short or shipped-default secret; elsewhere an
 * incomplete configuration simply leaves media disabled.
 */
export function mediaEnabled(cfg: Pick<z.infer<typeof schema>, "LIVEKIT_URL" | "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">) {
  return [cfg.LIVEKIT_URL, cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET].every((value) => !!value?.trim());
}

function checkMediaConfig(cfg: z.infer<typeof schema>, production: boolean) {
  const values = [cfg.LIVEKIT_URL, cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET].map((value) => value?.trim() || "");
  if (values.every((value) => !value)) return;
  let protocol = "";
  try { protocol = cfg.LIVEKIT_URL ? new URL(cfg.LIVEKIT_URL.trim()).protocol : ""; } catch { throw new Error("refusing to start: LIVEKIT_URL is not a valid URL"); }
  if (protocol && !["ws:", "wss:"].includes(protocol)) throw new Error("refusing to start: LIVEKIT_URL must be a ws:// or wss:// URL");
  if (!production) return;
  if (values.some((value) => !value)) throw new Error("refusing to start: LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set together");
  if (protocol !== "wss:") throw new Error("refusing to start: LIVEKIT_URL must use wss:// in production");
  const secret = values[2];
  if (KNOWN_DEFAULT_SECRETS.has(secret.toLowerCase()) || secret.length < 32) throw new Error("refusing to start: LIVEKIT_API_SECRET must be at least 32 characters and not a development default in production");
}

/** True when two directories are the same or one contains the other (case-insensitive on Windows). */
export function directoriesOverlap(a: string, b: string) {
  const norm = (dir: string) => { const full = path.resolve(dir); return process.platform === "win32" ? full.toLowerCase() : full; };
  const inside = (child: string, parent: string) => { const rel = path.relative(parent, child); return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)); };
  const x = norm(a), y = norm(b);
  return inside(x, y) || inside(y, x);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`invalid config: ${parsed.error.message}`);
  }
  const cfg = parsed.data;
  const production = cfg.NODE_ENV === "production";
  const trustProxy = parseTrustProxy(cfg.TRUST_PROXY);
  checkDedicatedKeys(cfg, production);
  checkMediaConfig(cfg, production);
  if (cfg.CLIPS_ENABLED === "true") {
    if (!cfg.EGRESS_OUTPUT_DIR?.trim() || !path.isAbsolute(cfg.EGRESS_OUTPUT_DIR.trim())) throw new Error("refusing to start: CLIPS_ENABLED=true needs an absolute EGRESS_OUTPUT_DIR");
    if (!mediaEnabled(cfg)) throw new Error("refusing to start: CLIPS_ENABLED=true needs LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET");
  }
  // The egress sweep deletes stale files in EGRESS_OUTPUT_DIR (#132): it must never see stored evidence.
  if (cfg.EGRESS_OUTPUT_DIR?.trim() && env.EVIDENCE_DIR?.trim() && directoriesOverlap(cfg.EGRESS_OUTPUT_DIR.trim(), env.EVIDENCE_DIR.trim())) {
    throw new Error("refusing to start: EGRESS_OUTPUT_DIR and EVIDENCE_DIR must be separate directories (neither may be, or contain, the other)");
  }
  if (cfg.WORKER_SERVICE_TOKEN?.trim()) {
    const token = cfg.WORKER_SERVICE_TOKEN.trim();
    if (token.length < 32 || KNOWN_DEFAULT_SECRETS.has(token.toLowerCase())) throw new Error("refusing to start: WORKER_SERVICE_TOKEN must be at least 32 random characters");
    if ([cfg.SESSION_SECRET, cfg.TOKEN_PEPPER, cfg.DESKTOP_GATEWAY_KEY, cfg.LIVEKIT_API_SECRET].includes(cfg.WORKER_SERVICE_TOKEN)) {
      throw new Error("refusing to start: WORKER_SERVICE_TOKEN must differ from every other secret");
    }
  }
  if (production) {
    if (cfg.DEV_LOGIN_ENABLED === "true") {
      throw new Error("refusing to start: DEV_LOGIN_ENABLED=true is not allowed when NODE_ENV=production");
    }
    const required = ["DATABASE_URL", "SESSION_SECRET", "TOKEN_PEPPER", "DESKTOP_GATEWAY_KEY", "OIDC_ISSUER", "OIDC_CLIENT_SECRET", "OIDC_CLIENT_ID", "OIDC_REDIRECT_URL", "OIDC_STEP_UP_ACR", "ORIGIN_ALLOWLIST"] as const;
    for (const key of required) {
      if (!env[key]?.trim()) {
        throw new Error(`refusing to start: missing production config ${key}`);
      }
    }
    const named: [string, string | undefined][] = [
      ["SESSION_SECRET", cfg.SESSION_SECRET], ["TOKEN_PEPPER", cfg.TOKEN_PEPPER], ["DESKTOP_GATEWAY_KEY", cfg.DESKTOP_GATEWAY_KEY],
      ["OIDC_CLIENT_SECRET", cfg.OIDC_CLIENT_SECRET], ["METRICS_TOKEN", cfg.METRICS_TOKEN],
    ];
    for (const [key, value] of named) {
      if (value !== undefined && KNOWN_DEFAULT_SECRETS.has(value.trim().toLowerCase())) {
        throw new Error(`refusing to start: ${key} uses a known development default value`);
      }
    }
    // Server-generated secrets must be long and random. The OIDC client secret is issued by the
    // identity provider, so it gets the known-default check above and a 16-character floor instead.
    for (const [key, value] of named) {
      if (key !== "OIDC_CLIENT_SECRET" && value !== undefined && value.trim().length < 32) {
        throw new Error(`refusing to start: ${key} must be at least 32 characters in production`);
      }
    }
    if ((cfg.OIDC_CLIENT_SECRET || "").trim().length < 16) {
      throw new Error("refusing to start: OIDC_CLIENT_SECRET must be at least 16 characters in production");
    }
    const secrets = [cfg.SESSION_SECRET, cfg.TOKEN_PEPPER, cfg.DESKTOP_GATEWAY_KEY!];
    if (new Set(secrets).size !== secrets.length) {
      throw new Error("refusing to start: production needs distinct SESSION_SECRET, TOKEN_PEPPER and DESKTOP_GATEWAY_KEY values");
    }
    if (cfg.PUBLIC_API_ORIGIN?.trim()) {
      let protocol = "";
      try { protocol = new URL(cfg.PUBLIC_API_ORIGIN.trim()).protocol; } catch { /* reported below */ }
      if (protocol !== "https:") throw new Error("refusing to start: PUBLIC_API_ORIGIN must be an https:// address in production");
    }
    for (const value of [cfg.OIDC_ISSUER, cfg.OIDC_REDIRECT_URL, ...(cfg.OIDC_POST_LOGOUT_REDIRECT_URL ? [cfg.OIDC_POST_LOGOUT_REDIRECT_URL] : []), ...cfg.ORIGIN_ALLOWLIST.split(",")]) {
      if (new URL(value.trim()).protocol !== "https:") throw new Error("refusing to start: production browser and identity endpoints require HTTPS");
    }
  } else if (cfg.ALLOW_INSECURE_DEV !== "1") {
    // Non-production runs with development secrets and may allow development login: keep every listener off the network.
    for (const key of ["API_HOST", "GATEWAY_HOST", "WORKER_HOST"] as const) {
      if (!isLoopbackHost(cfg[key])) {
        throw new Error(`refusing to start: ${key}=${cfg[key]} is not a loopback address while NODE_ENV=${cfg.NODE_ENV}; use NODE_ENV=production with real secrets, or set ALLOW_INSECURE_DEV=1 only on an isolated lab network`);
      }
    }
  }
  if (cfg.DEV_LOGIN_SECRET && cfg.DEV_LOGIN_SECRET.length < 16) {
    throw new Error("refusing to start: DEV_LOGIN_SECRET must be at least 16 characters");
  }
  const oidcEnabled = [cfg.OIDC_ISSUER, cfg.OIDC_CLIENT_ID, cfg.OIDC_REDIRECT_URL, cfg.OIDC_CLIENT_SECRET].every((value) => !!value?.trim());
  return {
    ...cfg,
    production,
    oidcEnabled,
    trustProxy,
    origins: cfg.ORIGIN_ALLOWLIST.split(",").map((s) => s.trim()).filter(Boolean),
  };
}
