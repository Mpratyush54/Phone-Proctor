import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { asKeyring, type Keyring } from "../keyring.js";
import pg from "pg";
import type { Request, RequestHandler } from "express";
import { Store } from "../store.js";
import { assertJobLive, mutationContext, drainMutationWrites, settledError } from "./context.js";
import { runMigrations } from "./migrate.js";
import { auditEntryHash, auditGenesis } from "../integrity.js";
import { accrueClock } from "../assessment.js";
import { Dirty, StoreTracker, trackerOf, type Recorder } from "./tracking.js";
import { assemble, IncrementalModel, isManifest, readRows, writePlan, type Manifest } from "./incremental.js";

export const CHECKPOINT_EXCLUDED: ReadonlySet<string> = new Set(["pepper", "healthSnap", "redisDown", "presence", "liveViewers", "liveSignals",
  // Configuration set from AppConfig at startup, not state (network.ts development bypass).
  "networkDevelopment"]);
// State added after checkpoints already existed: older checkpoints keep the defaults.
const ADDITIVE_MAPS = new Set(["agentCapabilities", "assessments", "candidateAccess", "candidateCredentials", "examAttempts",
  "eventsIngested", "cameraFlags", "auditFlushed", "triageItems", "triageSampledAt",
  "mediaGrants", "mediaRevocations", "mediaTombstones", "privacy", "resultMarks", "resultReleases", "workerBaselines", "workerCredentials", "clips",
  "codeGrades", "codeRuns", "codeSimilarity"]);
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
/** How long a cancelled request may still take to finish before its batch fails and the instance restarts (#131). */
const REQUEST_GRACE_MS = 15_000;
const READ_WAIT_LIMIT = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
type State = Record<string, unknown>;

/** Checkpointed top-level state: everything enumerable except process-local fields; Maps and Sets as arrays. */
function checkpointed(store: Store): State {
  const state: State = {};
  // With write tracking installed, read the plain collections (no proxies, nothing recorded).
  const tracker = trackerOf(store);
  const entries = tracker ? tracker.fields().map((key) => [key, tracker.current(key)] as const) : Object.entries(store);
  for (const [key, value] of entries) {
    if (CHECKPOINT_EXCLUDED.has(key)) continue;
    state[key] = value instanceof Map ? { map: [...value] }
      : value instanceof Set ? { set: [...value] } : value;
  }
  return state;
}

export function captureStore(store: Store): State {
  // Detach nested rows so rollback cannot retain mutated object references.
  return structuredClone(checkpointed(store));
}

/**
 * The checkpoint body as JSON, produced once per transaction. The same string is the
 * in-memory rollback point (the checkpoint already round-trips through JSON on restart)
 * and, sealed, the durable checkpoint.
 */
export function serializeStore(store: Store): string {
  return JSON.stringify(checkpointed(store));
}

/** Restore from a serialized checkpoint body (fresh objects: nothing to clone). */
export function restoreSerialized(store: Store, body: string): void {
  restoreStore(store, JSON.parse(body) as State, { owned: true });
}

/**
 * `owned`: the caller hands over `state` (freshly parsed), so its values are used as they are
 * instead of being cloned again.
 */
export function restoreStore(store: Store, state: State, options: { owned?: boolean } = {}): void {
  const target = store as unknown as State;
  // List the checkpointed keys without copying any state.
  for (const key of Object.keys(store)) {
    if (CHECKPOINT_EXCLUDED.has(key)) continue;
    if (!(key in state)) {
      // Additive migration: a map or set added after this checkpoint was written keeps its empty
      // default (an upgrade must never refuse to start on existing data). A missing scalar is still
      // an error: it cannot be told apart from a corrupt checkpoint.
      if (ADDITIVE_MAPS.has(key) || target[key] instanceof Map || target[key] instanceof Set) continue;
      throw new Error(`checkpoint missing state: ${key}`);
    }
    const current = target[key];
    const value = state[key] as { map?: Array<[unknown, unknown]>; set?: unknown[] };
    if (current instanceof Map) {
      if (!Array.isArray(value?.map)) throw new Error(`invalid checkpoint map: ${key}`);
      target[key] = new Map(options.owned ? value.map : structuredClone(value.map));
    } else if (current instanceof Set) {
      if (!Array.isArray(value?.set)) throw new Error(`invalid checkpoint set: ${key}`);
      target[key] = new Set(options.owned ? value.set : structuredClone(value.set));
    } else {
      target[key] = options.owned ? value : structuredClone(value);
    }
  }
  store.afterRestore();
}

/** Process-local state that is not checkpointed but is put back when a write rolls back. */
function ephemeralOf(store: Store) {
  return structuredClone({ presence: store.presence, liveViewers: store.liveViewers, healthSnap: store.healthSnap, redisDown: store.redisDown });
}

/** Seal with the current checkpoint key: `v2.<key id>.<iv>.<tag>.<data>`. */
export function sealState(state: State, keys: Keyring | string): string {
  return sealSerialized(JSON.stringify(state), keys);
}

/** Seal an already serialized checkpoint body. */
export function sealSerialized(body: string, keys: Keyring | string): string {
  const { id, key } = asKeyring(keys).current("checkpoint");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("checkpoint:" + id));
  const data = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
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

/** What a caller of DurableStore.run can ask of the write queue. */
export interface RunOptions {
  /** Shed the job (503, `OVERLOADED`) instead of running it once it has waited this long in the queue. */
  maxWaitMs?: number;
  /** Checked just before the job runs: true skips it (the caller went away). */
  cancelled?: () => boolean;
}

export interface DurableOptions {
  /**
   * Group commit: when the queue is idle, wait this long for more writes before opening the
   * transaction. Under load the next batch starts as soon as the previous one commits.
   */
  groupCommitMs?: number;
  /** Most jobs in one transaction. */
  maxBatch?: number;
  /** After losing PostgreSQL or the advisory lock, keep trying to reconnect for this long, then give up. */
  reconnectMs?: number;
  /** STANDBY: how often to retry the advisory lock while another instance owns the database. */
  standbyPollMs?: number;
  /** How often an idle owner checks that its connection is alive and still holds the lock. */
  watchdogMs?: number;
  /**
   * Called when the durable store cannot recover (reconnect failed within `reconnectMs`, another
   * instance took the lock, or the checkpoint changed underneath). The default exits the process
   * non-zero so a supervisor restarts it from the durable checkpoint.
   */
  onFatal?: (error: Error) => void;
  /** Connection factory (tests substitute a fake client). */
  client?: () => pg.Client;
  /** Test hook called at named points of a commit (crash injection). */
  fault?: (point: string) => void;
}

/** Shed queued HTTP writes that waited longer than this before they start (overload, not a hang). */
export const QUEUE_MAX_WAIT_MS = 7_000;
/**
 * A candidate's submit waits longer before it is shed (#154 item 3). It is the one write a candidate
 * must get through, once per exam, and idempotent; in an end-of-exam burst almost every queued job is
 * a submit, so jumping the queue would not help, but shedding one after 7 s sends it to the back
 * of the queue again on the page's retry. Kept under the page's 30 s submit timeout (Candidate.tsx).
 */
export const SUBMIT_QUEUE_MAX_WAIT_MS = 20_000;
const SUBMIT_ROUTE = "/api/v1/candidate/submit";
const GROUP_COMMIT_MS = Number(process.env.CHECKPOINT_GROUP_COMMIT_MS ?? 100);
const MAX_BATCH = 32;
const RECONNECT_MS = Number(process.env.DATABASE_RECONNECT_MS ?? 30_000);
const ADVISORY_LOCK = "SELECT pg_try_advisory_lock(190749, 1) AS acquired";

type Job = {
  operation: () => unknown;
  /** Runs a callback in the caller's async context (as the old promise-chain queue did). */
  context: <R>(callback: () => R) => R;
  lane: Lane;
  queuedAt: number;
  options: RunOptions;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

const overloaded = () => Object.assign(new Error("control-plane write waited too long in the queue"), { code: "OVERLOADED", retryAfterS: 2 });
/** A full write queue is overload too (#144 Q1): 503 `OVERLOADED` with Retry-After, like a shed write. */
const queueFull = (which: string) => Object.assign(new Error(`control-plane ${which} queue is full`), { code: "OVERLOADED", retryAfterS: 2 });

/**
 * Seconds to wait before retrying a write the queue refused under load (shed after waiting too
 * long, or a full queue), or undefined for any other failure. Shared by the queue middleware and
 * shedError (app.ts), so both answer 503 `OVERLOADED` with the same Retry-After.
 */
export function shedRetryAfterS(error: unknown): number | undefined {
  const row = error as { code?: unknown; message?: unknown; retryAfterS?: unknown } | null;
  const shed = row?.code === "OVERLOADED" || (typeof row?.message === "string" && /queue is full/.test(row.message));
  if (!shed) return undefined;
  return typeof row?.retryAfterS === "number" && row.retryAfterS > 0 ? Math.ceil(row.retryAfterS) : 2;
}
const cancelledError = () => Object.assign(new Error("request was cancelled before it ran"), { code: "CANCELLED" });
const lostError = () => Object.assign(new Error("Database ownership lost; restart required"), { code: "UNAVAILABLE" });

/**
 * A job that could not be stopped (#131): rejecting with this fails its whole batch and stops the
 * instance (onFatal), because whatever the job still does to memory can no longer be undone.
 */
export const fatalJobError = (message: string) => Object.assign(new Error(message), { code: "WRITE_TIMEOUT", fatal: true as const });
const isFatalJobError = (error: unknown) => !!error && typeof error === "object" && (error as { fatal?: unknown }).fatal === true;

/** The job's view of the transaction's client: every query throws once the job has settled (#131). */
function guardedClient(client: pg.Client, token: { settled: boolean }): pg.Client {
  return new Proxy(client, {
    get(target, property) {
      if (property === "query") {
        return (...args: unknown[]) => {
          if (token.settled) throw settledError();
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Single-writer coordinator. Exactly one instance owns the database (session advisory lock);
 * a second instance either refuses to start or, in STANDBY, waits for the lock and takes over.
 *
 * Writes are group committed: queued jobs run one after another inside one PostgreSQL
 * transaction and one checkpoint write. Each job runs under its own SAVEPOINT and its own undo
 * record (tracking.ts: the prior values of what it touched, not a copy of the store), so a job
 * that fails is undone (database rows, memory and files) without touching the other jobs of its
 * batch; each caller gets its own result or error. The checkpoint is incremental (incremental.ts):
 * a batch rewrites only the rows of the entities its jobs touched.
 *
 * CHECKPOINT_VERIFY=1 (tests) compares the whole store after every rollback with the state before
 * the job, and the committed rows with the whole store after every commit, and reports any
 * difference as CHECKPOINT-VERIFY-MISMATCH.
 */
export class DurableStore {
  private client: pg.Client;
  private unavailable = false;
  private owned = false;
  private closing = false;
  private recovering?: Promise<void>;
  private queued = 0;
  private publicQueued = 0;
  private credentialQueued = 0;
  private writing = false;
  private queue: Job[] = [];
  private timer?: NodeJS.Timeout;
  private batch?: Promise<void>;
  private watchdog?: NodeJS.Timeout;
  /** Write tracking over the store's checkpointed fields (installed by initialize). */
  private tracker?: StoreTracker;
  /** What control_state holds, to plan each batch's rows. */
  private model?: IncrementalModel;
  private verify = process.env.CHECKPOINT_VERIFY === "1";
  /** Test hook: called at named points of a commit (crash injection). */
  private fault?: (point: string) => void;
  /** `updated_at` of the last checkpoint this instance committed (detects a foreign writer after a reconnect). */
  private committedStamp: string | undefined;
  /** Contexts of write transactions that are still open (normally at most one). */
  private active = new WeakSet<object>();
  private readers: Array<() => void> = [];
  private secret: Keyring;
  private options: Required<Omit<DurableOptions, "client" | "fault">>;
  private makeClient?: () => pg.Client;
  /** Counters for tests and the benchmark. */
  readonly stats = { batches: 0, jobs: 0, shed: 0, cancelled: 0, reconnects: 0,
    /** Checkpoint rows written, their JSON bytes, and full rewrites. */
    rows: 0, bytes: 0, fullWrites: 0, verifyFailures: 0 };
  constructor(private store: Store, private databaseUrl: string, secret: Keyring | string, options: DurableOptions = {}) {
    this.secret = asKeyring(secret);
    this.options = {
      groupCommitMs: options.groupCommitMs ?? GROUP_COMMIT_MS,
      maxBatch: options.maxBatch ?? MAX_BATCH,
      reconnectMs: options.reconnectMs ?? RECONNECT_MS,
      standbyPollMs: options.standbyPollMs ?? 1000,
      watchdogMs: options.watchdogMs ?? 5000,
      onFatal: options.onFatal ?? ((error) => {
        console.error("Control plane stopping: durable store unavailable:", error.message);
        process.exit(1);
      }),
    };
    this.makeClient = options.client;
    this.fault = options.fault;
    this.client = this.connection();
    // Read-path audit rows (thumbnail views) wait for the next transaction instead of
    // racing whichever transaction happens to be open.
    store.deferReadAudit = true;
  }

  private connection(): pg.Client {
    const client = this.makeClient?.() ?? new pg.Client({ connectionString: this.databaseUrl, connectionTimeoutMillis: 5000,
      statement_timeout: 15_000, query_timeout: 20_000, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
    client.on("error", () => { if (client === this.client) this.lost(); });
    client.on("end", () => { if (client === this.client) this.lost(); });
    return client;
  }

  /**
   * Take ownership and load the checkpoint. A second instance is refused unless `standby` is
   * set: then it retries the advisory lock every `standbyPollMs` until the owner goes away.
   */
  async initialize(options: { standby?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    try {
      if (options.standby) await this.waitForLock(options.signal);
      else {
        await this.client.connect();
        const lock = await this.client.query(ADVISORY_LOCK);
        if (!lock.rows[0].acquired) {
          throw new Error("Another control-plane instance owns this database. Run one unified server, or start this one in STANDBY.");
        }
      }
      this.owned = true;
      await runMigrations(this.databaseUrl, true);
      await this.client.query(`CREATE TABLE IF NOT EXISTS control_checkpoint (
        id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      const saved = await this.client.query(`SELECT body, (extract(epoch from alive_at) * 1000)::float8 AS alive, updated_at::text AS stamp
        FROM control_checkpoint WHERE id = 1`);
      const restored = saved.rows.length ? await this.load(saved.rows[0].body) : undefined;
      this.committedStamp = saved.rows[0]?.stamp;
      const alive = saved.rows[0]?.alive;
      this.store.serverAliveAt = typeof alive === "number" && Number.isFinite(alive) ? Math.round(alive) : undefined;
      this.tracker = this.installTracker();
      this.model = new IncrementalModel(this.tracker, this.secret);
      // No manifest (empty database, a deleted checkpoint or a legacy whole-store checkpoint) or rows
      // sealed with an older key: the first write rewrites every row with the current key.
      if (restored) {
        this.model.adopt(restored.manifest, restored.seqs);
        if (restored.stale) this.model.full = true;
      }
      // A restarted process has no connected devices or viewers.
      this.store.presence.clear();
      this.store.liveViewers.clear();
      // Credit the outage now, measured from the last durable heartbeat; this also
      // re-seals a legacy checkpoint with the current key.
      await this.run(() => {
        for (const session of this.store.sessions.values()) session.connectivity = "offline";
        const now = Date.now();
        // The restart itself dropped every laptop (#154 item 2): each one still offline is the
        // server's outage for the reconnect window, even when the restart was shorter than OUTAGE_GAP_MS.
        this.store.restartedAt = now;
        for (const attempt of this.store.examAttempts.values()) if (!attempt.receipt) accrueClock(this.store, attempt, now);
      });
      this.startWatchdog();
    } catch (error) {
      this.unavailable = true;
      this.owned = false;
      await this.client.end().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Restore from the sealed control_checkpoint body: a manifest plus control_state rows, or a legacy
   * whole-store checkpoint (returns undefined: everything is rewritten on the first write).
   */
  private async load(body: string): Promise<{ manifest: Manifest; seqs: Map<string, Map<unknown, number>>; stale: boolean } | undefined> {
    const opened = openState(body, this.secret);
    if (!isManifest(opened)) {
      restoreStore(this.store, opened, { owned: true });
      return undefined;
    }
    const current = this.secret.current("checkpoint").id;
    const { rows, keyIds } = await readRows(this.client, this.secret);
    const { state, seqs } = assemble(opened, rows);
    restoreStore(this.store, state, { owned: true });
    const stale = body.split(".")[1] !== current || [...keyIds].some((id) => id !== current);
    return { manifest: opened, seqs, stale };
  }

  /** STANDBY: hold a connection and retry the advisory lock until it is ours. */
  private async waitForLock(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted || this.closing) throw new Error("standby stopped before it took over");
      try {
        if (!this.connected) {
          this.client = this.connection();
          await this.client.connect();
          this.connected = true;
        }
        const lock = await this.client.query(ADVISORY_LOCK);
        if (lock.rows[0].acquired) return;
      } catch {
        this.connected = false;
        await this.client.end().catch(() => undefined);
      }
      await delay(this.options.standbyPollMs);
    }
  }
  private connected = false;

  get available(): boolean { return this.owned && !this.unavailable; }
  /** True while a lost connection is being re-established. */
  get reconnecting(): boolean { return !!this.recovering; }

  /** True when audit rows are waiting to be copied into audit_action. */
  get auditPending(): boolean {
    return this.store.auditInbox.length > 0 || this.store.audit.length > Math.min(this.store.auditFlushed, this.store.audit.length);
  }

  /** Durable liveness heartbeat (application clock), outside the checkpoint. */
  async beat(at = Date.now()): Promise<void> {
    if (!this.available || this.writing) return;
    await this.client.query("UPDATE control_checkpoint SET alive_at = to_timestamp($1::double precision / 1000) WHERE id = 1", [at]);
  }

  /** Write tracking over the store, refusing changes from jobs that already settled (#131). */
  private installTracker(): StoreTracker {
    const tracker = new StoreTracker(this.store, CHECKPOINT_EXCLUDED).install();
    tracker.guard = () => assertJobLive();
    return tracker;
  }

  /** Serialize the whole checkpointed state (CHECKPOINT_VERIFY only: the write path never does). */
  private capture(): string {
    return serializeStore(this.store);
  }

  /**
   * Rewrite every checkpoint row in the next transaction. For state changed outside a write (a test
   * seeding the store directly, an operator repair): such changes are invisible to write tracking.
   */
  checkpointAll(): Promise<void> {
    if (this.model) this.model.full = true;
    return this.run(() => undefined);
  }

  run<T>(operation: () => T | Promise<T>, lane: Lane = "normal", options: RunOptions = {}): Promise<T> {
    // A write issued from inside the running write would queue behind itself forever.
    // (Callbacks scheduled from a finished transaction inherit its context; those may queue normally.)
    const current = mutationContext.getStore();
    if (current && this.active.has(current)) return Promise.reject(Object.assign(new Error("nested control-plane write refused: already inside a write transaction"), { code: "UNAVAILABLE" }));
    if (this.queued >= QUEUE_LIMIT) return Promise.reject(queueFull("mutation"));
    if ((lane === "credential" ? this.credentialQueued : this.queued - this.credentialQueued) >= QUEUE_LIMIT - RESERVED_SLOTS) {
      return Promise.reject(queueFull("mutation"));
    }
    if (lane === "public" && this.publicQueued >= PUBLIC_QUEUE_LIMIT) return Promise.reject(queueFull("public"));
    this.queued += 1;
    if (lane === "public") this.publicQueued += 1;
    if (lane === "credential") this.credentialQueued += 1;
    return new Promise<T>((resolve, reject) => {
      // The job runs in the caller's async context, as it did when writes were a promise chain.
      this.queue.push({ operation, context: AsyncLocalStorage.snapshot(), lane, queuedAt: Date.now(), options,
        resolve: resolve as (value: unknown) => void, reject });
      this.schedule();
    });
  }

  private settle(job: Job) {
    this.queued -= 1;
    if (job.lane === "public") this.publicQueued -= 1;
    if (job.lane === "credential") this.credentialQueued -= 1;
  }

  private schedule(immediate = false) {
    if (this.batch || this.timer || !this.queue.length) return;
    const start = () => {
      this.timer = undefined;
      if (this.batch || !this.queue.length) return;
      const jobs = this.queue.splice(0, this.options.maxBatch);
      this.batch = this.runBatch(jobs).finally(() => {
        this.batch = undefined;
        // Writes that queued during this batch already waited: start the next one at once.
        this.schedule(true);
      });
    };
    this.timer = setTimeout(start, immediate ? 0 : this.options.groupCommitMs);
  }

  /** A job that should not run: waited too long, or its caller went away. */
  private skip(job: Job): Error | undefined {
    if (job.options.cancelled?.()) { this.stats.cancelled += 1; return cancelledError(); }
    if (job.options.maxWaitMs !== undefined && Date.now() - job.queuedAt > job.options.maxWaitMs) { this.stats.shed += 1; return overloaded(); }
    return undefined;
  }

  private async runBatch(jobs: Job[]): Promise<void> {
    const store = this.store;
    // Normally installed by initialize (tests may drive an instance they marked as owned).
    const tracker = this.tracker ??= this.installTracker();
    const model = this.model ??= new IncrementalModel(tracker, this.secret);
    const done: Array<{ job: Job; result: unknown; undo: Array<() => Promise<void>> }> = [];
    const settled = new Set<Job>();
    const fail = (job: Job, error: unknown) => { if (settled.has(job)) return; settled.add(job); this.settle(job); job.reject(error); };
    const runnable: Job[] = [];
    for (const job of jobs) {
      const skipped = this.skip(job);
      if (skipped) fail(job, skipped);
      else if (!this.available) fail(job, lostError());
      else runnable.push(job);
    }
    if (!runnable.length) return;
    this.writing = true;
    this.stats.batches += 1;
    const startEphemeral = ephemeralOf(store);
    // Read-path audit rows join this transaction; they go back to the inbox on rollback.
    const inbox = store.auditInbox.splice(0);
    // Undo records of everything this batch changed in memory, oldest first.
    const applied: Recorder[] = [];
    const dirty = new Dirty();
    let outside: Dirty | undefined;
    let committing = false;
    let fatalJob: unknown;
    try {
      await this.client.query("BEGIN");
      for (let index = 0; index < runnable.length; index++) {
        const job = runnable[index];
        // A job that waited behind its batch can still be shed or skipped before it starts.
        const skipped = this.skip(job);
        if (skipped) { fail(job, skipped); continue; }
        const ephemeral = ephemeralOf(store);
        const undo: Array<() => Promise<void>> = [];
        let entered: object | undefined;
        const before = this.verify ? this.capture() : undefined;
        await this.client.query("SAVEPOINT pp_job");
        const recorder = tracker.begin();
        // The job's cancel token (#131): once the job has settled, code still running in its async
        // context (a handler cut off at its deadline, a callback it scheduled) can neither query
        // through its client nor change tracked state, so nothing it does lands in a later job.
        const token = { settled: false };
        try {
          const context = { client: guardedClient(this.client, token), pending: [], rollback: undo, settled: () => token.settled };
          const result = await job.context(() => mutationContext.run(context, async () => {
            entered = mutationContext.getStore();
            if (entered) this.active.add(entered);
            const value = await job.operation();
            await drainMutationWrites();
            return value;
          }));
          token.settled = true;
          tracker.end();
          await this.client.query("RELEASE SAVEPOINT pp_job");
          done.push({ job, result, undo });
          applied.push(recorder);
          tracker.absorb(recorder, dirty);
          this.stats.jobs += 1;
        } catch (error) {
          token.settled = true;
          tracker.end();
          if (isFatalJobError(error)) {
            // The job could not be stopped: its handler may still change memory through references it
            // holds, which no undo record sees. Undo what it recorded and fail the whole batch; the
            // instance then stops (onFatal) and restarts from the last commit.
            this.undo([recorder]);
            Object.assign(store, ephemeral);
            await Promise.allSettled(undo.map((step) => step()));
            fatalJob = error;
            throw error;
          }
          // Undo only this job: its savepoint, its files and what it changed in memory.
          const undone = await this.client.query("ROLLBACK TO SAVEPOINT pp_job").then(() => true, () => false);
          this.undo([recorder]);
          Object.assign(store, ephemeral);
          if (before !== undefined) this.check(before, "failed job rollback");
          if (!undone) throw error;
          await Promise.allSettled(undo.map((step) => step()));
          fail(job, error);
        } finally {
          if (entered) this.active.delete(entered);
        }
      }
      if (!done.length && !inbox.length) {
        await this.client.query("ROLLBACK");
        return;
      }
      const flush = tracker.begin();
      applied.push(flush);
      try {
        store.audit.push(...inbox);
        await this.flushAudit();
      } finally { tracker.end(); }
      tracker.absorb(flush, dirty);
      // Changes made through the collections outside any job are written with this batch.
      outside = tracker.pending;
      tracker.pending = new Dirty();
      dirty.absorb(outside);
      const full = model.full;
      const plan = full ? await model.planFull(() => new Promise<void>((resolve) => setImmediate(resolve))) : model.plan(dirty);
      await writePlan(this.client, plan);
      this.fault?.("after-rows");
      const saved = await this.client.query(`INSERT INTO control_checkpoint (id, body, alive_at) VALUES (1, $1, to_timestamp($2::double precision / 1000))
        ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, updated_at = now(), alive_at = EXCLUDED.alive_at
        RETURNING updated_at::text AS stamp`, [sealState(plan.manifest as unknown as State, this.secret), Date.now()]);
      committing = true;
      this.fault?.("before-commit");
      await this.client.query("COMMIT");
      plan.apply();
      this.committedStamp = saved.rows[0]?.stamp;
      this.stats.rows += plan.upserts.length;
      this.stats.bytes += plan.bytes;
      if (full) this.stats.fullWrites += 1;
      if (this.verify) await this.verifyCommitted();
      for (const { job, result } of done) { settled.add(job); this.settle(job); job.resolve(result); }
    } catch (error) {
      tracker.end();
      const rolledBack = await this.client.query("ROLLBACK").then(() => true, () => false);
      // A lost COMMIT response can mean PostgreSQL committed. Keep the files
      // for reconciliation instead of deleting potentially referenced evidence.
      if (rolledBack && !committing) await Promise.allSettled(done.flatMap(({ undo }) => undo.map((step) => step())));
      this.undo(applied.reverse());
      Object.assign(store, startEphemeral);
      store.auditInbox.unshift(...inbox);
      if (outside) tracker.pending.absorb(outside);
      // Every job of the batch not yet answered fails with it: nothing of this batch was committed.
      for (const job of runnable) fail(job, error);
      if (fatalJob !== undefined) this.fatal(error instanceof Error ? error : new Error(String(error)));
      else if (!rolledBack || committing) this.lost();
    } finally {
      this.writing = false;
      // Readers waiting for a consistent view run before the next write starts.
      for (const reader of this.readers.splice(0)) reader();
    }
  }

  /**
   * Undo recorded changes, newest first. Only the derived indexes over the fields the undone jobs
   * touched are dropped (#131): the others still describe the store exactly.
   */
  private undo(recorders: Recorder[]) {
    const touched = new Set<string>();
    for (const recorder of recorders) {
      if (recorder.empty) continue;
      this.tracker!.undo(recorder);
      for (const field of this.tracker!.touched(recorder)) touched.add(field);
    }
    if (touched.size) this.store.afterRestore(touched);
  }

  private mismatch(what: string, detail: string) {
    this.stats.verifyFailures += 1;
    console.error(`CHECKPOINT-VERIFY-MISMATCH (${what}): ${detail}`);
  }

  /** Verification: the store equals its state before a rolled-back job. */
  private check(before: string, what: string) {
    const after = this.capture();
    if (after === before) return;
    const a = JSON.parse(before) as State, b = JSON.parse(after) as State;
    const fields = Object.keys({ ...a, ...b }).filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
    this.mismatch(what, fields.join(", "));
  }

  /** Verification: the committed rows reassemble into exactly the store as it is now. */
  private async verifyCommitted() {
    const expected = JSON.parse(this.capture()) as State;
    const header = await this.client.query("SELECT body FROM control_checkpoint WHERE id = 1");
    if (!header.rows?.length) return; // a fake client (unit tests) keeps no rows
    const manifest = openState(header.rows[0].body, this.secret);
    if (!isManifest(manifest)) return this.mismatch("commit", "no manifest");
    const { rows } = await readRows(this.client, this.secret);
    const { state } = assemble(manifest, rows);
    const fields = Object.keys({ ...expected, ...state }).filter((key) => JSON.stringify(expected[key]) !== JSON.stringify(state[key]));
    if (fields.length) this.mismatch("commit", fields.join(", "));
  }

  /** The connection or the advisory lock was lost: refuse writes, then reconnect or stop. */
  private lost(): void {
    if (this.closing || !this.owned) return;
    this.unavailable = true;
    this.recovering ??= this.recover().finally(() => { this.recovering = undefined; });
  }

  /**
   * Reconnect and re-take the advisory lock within `reconnectMs`. Resume only when the durable
   * checkpoint is still the one this instance committed last: if anything else wrote it (a
   * standby took over meanwhile) or a COMMIT outcome is unknown, memory may differ from the
   * database and the process must restart from the checkpoint instead.
   */
  private async recover(): Promise<void> {
    if (this.options.reconnectMs <= 0) return this.fatal(new Error("PostgreSQL connection lost (reconnect disabled)"));
    const deadline = Date.now() + this.options.reconnectMs;
    const previousPid = (this.client as pg.Client & { processID?: number }).processID;
    // Let a batch that was running on the dead connection fail and roll back first.
    await this.batch?.catch(() => undefined);
    await this.client.end().catch(() => undefined);
    let wait = 250;
    let failure: Error = new Error("PostgreSQL connection lost");
    while (!this.closing) {
      const client = this.connection();
      try {
        await client.connect();
        const lock = await client.query(ADVISORY_LOCK);
        if (!lock.rows[0].acquired) {
          // Our own terminated backend may still be exiting with the lock; anyone else took over.
          const holder = await client.query(`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 190749
            AND objid = 1 AND objsubid = 2 AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
          const pid = holder.rows[0]?.pid;
          if (pid !== undefined && pid !== previousPid) {
            await client.end().catch(() => undefined);
            return this.fatal(new Error("another control-plane instance took over the database"));
          }
          throw new Error("the previous connection still holds the advisory lock");
        }
        const row = await client.query("SELECT updated_at::text AS stamp FROM control_checkpoint WHERE id = 1");
        if (row.rows[0]?.stamp !== this.committedStamp) {
          await client.end().catch(() => undefined);
          return this.fatal(new Error("the durable checkpoint changed while disconnected"));
        }
        if (this.closing) { await client.end().catch(() => undefined); return; }
        this.client = client;
        this.unavailable = false;
        this.stats.reconnects += 1;
        this.schedule(true);
        return;
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        await client.end().catch(() => undefined);
      }
      if (Date.now() + wait > deadline) break;
      await delay(wait);
      wait = Math.min(wait * 2, 2000);
    }
    if (!this.closing) this.fatal(new Error(`PostgreSQL unavailable for ${this.options.reconnectMs} ms: ${failure.message}`));
  }

  private fatal(error: Error) {
    this.unavailable = true;
    this.owned = false;
    // Queued writes can never commit on this instance.
    for (const job of this.queue.splice(0)) { this.settle(job); job.reject(lostError()); }
    this.options.onFatal(error);
  }

  /** An idle owner notices a dead connection or a lost lock without waiting for the next write. */
  private startWatchdog() {
    if (!this.options.watchdogMs) return;
    this.watchdog = setInterval(() => {
      if (!this.available || this.writing || this.batch) return;
      const client = this.client;
      client.query(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 190749 AND objid = 1
        AND objsubid = 2 AND pid = pg_backend_pid() AND granted) AS held`)
        .then((result) => { if (!result.rows[0]?.held && client === this.client) this.lost(); })
        .catch(() => { if (client === this.client) this.lost(); });
    }, this.options.watchdogMs);
    this.watchdog.unref();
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
    // The plain list: reading it records nothing (the flush only appends and trims it).
    const audit = this.tracker?.plain(store.audit) ?? store.audit;
    const from = Math.min(store.auditFlushed, audit.length);
    const fresh = audit.slice(from);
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
    const drop = Math.min(Math.max(0, audit.length - AUDIT_RETAIN), end);
    if (drop) store.audit = audit.slice(drop);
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
    // A read issued from inside the running write (same async context) must not wait on itself. A
    // callback left behind by an earlier job (it inherits that job's context, e.g. the gateway's
    // command pump woken during a write) waits like any other read (#131): it must not see the
    // open batch's uncommitted state.
    const context = mutationContext.getStore();
    if (!this.writing || (context && this.active.has(context))) {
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

  /** Finish queued writes, then release the database (and the advisory lock) for a standby. */
  async close(): Promise<void> {
    while (this.batch || this.queue.length) {
      if (!this.batch) this.schedule(true);
      await (this.batch ?? delay(5)).catch(() => undefined);
    }
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    await this.recovering?.catch(() => undefined);
    await this.client.end().catch(() => undefined);
    // The store keeps working (untracked) for whoever still holds it.
    this.tracker?.uninstall();
  }
}

export type Lane = "normal" | "public" | "credential";
export type Admission = { lane: Lane } | { status: number; code: string; error: string };
export type Admit = (req: Request) => Admission;

/** Routes that run their own network I/O first and enter the write queue only for the state change. */
const SELF_MANAGED: Array<[string, RegExp]> = [
  ["GET", /^\/api\/v1\/auth\/callback$/],
  ["POST", /^\/api\/v1\/auth\/step-up$/],
  // Logout: the revocation is a short write; the provider's logout URL is worked out outside it (#135).
  ["POST", /^\/api\/v1\/auth\/logout$/],
  // Candidate export: snapshot on the read path, ZIP built outside the queue, audit as a short write (privacy.ts).
  ["POST", /^\/api\/v1\/enrollments\/[^/]+\/export$/],
  // Code runs and hidden-test grading call the runner first, outside the queue; their logs and grades are short writes (coding.ts).
  ["POST", /^\/api\/v1\/candidate\/run$/],
  ["POST", /^\/api\/v1\/exams\/[^/]+\/results\/grade$/],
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
  settings: { timeoutMs?: number; queueWaitMs?: number; submitQueueWaitMs?: number; graceMs?: number } = {}): RequestHandler {
  const timeoutMs = settings.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const queueWaitMs = settings.queueWaitMs ?? QUEUE_MAX_WAIT_MS;
  const submitQueueWaitMs = settings.submitQueueWaitMs ?? SUBMIT_QUEUE_MAX_WAIT_MS;
  const graceMs = settings.graceMs ?? REQUEST_GRACE_MS;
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
    // A caller that disconnects while queued is skipped instead of running a full transaction.
    let gone = false;
    res.once("close", () => { if (!res.writableFinished) gone = true; });
    const maxWaitMs = req.method === "POST" && key === SUBMIT_ROUTE ? submitQueueWaitMs : queueWaitMs;
    const options: RunOptions = { maxWaitMs, cancelled: () => gone || req.aborted || !!req.socket?.destroyed };
    void gate.run(() => new Promise<void>((resolve, reject) => {
      let cancelled = req.aborted;
      let hard: NodeJS.Timeout | undefined;
      // Disconnecting a caller must not detach an in-flight async handler from
      // its transaction: keep ownership until it completes, then roll it back.
      // At the deadline the caller is cut off (connection reset) and the job is cancelled, but
      // it keeps the write queue until the handler actually finishes (#131): everything the
      // handler still changes is then recorded and rolled back with its job, and none of its SQL
      // can land in the next job's transaction. A handler that does not finish within the grace
      // either cannot be stopped: the batch fails and the instance restarts from the last commit
      // (fatalJobError), so one stuck request cannot hold the single write queue forever.
      const timeout = setTimeout(() => {
        cancelled = true;
        res.destroy();
        hard = setTimeout(() => reject(fatalJobError(`request did not finish within ${timeoutMs} ms plus a ${graceMs} ms grace inside the write transaction`)), graceMs);
      }, timeoutMs);
      req.once("aborted", () => { cancelled = true; });
      res.end = ((...endArgs: unknown[]) => {
        args = endArgs;
        clearTimeout(timeout);
        if (hard) clearTimeout(hard);
        if (cancelled || res.statusCode >= 500) reject(new Error("request cancelled or failed before commit"));
        else resolve();
        return res;
      }) as typeof res.end;
      next();
    }), admission.lane, options).then(() => {
      res.end = originalEnd;
      (originalEnd as (...endArgs: unknown[]) => unknown)(...args);
    }).catch((error: unknown) => {
      res.end = originalEnd;
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      res.removeHeader("set-cookie");
      res.removeHeader("content-length");
      res.removeHeader("location");
      const retryAfterS = shedRetryAfterS(error);
      if (retryAfterS !== undefined) {
        res.setHeader("Retry-After", String(retryAfterS));
        res.status(503).json({ code: "OVERLOADED", error: "The service is busy and did not save this change. Retry in a moment." });
        return;
      }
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
