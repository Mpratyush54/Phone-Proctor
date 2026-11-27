import type { WebSocket } from "ws";
import { onAccessChange, onStreamAppend, type StaffContext, type Store } from "./store.js";
import type { LiveDesk, LiveDeskChange } from "./live-desk.js";

/**
 * Console push (#92, #93): staff consoles subscribe to topics over the authenticated `/console`
 * WebSocket instead of polling.
 *
 * Topics (client → server `{ type: "subscribe", topic, exam_id?, cursor? }`):
 * - `exam.deltas`  the exam delta stream. Batches carry `from_seq`/`to_seq` and per-session merged
 *                  patches (last value wins), so a batch that overlaps the client's cursor is safe
 *                  to apply. `cursor` resumes; a cursor the ring no longer holds gets `snapshot_required`.
 * - `exam.queue`   invigilator queue changed (`changed` hint; the console re-reads the queue).
 * - `exam.checks`  pre-exam check steps changed (`changed` with `session_ids`).
 * - `session.<id>` drawer: timeline or command state of one session changed.
 * - `livedesk`     live desk seat metadata and coverage (`changed` with `session_ids`, `reasons`).
 *                  Never frame bytes: frames stay on the live desk read path or LiveKit.
 *
 * Every payload is either data the subscriber could read through the REST API with the same
 * authorization (deltas) or a content-free hint that makes the console re-read through it.
 * Authorization is checked on subscribe and re-checked on every access change (assignment,
 * sign-out) and at least once a second; a revoked topic gets `unsubscribed` with a reason.
 *
 * Fan-out: changes are coalesced per topic per tick (250 ms). Each socket has a bounded send
 * queue drained only while `ws.bufferedAmount` is under a high-water mark; a socket whose queue
 * overflows gets one `resync` and its subscriptions pause until it subscribes again. Protocol
 * pings find dead sockets; an application `heartbeat` lets browsers (which cannot see pings)
 * detect a silent connection.
 *
 * Scaling seam: producers (this process, the single writer) publish one message per topic key
 * per tick to a `PushPublisher`; sockets subscribe to topic keys on it. `LocalPublisher` keeps
 * both sides in this process. To fan out across several gateway processes, implement the same
 * interface over Redis pub/sub or NATS: `publish` sends to channel `push:<key>`, `subscribe`
 * joins that channel on first local subscriber, and `demand()` reads a shared registry of keys
 * with subscribers (for example a Redis sorted set refreshed by each gateway every few seconds).
 * Messages are self-contained and idempotent (merged patches, hints), so at-least-once delivery
 * is enough; a gateway that misses a batch sees a `from_seq` gap and catches up from the ring
 * (or answers `snapshot_required`).
 */

export const PUSH_DEFAULTS = {
  tickMs: 250,
  heartbeatMs: 15_000,
  maxSubscriptions: 32,
  /** Messages waiting for one socket before it is told to resync. */
  maxQueue: 256,
  /** Stop writing to a socket while this many bytes are still buffered in the kernel/ws. */
  highWaterBytes: 512 * 1024,
  recheckMs: 1000,
  messagesPerSecond: 20,
};
export type PushOptions = Partial<typeof PUSH_DEFAULTS> & {
  inspect?: <T>(work: () => T) => Promise<T>;
  live?: LiveDesk;
  publisher?: PushPublisher;
  log?: { warn: (obj: unknown, msg?: string) => void };
};

export const EXAM_TOPICS = ["exam.deltas", "exam.queue", "exam.checks", "livedesk"] as const;
type ExamTopic = (typeof EXAM_TOPICS)[number];
export type PushMessage = { type: string; topic: string; exam_id?: string; session_id?: string; [key: string]: unknown };

/** Where producers publish and sockets subscribe. Replaceable by a Redis/NATS implementation (see above). */
export interface PushPublisher {
  publish(key: string, message: PushMessage): void;
  subscribe(key: string, deliver: (message: PushMessage) => void): () => void;
  /** Topic keys that currently have at least one subscriber anywhere. */
  demand(): Iterable<string>;
  has(key: string): boolean;
  close(): void;
}

export class LocalPublisher implements PushPublisher {
  private topics = new Map<string, Set<(message: PushMessage) => void>>();
  publish(key: string, message: PushMessage) {
    for (const deliver of [...(this.topics.get(key) || [])]) deliver(message);
  }
  subscribe(key: string, deliver: (message: PushMessage) => void) {
    let set = this.topics.get(key);
    if (!set) this.topics.set(key, set = new Set());
    set.add(deliver);
    return () => {
      const current = this.topics.get(key);
      if (!current) return;
      current.delete(deliver);
      if (!current.size) this.topics.delete(key);
    };
  }
  demand() { return this.topics.keys(); }
  has(key: string) { return this.topics.has(key); }
  close() { this.topics.clear(); }
}

type Delta = { op: string; session_id?: string; patch?: Record<string, unknown> };
export type CompactDelta = { session_id: string; op: "upsert" | "remove"; patch?: Record<string, unknown> };

/**
 * Merge a run of deltas into one entry per session: patches merge with the last value winning,
 * `event`/`heartbeat` rows (no state) are dropped. Applying the result to any state between the
 * first and last row yields the state after the last row.
 */
export function compactDeltas(items: Delta[]): CompactDelta[] {
  const bySession = new Map<string, CompactDelta>();
  for (const item of items) {
    if (!item.session_id) continue;
    if (item.op === "remove") { bySession.delete(item.session_id); bySession.set(item.session_id, { session_id: item.session_id, op: "remove" }); continue; }
    if (item.op !== "upsert") continue;
    const previous = bySession.get(item.session_id);
    bySession.delete(item.session_id); // re-insert: entries stay in order of their last change
    bySession.set(item.session_id, { session_id: item.session_id, op: "upsert",
      patch: { ...(previous?.op === "upsert" ? previous.patch : {}), ...(item.patch || {}) } });
  }
  return [...bySession.values()];
}

type Topic = { key: string; topic: ExamTopic | "session"; examId?: string; sessionId?: string };
type Sub = Topic & { cursor: number; paused: boolean; unsubscribe: () => void };
type Client = {
  ws: WebSocket; raw: string; subs: Map<string, Sub>; queue: string[]; alive: boolean; subscribed: boolean;
  bucket: { count: number; start: number }; chain: Promise<void>;
};

export function topicKey(topic: string, examId?: string) {
  return topic.startsWith("session.") ? topic : `${topic}:${examId}`;
}

function parseTopic(msg: { topic?: unknown; exam_id?: unknown }): Topic | undefined {
  if (typeof msg.topic !== "string" || msg.topic.length > 100) return;
  if (msg.topic.startsWith("session.")) {
    const sessionId = msg.topic.slice(8);
    if (!/^[A-Za-z0-9-]{1,64}$/.test(sessionId)) return;
    return { key: msg.topic, topic: "session", sessionId };
  }
  if (!(EXAM_TOPICS as readonly string[]).includes(msg.topic) || typeof msg.exam_id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(msg.exam_id)) return;
  return { key: topicKey(msg.topic, msg.exam_id), topic: msg.topic as ExamTopic, examId: msg.exam_id };
}

function publicTopic(sub: Topic) {
  return sub.topic === "session" ? { topic: sub.key, session_id: sub.sessionId } : { topic: sub.topic, exam_id: sub.examId };
}

export class ConsolePush {
  readonly options: typeof PUSH_DEFAULTS;
  readonly publisher: PushPublisher;
  private clients = new Map<WebSocket, Client>();
  private inspect: <T>(work: () => T) => Promise<T>;
  /** Producer state, per exam: the last stream seq published to `exam.deltas`. */
  private heads = new Map<string, number>();
  private dirtyDeltas = new Set<string>();
  private dirtySessions = new Map<string, number>();
  private dirtyChecks = new Map<string, Set<string>>();
  private dirtyLive = new Map<string, { sessionIds: Set<string>; reasons: Set<string> }>();
  private queueSignatures = new Map<string, string>();
  private accessDirty = false;
  private lastRecheck = 0;
  private ticking = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private unhook: (() => void)[] = [];
  private log?: PushOptions["log"];
  readonly counters = { published: 0, sent: 0, bytes: 0, resyncs: 0, revoked: 0, dead: 0 };

  constructor(private store: Store, opts: PushOptions = {}) {
    this.options = { ...PUSH_DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([key, value]) => key in PUSH_DEFAULTS && value !== undefined)) };
    this.inspect = opts.inspect || (async <T>(work: () => T) => work());
    this.publisher = opts.publisher || new LocalPublisher();
    this.unhook.push(onStreamAppend(store, (examId, seq, payload) => this.noteStream(examId, seq, payload)));
    this.unhook.push(onAccessChange(store, () => { this.accessDirty = true; }));
    if (opts.live) this.unhook.push(opts.live.onChange((change) => this.noteLive(change)));
    const tick = setInterval(() => void this.tick(), this.options.tickMs);
    const beat = setInterval(() => this.heartbeat(), this.options.heartbeatMs);
    tick.unref(); beat.unref();
    this.timers.push(tick, beat);
    this.log = opts.log;
  }

  /** A socket that has subscribed at least once (legacy single-exam delta delivery stops for it). */
  isPushClient(ws: WebSocket) { return !!this.clients.get(ws)?.subscribed; }

  stats() {
    let subscriptions = 0, queued = 0;
    for (const client of this.clients.values()) { subscriptions += client.subs.size; queued += client.queue.length; }
    return { sockets: this.clients.size, subscriptions, queued, ...this.counters };
  }

  attach(ws: WebSocket, raw: string) {
    const client: Client = { ws, raw, subs: new Map(), queue: [], alive: true, subscribed: false,
      bucket: { count: 0, start: Date.now() }, chain: Promise.resolve() };
    this.clients.set(ws, client);
    ws.on("pong", () => { client.alive = true; });
    ws.on("message", (data) => {
      client.alive = true;
      const now = Date.now();
      if (now - client.bucket.start >= 1000) client.bucket = { count: 0, start: now };
      if (++client.bucket.count > this.options.messagesPerSecond) { ws.close(4429, "rate limit"); return; }
      let msg: { type?: unknown; topic?: unknown; exam_id?: unknown; cursor?: unknown };
      try { msg = JSON.parse(String(data)); } catch { this.enqueue(client, { type: "error", topic: "", code: "INVALID" }); return; }
      if (!msg || typeof msg !== "object") return;
      client.chain = client.chain.then(() => this.handle(client, msg)).catch((error) => {
        this.log?.warn({ error }, "console push message failed");
        this.enqueue(client, { type: "error", topic: String(msg.topic ?? ""), code: "UNAVAILABLE" });
      });
    });
    ws.on("close", () => this.detach(ws));
  }

  private detach(ws: WebSocket) {
    const client = this.clients.get(ws);
    if (!client) return;
    for (const sub of client.subs.values()) sub.unsubscribe();
    client.subs.clear();
    client.queue = [];
    this.clients.delete(ws);
  }

  close() {
    for (const timer of this.timers) clearInterval(timer);
    for (const off of this.unhook) off();
    for (const ws of [...this.clients.keys()]) this.detach(ws);
    this.publisher.close();
  }

  // ------------------------------------------------------------------ socket side

  private async handle(client: Client, msg: { type?: unknown; topic?: unknown; exam_id?: unknown; cursor?: unknown }) {
    if (msg.type === "ping") { this.enqueue(client, { type: "pong", topic: "" }); return; }
    if (msg.type !== "subscribe" && msg.type !== "unsubscribe") { this.enqueue(client, { type: "error", topic: "", code: "INVALID" }); return; }
    const topic = parseTopic(msg);
    if (!topic) { this.enqueue(client, { type: "error", topic: String(msg.topic ?? "").slice(0, 100), code: "INVALID_TOPIC" }); return; }
    if (msg.type === "unsubscribe") {
      client.subs.get(topic.key)?.unsubscribe();
      client.subs.delete(topic.key);
      this.enqueue(client, { type: "unsubscribed", ...publicTopic(topic), reason: "client" });
      return;
    }
    const cursor = msg.cursor === undefined || msg.cursor === null ? undefined : Number(msg.cursor);
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) {
      this.enqueue(client, { type: "error", ...publicTopic(topic), code: "INVALID_CURSOR" });
      return;
    }
    await this.inspect(() => {
      if (client.ws.readyState !== 1) return;
      const ctx = this.store.lookupStaff(client.raw);
      if (!ctx) { client.ws.close(4403, "access expired"); return; }
      if (!this.authorized(ctx, topic)) { this.enqueue(client, { type: "error", ...publicTopic(topic), code: "FORBIDDEN" }); return; }
      const existing = client.subs.get(topic.key);
      if (!existing && client.subs.size >= this.options.maxSubscriptions) {
        this.enqueue(client, { type: "error", ...publicTopic(topic), code: "SUBSCRIPTION_LIMIT", limit: this.options.maxSubscriptions });
        return;
      }
      existing?.unsubscribe();
      client.subscribed = true;
      const sub: Sub = { ...topic, cursor: 0, paused: false, unsubscribe: () => undefined };
      const reply: PushMessage = { type: "subscribed", ...publicTopic(topic) };
      let backlog: PushMessage | undefined;
      if (topic.topic === "exam.deltas") {
        const current = this.currentSeq(topic.examId!);
        if (cursor === undefined) sub.cursor = current;
        else {
          const caught = this.catchUp(topic.examId!, cursor);
          if (caught === "snapshot") { sub.cursor = current; reply.snapshot_required = true; }
          else { sub.cursor = caught?.to_seq as number ?? cursor; backlog = caught; }
        }
        reply.cursor = sub.cursor;
        if (!this.heads.has(topic.examId!)) this.heads.set(topic.examId!, current);
      }
      if (topic.topic === "exam.queue" && !this.queueSignatures.has(topic.examId!)) {
        this.queueSignatures.set(topic.examId!, this.queueSignature(topic.examId!));
      }
      sub.unsubscribe = this.publisher.subscribe(topic.key, (message) => this.deliver(client, sub, message));
      client.subs.set(topic.key, sub);
      this.enqueue(client, reply);
      if (reply.snapshot_required) this.enqueue(client, { type: "snapshot_required", ...publicTopic(topic), cursor: sub.cursor });
      if (backlog) this.enqueue(client, backlog);
    });
  }

  private deliver(client: Client, sub: Sub, message: PushMessage) {
    if (sub.paused || client.ws.readyState !== 1) return;
    if (sub.topic === "exam.deltas") {
      if (message.type === "snapshot_required") {
        // The publisher lost its place; this socket may not have (it subscribed later).
        const caught = this.catchUp(sub.examId!, sub.cursor);
        if (caught !== "snapshot") { if (caught) { sub.cursor = Number(caught.to_seq); this.enqueue(client, caught); } return; }
        sub.cursor = Number(message.cursor);
        this.enqueue(client, message);
        return;
      }
      const from = Number(message.from_seq), to = Number(message.to_seq);
      if (to <= sub.cursor) return;
      if (from > sub.cursor + 1) {
        // This socket missed rows (another publisher instance, or a cursor set before a reset): catch up from the ring.
        const caught = this.catchUp(sub.examId!, sub.cursor);
        if (caught === "snapshot") {
          sub.cursor = this.currentSeq(sub.examId!);
          this.enqueue(client, { type: "snapshot_required", ...publicTopic(sub), cursor: sub.cursor });
          return;
        }
        if (caught) { sub.cursor = Number(caught.to_seq); this.enqueue(client, caught); }
        return;
      }
      sub.cursor = to;
    }
    this.enqueue(client, message);
  }

  /** Published messages are shared by every subscriber: serialize each once. */
  private serialized = new WeakMap<PushMessage, string>();

  private enqueue(client: Client, message: PushMessage) {
    if (client.ws.readyState !== 1) return;
    let text = this.serialized.get(message);
    if (text === undefined) this.serialized.set(message, text = JSON.stringify(message));
    client.queue.push(text);
    if (client.queue.length > this.options.maxQueue) { this.resync(client); return; }
    this.drain(client);
  }

  private drain(client: Client) {
    const { ws } = client;
    let sent = 0;
    while (sent < client.queue.length && ws.readyState === 1 && ws.bufferedAmount < this.options.highWaterBytes) {
      const text = client.queue[sent++];
      ws.send(text);
      this.counters.sent += 1;
      this.counters.bytes += text.length;
    }
    if (sent) client.queue.splice(0, sent);
  }

  /** A slow consumer: drop what it has not received, tell it once, and pause until it subscribes again. */
  private resync(client: Client) {
    client.queue = [];
    for (const sub of client.subs.values()) sub.paused = true;
    this.counters.resyncs += 1;
    if (client.ws.readyState === 1) client.ws.send(JSON.stringify({ type: "resync", topic: "", reason: "slow_consumer" }));
  }

  private heartbeat() {
    for (const client of [...this.clients.values()]) {
      if (!client.alive) { this.counters.dead += 1; client.ws.terminate(); this.detach(client.ws); continue; }
      client.alive = false;
      try { client.ws.ping(); } catch { /* closed */ }
      this.enqueue(client, { type: "heartbeat", topic: "", server_time: Date.now() });
    }
  }

  // ------------------------------------------------------------------ authorization

  private authorized(ctx: StaffContext, topic: Topic) {
    let examId = topic.examId;
    if (topic.topic === "session") {
      const session = this.store.sessions.get(topic.sessionId!);
      if (!session || session.orgId !== ctx.orgId) return false;
      examId = session.examId;
    }
    if (!examId || !this.store.hasExamScope(ctx, examId)) return false;
    const permission = topic.topic === "exam.queue" || topic.topic === "livedesk" ? "session.live_view" : "session.read";
    return this.store.examContext(ctx, examId).permissions.has(permission);
  }

  private recheck() {
    for (const client of [...this.clients.values()]) {
      if (client.ws.readyState !== 1) continue;
      const ctx = this.store.lookupStaff(client.raw);
      if (!ctx) { client.ws.close(4403, "access expired"); continue; }
      for (const sub of [...client.subs.values()]) {
        if (this.authorized(ctx, sub)) continue;
        sub.unsubscribe();
        client.subs.delete(sub.key);
        this.counters.revoked += 1;
        this.enqueue(client, { type: "unsubscribed", ...publicTopic(sub), reason: "access_revoked" });
      }
    }
  }

  // ------------------------------------------------------------------ producer side

  private currentSeq(examId: string) { return this.store.streamCursors.get(examId) || 0; }

  /** Rows after `cursor` as one compacted batch; undefined when there are none; "snapshot" when the ring lost them. */
  private catchUp(examId: string, cursor: number): PushMessage | "snapshot" | undefined {
    let rows: ReturnType<Store["deltas"]>;
    try { rows = this.store.deltas(examId, cursor); } catch { return "snapshot"; }
    if (!rows.length) return undefined;
    return { type: "deltas", topic: "exam.deltas", exam_id: examId, from_seq: cursor + 1, to_seq: rows[rows.length - 1].stream_seq, items: compactDeltas(rows) };
  }

  private noteStream(examId: string, seq: number, payload: unknown) {
    if (this.publisher.has(topicKey("exam.deltas", examId))) this.dirtyDeltas.add(examId);
    const row = (payload || {}) as { session_id?: string; patch?: Record<string, unknown> };
    if (row.session_id && this.publisher.has(`session.${row.session_id}`)) this.dirtySessions.set(row.session_id, seq);
    if (row.session_id && row.patch && "checks" in row.patch && this.publisher.has(topicKey("exam.checks", examId))) {
      let set = this.dirtyChecks.get(examId);
      if (!set) this.dirtyChecks.set(examId, set = new Set());
      set.add(row.session_id);
    }
  }

  private noteLive(change: LiveDeskChange) {
    if (!this.publisher.has(topicKey("livedesk", change.examId))) return;
    let entry = this.dirtyLive.get(change.examId);
    if (!entry) this.dirtyLive.set(change.examId, entry = { sessionIds: new Set(), reasons: new Set() });
    for (const id of change.sessionIds) entry.sessionIds.add(id);
    entry.reasons.add(change.reason);
  }

  private queueSignature(examId: string) {
    let count = 0, open = 0, updated = 0, claims = 0;
    for (const item of this.store.triageItems.values()) {
      if (item.examId !== examId) continue;
      count += 1;
      if (item.status === "open") open += 1;
      updated += item.updatedAt % 1e9;
      claims += (item.claimUntil ?? 0) % 1e9 + (item.claimedBy ? item.claimedBy.length : 0);
    }
    return `${count}:${open}:${updated}:${claims}`;
  }

  private publish(key: string, message: PushMessage) {
    this.counters.published += 1;
    this.publisher.publish(key, message);
  }

  /** One coalescing pass: at most one message per topic key. Runs on the consistent read path. */
  async tick() {
    if (this.ticking || !this.clients.size) return;
    this.ticking = true;
    try {
      await this.inspect(() => {
        const now = Date.now();
        if (this.accessDirty || now - this.lastRecheck >= this.options.recheckMs) {
          this.accessDirty = false;
          this.lastRecheck = now;
          this.recheck();
        }
        const demand = new Set(this.publisher.demand());
        for (const examId of [...this.heads.keys()]) if (!demand.has(topicKey("exam.deltas", examId))) this.heads.delete(examId);
        for (const examId of [...this.queueSignatures.keys()]) if (!demand.has(topicKey("exam.queue", examId))) this.queueSignatures.delete(examId);

        for (const examId of this.dirtyDeltas) {
          const key = topicKey("exam.deltas", examId);
          if (!demand.has(key)) continue;
          const head = this.heads.get(examId) ?? this.currentSeq(examId);
          const batch = this.catchUp(examId, head);
          if (batch === "snapshot") {
            const current = this.currentSeq(examId);
            this.heads.set(examId, current);
            this.publish(key, { type: "snapshot_required", topic: "exam.deltas", exam_id: examId, cursor: current });
          } else if (batch) {
            this.heads.set(examId, Number(batch.to_seq));
            this.publish(key, batch);
          }
        }
        this.dirtyDeltas.clear();

        for (const [sessionId, seq] of this.dirtySessions) {
          this.publish(`session.${sessionId}`, { type: "changed", topic: `session.${sessionId}`, session_id: sessionId, seq });
        }
        this.dirtySessions.clear();

        for (const [examId, ids] of this.dirtyChecks) {
          this.publish(topicKey("exam.checks", examId), { type: "changed", topic: "exam.checks", exam_id: examId, session_ids: [...ids] });
        }
        this.dirtyChecks.clear();

        for (const [examId, entry] of this.dirtyLive) {
          this.publish(topicKey("livedesk", examId), { type: "changed", topic: "livedesk", exam_id: examId,
            session_ids: [...entry.sessionIds], reasons: [...entry.reasons] });
        }
        this.dirtyLive.clear();

        for (const [examId, previous] of this.queueSignatures) {
          const signature = this.queueSignature(examId);
          if (signature === previous) continue;
          this.queueSignatures.set(examId, signature);
          this.publish(topicKey("exam.queue", examId), { type: "changed", topic: "exam.queue", exam_id: examId });
        }
      });
    } catch (error) {
      this.log?.warn({ error }, "console push tick failed");
    } finally {
      this.ticking = false;
    }
    for (const client of this.clients.values()) if (client.queue.length) this.drain(client);
  }
}
