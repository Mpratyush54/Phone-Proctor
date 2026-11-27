import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import pg from "pg";
import type { RequestHandler } from "express";
import { Store } from "../store.js";
import { mutationContext, drainMutationWrites } from "./context.js";
import { runMigrations } from "./migrate.js";

const EXCLUDED = new Set(["pepper", "healthSnap", "redisDown", "presence", "liveViewers"]);
const ADDITIVE_MAPS = new Set(["agentCapabilities", "assessments", "candidateAccess", "examAttempts"]);
type State = Record<string, unknown>;

export function captureStore(store: Store): State {
  const state: State = {};
  for (const [key, value] of Object.entries(store)) {
    if (EXCLUDED.has(key)) continue;
    state[key] = value instanceof Map ? { map: [...value] }
      : value instanceof Set ? { set: [...value] } : value;
  }
  // Detach nested rows so rollback cannot retain mutated object references.
  return structuredClone(state);
}

export function restoreStore(store: Store, state: State): void {
  const target = store as unknown as State;
  for (const key of Object.keys(captureStore(store))) {
    if (!(key in state)) {
      // Additive migration from checkpoints written before agent prechecks existed.
      if (ADDITIVE_MAPS.has(key)) continue;
      throw new Error(`checkpoint missing state: ${key}`);
    }
    const current = target[key];
    const value = state[key] as { map?: Array<[unknown, unknown]>; set?: unknown[] };
    if (current instanceof Map) {
      if (!Array.isArray(value?.map)) throw new Error(`invalid checkpoint map: ${key}`);
      target[key] = new Map(value.map);
    } else if (current instanceof Set) {
      if (!Array.isArray(value?.set)) throw new Error(`invalid checkpoint set: ${key}`);
      target[key] = new Set(value.set);
    } else {
      target[key] = structuredClone(value);
    }
  }
}

export function sealState(state: State, secret: string): string {
  const key = createHash("sha256").update("phone-proctor/checkpoint/v1:" + secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}

export function openState(encoded: string, secret: string): State {
  const [version, iv, tag, data] = encoded.split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("unsupported checkpoint format");
  const key = createHash("sha256").update("phone-proctor/checkpoint/v1:" + secret).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"));
}

/** Single-instance coordinator. Refuses a second writer instead of splitting state. */
export class DurableStore {
  private client: pg.Client;
  private chain: Promise<unknown> = Promise.resolve();
  private unavailable = false;
  private owned = false;
  private queued = 0;
  constructor(private store: Store, private databaseUrl: string, private secret: string) {
    this.client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000,
      statement_timeout: 15_000, query_timeout: 20_000 });
    this.client.on("error", () => { this.unavailable = true; });
    this.client.on("end", () => { this.unavailable = true; this.owned = false; });
  }

  async initialize(): Promise<void> {
    try {
    await this.client.connect();
    const lock = await this.client.query("SELECT pg_try_advisory_lock(190749, 1) AS acquired");
    if (!lock.rows[0].acquired) {
      throw new Error("Another control-plane instance owns this database. Run one unified server.");
    }
    this.owned = true;
    await runMigrations(this.databaseUrl, true);
    await this.client.query(`CREATE TABLE IF NOT EXISTS control_checkpoint (
      id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const saved = await this.client.query("SELECT body FROM control_checkpoint WHERE id = 1");
    if (saved.rows.length) restoreStore(this.store, openState(saved.rows[0].body, this.secret));
    // A restarted process has no connected devices or viewers.
    this.store.presence.clear();
    this.store.liveViewers.clear();
    for (const session of this.store.sessions.values()) session.connectivity = "offline";
    await this.run(() => undefined);
    } catch (error) {
      this.unavailable = true;
      this.owned = false;
      await this.client.end().catch(() => undefined);
      throw error;
    }
  }

  get available(): boolean { return this.owned && !this.unavailable; }

  run<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.queued >= 128) return Promise.reject(new Error("control-plane mutation queue is full"));
    this.queued += 1;
    const job = this.chain.then(async () => {
      if (!this.available) throw new Error("Database ownership lost; restart required");
      const before = captureStore(this.store);
      const rollback: Array<() => Promise<void>> = [];
      let committing = false;
      const ephemeral = structuredClone({ presence: this.store.presence, liveViewers: this.store.liveViewers,
        healthSnap: this.store.healthSnap, redisDown: this.store.redisDown });
      try {
        await this.client.query("BEGIN");
        const result = await mutationContext.run({ client: this.client, pending: [], rollback }, async () => {
          const result = await operation();
          await drainMutationWrites();
          await this.client.query(`INSERT INTO control_checkpoint (id, body) VALUES (1, $1)
            ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
          [sealState(captureStore(this.store), this.secret)]);
          return result;
        });
        committing = true;
        await this.client.query("COMMIT");
        return result;
      } catch (error) {
        const rolledBack = await this.client.query("ROLLBACK").then(() => true, () => false);
        if (!rolledBack || committing) this.unavailable = true;
        // A lost COMMIT response can mean PostgreSQL committed. Keep the files
        // for reconciliation instead of deleting potentially referenced evidence.
        if (rolledBack && !committing) await Promise.allSettled(rollback.map((undo) => undo()));
        restoreStore(this.store, before);
        Object.assign(this.store, ephemeral);
        throw error;
      }
    });
    this.chain = job.catch(() => undefined).finally(() => { this.queued -= 1; });
    return job;
  }

  read<T>(operation: () => T): Promise<T> {
    if (this.queued >= 128) return Promise.reject(new Error("control-plane queue is full"));
    this.queued += 1;
    const job = this.chain.then(() => {
      if (!this.available) throw new Error("Database ownership lost; restart required");
      return operation();
    });
    this.chain = job.catch(() => undefined).finally(() => { this.queued -= 1; });
    return job;
  }

  middleware(): RequestHandler {
    return (req, res, next) => {
      if (!req.path.startsWith("/api/")) return next();
      if (["GET", "HEAD"].includes(req.method) && (req.path === "/api/v1/candidate/assessment" || /^\/api\/v1\/exams\/[^/]+\/live-desk$/.test(req.path))) {
        void this.read(next).catch(() => {
          if (!res.headersSent) res.status(503).json({ code: "UNAVAILABLE", error: "Exam status is temporarily unavailable." });
        });
        return;
      }
      const originalEnd = res.end.bind(res);
      let args: unknown[] = [];
      void this.run(() => new Promise<void>((resolve, reject) => {
        let cancelled = req.aborted;
        // Disconnecting a caller must not detach an in-flight async handler from
        // its transaction. Keep ownership until it completes, then roll it back.
        const timeout = setTimeout(() => { cancelled = true; res.destroy(); }, 30_000);
        req.once("aborted", () => { cancelled = true; });
        res.end = ((...endArgs: unknown[]) => {
          args = endArgs;
          clearTimeout(timeout);
          if (cancelled || res.statusCode >= 500) reject(new Error("request cancelled or failed before commit"));
          else resolve();
          return res;
        }) as typeof res.end;
        next();
      })).then(() => {
        res.end = originalEnd;
        (originalEnd as (...endArgs: unknown[]) => unknown)(...args);
      }).catch(() => {
        res.end = originalEnd;
        if (res.destroyed) return;
        if (res.headersSent) { res.destroy(); return; }
        res.removeHeader("set-cookie");
        res.removeHeader("content-length");
        res.removeHeader("location");
        res.status(503).json({ code: "UNAVAILABLE", error: "Changes could not be saved. Retry when the service is available." });
      });
    };
  }

  async close(): Promise<void> {
    await this.chain;
    await this.client.end();
  }
}
