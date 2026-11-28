import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { asKeyring, type Keyring } from "../keyring.js";
import pg from "pg";
import type { Request, RequestHandler } from "express";
import { Store } from "../store.js";
import { mutationContext, drainMutationWrites } from "./context.js";
import { runMigrations } from "./migrate.js";
import { auditEntryHash, auditGenesis } from "../integrity.js";
import { accrueClock } from "../assessment.js";

const EXCLUDED = new Set(["pepper", "healthSnap", "redisDown", "presence", "liveViewers", "liveSignals"]);
// State added after checkpoints already existed: older checkpoints keep the defaults.
const ADDITIVE_MAPS = new Set(["agentCapabilities", "assessments", "candidateAccess", "examAttempts",
  "eventsIngested", "cameraFlags", "auditFlushed", "triageItems", "triageSampledAt",
  "mediaGrants", "mediaRevocations", "privacy", "resultMarks", "resultReleases", "workerBaselines", "workerCredentials", "clips"]);
/** Audit rows kept in memory after they are committed to audit_action. */
export const AUDIT_RETAIN = 2000;
const QUEUE_LIMIT = 128;
/** Unauthenticated bootstrap requests (development login) may only use part of the queue. */
const PUBLIC_QUEUE_LIMIT = 32;
/**
 * One-time credential exchanges (enrollment, phone pairing, candidate join) and all other
 * writes each keep this many slots the other side can never take: a burst of staff or
 * candidate writes cannot block a room enrolling, and a burst of enrollments (a whole
 * cohort at once) cannot block staff.
 */
const RESERVED_SLOTS = 16;
/** A checkpointed request that has not finished by then is cancelled and rolled back. */
const REQUEST_TIMEOUT_MS = 30_000;
const READ_WAIT_LIMIT = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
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
  store.afterRestore();
}

/** Seal with the current checkpoint key: `v2.<key id>.<iv>.<tag>.<data>`. */
export function sealState(state: State, keys: Keyring | string): string {
  const { id, key } = asKeyring(keys).current("checkpoint");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("checkpoint:" + id));
  const data = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  return ["v2", id, iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}

function decrypt(key: Buffer, iv: string, tag: string, data: string, aad?: string): State {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"));
}

/**
 * Open a checkpoint. `v2` names its key; `v1` (no key id) predates the keyring
 * and is opened with the legacy SESSION_SECRET derivation. The next write
 * always re-seals with the current key.
 */
export function openState(encoded: string, keys: Keyring | string): State {
  const ring = asKeyring(keys);
  const parts = encoded.split(".");
  if (parts[0] === "v2" && parts.length === 5) {
    const [, id, iv, tag, data] = parts;
    const key = ring.find("checkpoint", id);
    if (!key) throw new Error(`checkpoint key ${id} is not configured (set CHECKPOINT_KEY_PREVIOUS)`);
    return decrypt(key, iv, tag, data, "checkpoint:" + id);
  }
  const [version, iv, tag, data] = parts;
  if (version !== "v1" || parts.length !== 4 || !iv || !tag || !data) throw new Error("unsupported checkpoint format");
  let failure: unknown;
  for (const key of ring.legacy("checkpoint")) {
    try { return decrypt(key, iv, tag, data); } catch (error) { failure = error; }
  }
  throw failure ?? new Error("legacy checkpoint could not be opened");
}

/** Single-instance coordinator. Refuses a second writer instead of splitting state. */
export class DurableStore {
  private client: pg.Client;
  private chain: Promise<unknown> = Promise.resolve();
  private unavailable = false;
  private owned = false;
  private queued = 0;
  private publicQueued = 0;
  private credentialQueued = 0;
  private writing = false;
  /** Contexts of write transactions that are still open (normally at most one). */
  private active = new WeakSet<object>();
  private readers: Array<() => void> = [];
  private secret: Keyring;
  constructor(private store: Store, private databaseUrl: string, secret: Keyring | string) {
    this.secret = asKeyring(secret);
    this.client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000,
      statement_timeout: 15_000, query_timeout: 20_000 });
    this.client.on("error", () => { this.unavailable = true; });
    this.client.on("end", () => { this.unavailable = true; this.owned = false; });
    // Read-path audit rows (thumbnail views) wait for the next transaction instead of
    // racing whichever transaction happens to be open.
    store.deferReadAudit = true;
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
    const saved = await this.client.query(`SELECT body, (extract(epoch from alive_at) * 1000)::float8 AS alive
      FROM control_checkpoint WHERE id = 1`);
    if (saved.rows.length) restoreStore(this.store, openState(saved.rows[0].body, this.secret));
    const alive = saved.rows[0]?.alive;
    this.store.serverAliveAt = typeof alive === "number" && Number.isFinite(alive) ? Math.round(alive) : undefined;
    // A restarted process has no connected devices or viewers.
    this.store.presence.clear();
    this.store.liveViewers.clear();
    for (const session of this.store.sessions.values()) session.connectivity = "offline";
    // Credit the outage now, measured from the last durable heartbeat; this also
    // re-seals a legacy checkpoint with the current key.
    await this.run(() => {
      const now = Date.now();
      for (const attempt of this.store.examAttempts.values()) if (!attempt.receipt) accrueClock(this.store, attempt, now);
    });
    } catch (error) {
      this.unavailable = true;
      this.owned = false;
      await this.client.end().catch(() => undefined);
      throw error;
    }
  }

  get available(): boolean { return this.owned && !this.unavailable; }

  /** True when audit rows are waiting to be copied into audit_action. */
  get auditPending(): boolean {
    return this.store.auditInbox.length > 0 || this.store.audit.length > Math.min(this.store.auditFlushed, this.store.audit.length);
  }

  /** Durable liveness heartbeat (application clock), outside the checkpoint. */
  async beat(at = Date.now()): Promise<void> {
    if (!this.available || this.writing) return;
    await this.client.query("UPDATE control_checkpoint SET alive_at = to_timestamp($1::double precision / 1000) WHERE id = 1", [at]);
  }

  run<T>(operation: () => T | Promise<T>, lane: Lane = "normal"): Promise<T> {
    // A write issued from inside the running write would queue behind itself forever.
    // (Callbacks scheduled from a finished transaction inherit its context; those may queue normally.)
    const current = mutationContext.getStore();
    if (current && this.active.has(current)) return Promise.reject(Object.assign(new Error("nested control-plane write refused: already inside a write transaction"), { code: "UNAVAILABLE" }));
    if (this.queued >= QUEUE_LIMIT) return Promise.reject(new Error("control-plane mutation queue is full"));
    if ((lane === "credential" ? this.credentialQueued : this.queued - this.credentialQueued) >= QUEUE_LIMIT - RESERVED_SLOTS) {
      return Promise.reject(new Error("control-plane mutation queue is full"));
    }
    if (lane === "public" && this.publicQueued >= PUBLIC_QUEUE_LIMIT) return Promise.reject(new Error("control-plane public queue is full"));
    this.queued += 1;
    if (lane === "public") this.publicQueued += 1;
    if (lane === "credential") this.credentialQueued += 1;
    const job = this.chain.then(async () => {
      if (!this.available) throw new Error("Database ownership lost; restart required");
      this.writing = true;
      let entered: object | undefined;
      try {
        return await this.transaction(() => {
          entered = mutationContext.getStore();
          if (entered) this.active.add(entered);
          return operation();
        });
      } finally {
        if (entered) this.active.delete(entered);
        this.writing = false;
        // Readers waiting for a consistent view run before the next write starts.
        for (const reader of this.readers.splice(0)) reader();
      }
    });
    this.chain = job.catch(() => undefined).finally(() => {
      this.queued -= 1;
      if (lane === "public") this.publicQueued -= 1;
      if (lane === "credential") this.credentialQueued -= 1;
    });
    return job;
  }

  private async transaction<T>(operation: () => T | Promise<T>): Promise<T> {
    const before = captureStore(this.store);
    const rollback: Array<() => Promise<void>> = [];
    // Read-path audit rows join this transaction; they go back to the inbox on rollback.
    const inbox = this.store.auditInbox.splice(0);
    this.store.audit.push(...inbox);
    let committing = false;
    const ephemeral = structuredClone({ presence: this.store.presence, liveViewers: this.store.liveViewers,
      healthSnap: this.store.healthSnap, redisDown: this.store.redisDown });
    try {
      await this.client.query("BEGIN");
      const result = await mutationContext.run({ client: this.client, pending: [], rollback }, async () => {
        const result = await operation();
        await drainMutationWrites();
        await this.flushAudit();
        await this.client.query(`INSERT INTO control_checkpoint (id, body, alive_at) VALUES (1, $1, to_timestamp($2::double precision / 1000))
          ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, updated_at = now(), alive_at = EXCLUDED.alive_at`,
        [sealState(captureStore(this.store), this.secret), Date.now()]);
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
      this.store.auditInbox.unshift(...inbox);
      throw error;
    }
  }

  /**
   * Copy new audit rows into the append-only audit_action table inside the same
   * transaction, then keep only a recent window in memory (and in the checkpoint).
   * Rows are hash-chained per organisation (chain_seq, prev_hash, entry_hash);
   * the single writer makes the order deterministic. Only rows actually inserted
   * advance the watermark.
   */
  private async flushAudit(): Promise<void> {
    const store = this.store;
    const from = Math.min(store.auditFlushed, store.audit.length);
    const fresh = store.audit.slice(from);
    const end = from + fresh.length;
    if (fresh.length) {
      const rows = fresh.map((row) => {
        const validOrg = typeof row.orgId === "string" && UUID.test(row.orgId);
        const validActor = row.actorId === undefined || (typeof row.actorId === "string" && UUID.test(row.actorId));
        return {
          org_id: validOrg ? row.orgId : NIL_UUID,
          actor_id: validActor ? row.actorId ?? null : null,
          action: String(row.action),
          // Keep identifiers that do not fit the typed columns inside the payload.
          payload: JSON.parse(JSON.stringify(validOrg && validActor ? row.payload ?? null : { value: row.payload ?? null, org: row.orgId ?? null, actor: row.actorId ?? null }) ?? "null"),
          chain_seq: 0, prev_hash: "", entry_hash: "",
        };
      });
      const orgs = [...new Set(rows.map((row) => row.org_id))];
      const heads = new Map<string, { seq: number; hash: string }>();
      const found = await this.client.query(`SELECT DISTINCT ON (org_id) org_id, chain_seq, entry_hash FROM audit_action
        WHERE org_id = ANY($1::uuid[]) AND chain_seq IS NOT NULL ORDER BY org_id, chain_seq DESC`, [orgs]);
      for (const head of found.rows) heads.set(head.org_id, { seq: Number(head.chain_seq), hash: head.entry_hash });
      for (const row of rows) {
        const head = heads.get(row.org_id) ?? { seq: 0, hash: auditGenesis(row.org_id) };
        row.chain_seq = head.seq + 1;
        row.prev_hash = head.hash;
        row.entry_hash = auditEntryHash({ orgId: row.org_id, seq: row.chain_seq, actorId: row.actor_id, action: row.action, payload: row.payload, prevHash: row.prev_hash });
        heads.set(row.org_id, { seq: row.chain_seq, hash: row.entry_hash });
      }
      await this.client.query(`INSERT INTO audit_action (org_id, actor_id, action, payload, chain_seq, prev_hash, entry_hash)
        SELECT org_id, actor_id, action, COALESCE(payload, 'null'::jsonb), chain_seq, prev_hash, entry_hash
        FROM jsonb_to_recordset($1::jsonb) AS row(org_id uuid, actor_id uuid, action text, payload jsonb, chain_seq bigint, prev_hash text, entry_hash text)
        ORDER BY chain_seq`, [JSON.stringify(rows)]);
    }
    // Trim only rows that are already flushed; anything appended after the slice stays pending.
    const drop = Math.min(Math.max(0, store.audit.length - AUDIT_RETAIN), end);
    if (drop) store.audit = store.audit.slice(drop);
    store.auditFlushed = end - drop;
  }

  /**
   * Consistent read without a checkpoint. Reads never occupy write-queue slots;
   * while a write transaction is open they wait for it so they never observe
   * uncommitted state, then run before the next write begins.
   */
  read<T>(operation: () => T): Promise<T> {
    const execute = (): T => {
      if (!this.available) throw new Error("Database ownership lost; restart required");
      return operation();
    };
    // A read issued from inside the running write (same async context) must not wait on itself.
    if (!this.writing || mutationContext.getStore()) {
      try { return Promise.resolve(execute()); } catch (error) { return Promise.reject(error); }
    }
    if (this.readers.length >= READ_WAIT_LIMIT) return Promise.reject(new Error("control-plane read queue is full"));
    return new Promise<T>((resolve, reject) => {
      this.readers.push(() => { try { resolve(execute()); } catch (error) { reject(error); } });
    });
  }

  middleware(admit?: Admit): RequestHandler {
    return checkpointMiddleware(this, admit);
  }

  async close(): Promise<void> {
    await this.chain;
    await this.client.end();
  }
}

export type Lane = "normal" | "public" | "credential";
export type Admission = { lane: Lane } | { status: number; code: string; error: string };
export type Admit = (req: Request) => Admission;

/** Routes that run their own network I/O first and enter the write queue only for the state change. */
const SELF_MANAGED: Array<[string, RegExp]> = [
  ["GET", /^\/api\/v1\/auth\/callback$/],
  ["POST", /^\/api\/v1\/auth\/step-up$/],
  // Candidate export: snapshot on the read path, ZIP built outside the queue, audit as a short write (privacy.ts).
  ["POST", /^\/api\/v1\/enrollments\/[^/]+\/export$/],
];
/** POST routes that only read state (the AI worker's screen-code check, about once a second per phone). */
const READ_ONLY_POSTS = [
  /^\/api\/v1\/exams\/[^/]+\/worker\/screen-code-check$/,
];
/** GET routes that change durable state and therefore need a checkpoint. */
const MUTATING_GETS = [
  /^\/api\/v1\/exams\/[^/]+\/submissions$/, // settles expired attempts
  /^\/api\/v1\/media\/[^/]+\/content$/, // full evidence views are audited immediately
  /^\/api\/v1\/candidate\/beacon-schedule$/, // issued chirps are stored for later matching
  /^\/api\/v1\/desktop\/[^/]+\/beacon-schedule$/, // the laptop's own schedule: the same chirp store
];

/**
 * Path as Express routes it with its defaults (case-insensitive, non-strict): lower case and
 * without one trailing slash. Classification must follow the same rules as routing, or an
 * alias such as `/api/v1/auth/step-up/` reaches a handler under the wrong queue policy.
 */
export function routeKey(path: string): string {
  const lower = path.toLowerCase();
  return lower.length > 1 && lower.endsWith("/") ? lower.slice(0, -1) : lower;
}

const selfManaged = (method: string, key: string) => SELF_MANAGED.some(([m, pattern]) => m === method && pattern.test(key));

/** Whether a request enters the serialized checkpoint transaction. */
export function isCheckpointedRequest(method: string, rawPath: string): boolean {
  const path = routeKey(rawPath);
  if (!path.startsWith("/api/")) return false;
  if (selfManaged(method, path)) return false;
  if (method === "GET" || method === "HEAD") return MUTATING_GETS.some((pattern) => pattern.test(path));
  if (method === "POST" && READ_ONLY_POSTS.some((pattern) => pattern.test(path))) return false;
  return true;
}

/**
 * Routes API requests: reads use the consistent read path with no checkpoint;
 * writes are admitted (authenticated) first and only then enter the single
 * serialized checkpoint transaction.
 */
export function checkpointMiddleware(gate: Pick<DurableStore, "run" | "read">, admit?: Admit,
  options: { timeoutMs?: number } = {}): RequestHandler {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return (req, res, next) => {
    const key = routeKey(req.path);
    if (!key.startsWith("/api/")) return next();
    if (selfManaged(req.method, key)) return next();
    if (!isCheckpointedRequest(req.method, req.path)) {
      void gate.read(next).catch(() => {
        if (!res.headersSent) res.status(503).json({ code: "UNAVAILABLE", error: "The service is temporarily unavailable." });
      });
      return;
    }
    const admission = admit ? admit(req) : { lane: "normal" as const };
    if ("status" in admission) {
      res.status(admission.status).json({ code: admission.code, error: admission.error });
      return;
    }
    const originalEnd = res.end.bind(res);
    let args: unknown[] = [];
    void gate.run(() => new Promise<void>((resolve, reject) => {
      let cancelled = req.aborted;
      // Disconnecting a caller must not detach an in-flight async handler from
      // its transaction: keep ownership until it completes, then roll it back.
      // A handler that never completes is cut off at the deadline and rolled back,
      // so one stuck request cannot hold the single write queue forever.
      const timeout = setTimeout(() => {
        cancelled = true;
        res.destroy();
        reject(new Error(`request exceeded ${timeoutMs} ms inside the write transaction`));
      }, timeoutMs);
      req.once("aborted", () => { cancelled = true; });
      res.end = ((...endArgs: unknown[]) => {
        args = endArgs;
        clearTimeout(timeout);
        if (cancelled || res.statusCode >= 500) reject(new Error("request cancelled or failed before commit"));
        else resolve();
        return res;
      }) as typeof res.end;
      next();
    }), admission.lane).then(() => {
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

/** Recompute one organisation's audit chain; reports the first row that does not hold. */
export async function verifyAuditChain(client: Pick<pg.Client, "query">, orgId: string) {
  const { rows } = await client.query(`SELECT id, org_id, actor_id, action, payload, chain_seq, prev_hash, entry_hash
    FROM audit_action WHERE org_id = $1 AND chain_seq IS NOT NULL ORDER BY chain_seq`, [orgId]);
  let prev = auditGenesis(orgId);
  // The retention job may prune the oldest entries (retention.ts). The chain then starts at the first
  // kept entry, anchored by a later, itself chained, `retention.audit_pruned` entry naming that boundary.
  let start = 1;
  const first = rows[0];
  if (first && Number(first.chain_seq) !== 1) {
    const boundary = Number(first.chain_seq) - 1;
    const anchored = rows.some((row) => row.action === "retention.audit_pruned" && Number(row.payload?.through_seq) === boundary
      && row.payload?.anchor_hash === first.prev_hash);
    if (anchored) { start = Number(first.chain_seq); prev = first.prev_hash; }
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const bad = (reason: string) => ({ ok: false as const, length: rows.length, firstBad: { id: String(row.id), chainSeq: Number(row.chain_seq), reason } });
    if (Number(row.chain_seq) !== start + i) return bad(`expected chain_seq ${start + i}`);
    if (row.prev_hash !== prev) return bad("prev_hash does not link to the previous entry");
    const expected = auditEntryHash({ orgId, seq: Number(row.chain_seq), actorId: row.actor_id, action: row.action, payload: row.payload, prevHash: row.prev_hash });
    if (expected !== row.entry_hash) return bad("entry_hash does not match the entry contents");
    prev = row.entry_hash;
  }
  return { ok: true as const, length: rows.length, head: prev, ...(start > 1 ? { prunedThrough: start - 1 } : {}) };
}
