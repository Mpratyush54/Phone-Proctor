import { z } from "zod";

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
  OIDC_CLIENT_SECRET: z.string().default("dev-secret"),
  OIDC_REDIRECT_URL: z.string().default("http://127.0.0.1:8080/api/v1/auth/callback"),
  OIDC_STEP_UP_ACR: z.string().optional(),
  DEV_LOGIN_ENABLED: z.enum(["true", "false"]).default("true"),
  SESSION_SECRET: z.string().default("dev-session-secret-change-me"),
  DESKTOP_GATEWAY_KEY: z.string().optional(),
  TOKEN_PEPPER: z.string().default("dev-pepper"),
  ORIGIN_ALLOWLIST: z.string().default("http://127.0.0.1:8080,http://localhost:5173"),
  LIVEKIT_URL: z.string().optional(),
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  GATEWAY_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(10000).default(256),
  COMMAND_POLL_MS: z.coerce.number().int().min(10).max(60000).default(500),
});

export type AppConfig = z.infer<typeof schema> & { origins: string[]; production: boolean };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`invalid config: ${parsed.error.message}`);
  }
  const cfg = parsed.data;
  const production = cfg.NODE_ENV === "production";
  if (production) {
    const required = ["DATABASE_URL", "SESSION_SECRET", "TOKEN_PEPPER", "DESKTOP_GATEWAY_KEY", "OIDC_ISSUER", "OIDC_CLIENT_SECRET", "OIDC_CLIENT_ID", "OIDC_REDIRECT_URL", "OIDC_STEP_UP_ACR", "ORIGIN_ALLOWLIST"] as const;
    for (const key of required) {
      if (!env[key]?.trim()) {
        throw new Error(`refusing to start: missing production config ${key}`);
      }
    }
    const secrets = [cfg.SESSION_SECRET, cfg.TOKEN_PEPPER, cfg.DESKTOP_GATEWAY_KEY!];
    if (secrets.some((secret) => secret.trim().length < 32) || new Set(secrets).size !== secrets.length || cfg.OIDC_CLIENT_SECRET === "dev-secret") {
      throw new Error("refusing to start: production needs distinct session, token and desktop gateway secrets of at least 32 characters and a non-default OIDC secret");
    }
    for (const value of [cfg.OIDC_ISSUER, cfg.OIDC_REDIRECT_URL, ...cfg.ORIGIN_ALLOWLIST.split(",")]) {
      if (new URL(value.trim()).protocol !== "https:") throw new Error("refusing to start: production browser and identity endpoints require HTTPS");
    }
  }
  return {
    ...cfg,
    production,
    origins: cfg.ORIGIN_ALLOWLIST.split(",").map((s) => s.trim()).filter(Boolean),
  };
}
