/**
 * Console push client (#92, #93): one WebSocket to the gateway's `/console`, shared by every page.
 * Topics are reference counted, resubscribed after every reconnect (exam.deltas resumes from its
 * cursor), and reconnects back off with full jitter. Pages use `usePush`, which falls back to
 * their existing polling whenever push is not live.
 */
import React from "react";

export type PushState = "idle" | "connecting" | "connected" | "reconnecting";
export type PushSpec = { topic: string; exam_id?: string };
export type PushEvent = { type: string; topic: string; exam_id?: string; session_id?: string; [key: string]: unknown };
type Listener = (event: PushEvent) => void;

/** The subset of the browser WebSocket the client uses (tests pass a fake). */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type PushClientOptions = {
  url: string;
  createSocket?: (url: string) => SocketLike;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  /** Backoff: full jitter in [0, min(maxDelayMs, baseDelayMs * 2^attempt)). */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** No message (the server heartbeats every 15 s) for this long: the socket is presumed dead. */
  idleMs?: number;
  /** Close the socket this long after the last subscription goes away. */
  lingerMs?: number;
};

type Entry = {
  spec: PushSpec; listeners: Set<Listener>; cursor?: number; cursorFrom?: () => number | undefined;
  /** The server confirmed this subscription on the current socket. */
  acknowledged: boolean;
};

export function pushKey(spec: PushSpec) {
  return spec.topic.startsWith("session.") ? spec.topic : `${spec.topic}:${spec.exam_id ?? ""}`;
}

/** Full jitter backoff: uniformly random in [0, cap). */
export function backoffDelay(attempt: number, random: () => number, base = 500, max = 30_000) {
  return Math.floor(random() * Math.min(max, base * 2 ** Math.min(attempt, 16)));
}

export class PushClient {
  state: PushState = "idle";
  private socket?: SocketLike;
  private entries = new Map<string, Entry>();
  private stateListeners = new Set<(state: PushState) => void>();
  private attempt = 0;
  private retryTimer?: unknown;
  private idleTimer?: unknown;
  private lingerTimer?: unknown;
  private lastMessage = 0;
  private opts: Required<Omit<PushClientOptions, "createSocket">> & { createSocket: (url: string) => SocketLike };

  constructor(options: PushClientOptions) {
    this.opts = {
      createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      random: Math.random,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
      baseDelayMs: 500, maxDelayMs: 30_000, idleMs: 45_000, lingerMs: 5_000,
      ...options,
    } as PushClient["opts"];
  }

  onState(listener: (state: PushState) => void) {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  /** Is this topic confirmed by the server on a connected socket? */
  isLive(spec: PushSpec) {
    return this.state === "connected" && !!this.entries.get(pushKey(spec))?.acknowledged;
  }

  /**
   * Subscribe to a topic. Listeners of the same topic share one server subscription. `cursor`
   * (exam.deltas) tells the server where to resume; without it the client resumes from the last
   * batch it delivered.
   */
  subscribe(spec: PushSpec, listener: Listener, options: { cursor?: () => number | undefined } = {}) {
    const key = pushKey(spec);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { spec, listeners: new Set(), acknowledged: false };
      this.entries.set(key, entry);
      entry.listeners.add(listener);
      if (options.cursor) entry.cursorFrom = options.cursor;
      this.sendSubscribe(entry);
    } else {
      entry.listeners.add(listener);
      if (options.cursor && !entry.cursorFrom) entry.cursorFrom = options.cursor;
      // A late listener learns the current state of a confirmed subscription.
      if (entry.acknowledged) queueMicrotask(() => listener({ type: "subscribed", topic: spec.topic, exam_id: spec.exam_id }));
    }
    if (this.lingerTimer !== undefined) { this.opts.clearTimer(this.lingerTimer); this.lingerTimer = undefined; }
    this.ensureSocket();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.entries.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size) return;
      this.entries.delete(key);
      this.send({ type: "unsubscribe", ...spec });
      if (!this.entries.size) {
        this.lingerTimer = this.opts.setTimer(() => { this.lingerTimer = undefined; if (!this.entries.size) this.shutdown(); }, this.opts.lingerMs);
      }
    };
  }

  /** Number of distinct server subscriptions (for tests and diagnostics). */
  get subscriptionCount() { return this.entries.size; }

  shutdown() {
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) { socket.onclose = null; socket.onmessage = null; socket.onerror = null; socket.onopen = null; socket.close(1000, "idle"); }
    for (const entry of this.entries.values()) entry.acknowledged = false;
    this.setState("idle");
  }

  private clearTimers() {
    for (const timer of [this.retryTimer, this.idleTimer, this.lingerTimer]) if (timer !== undefined) this.opts.clearTimer(timer);
    this.retryTimer = this.idleTimer = this.lingerTimer = undefined;
  }

  private setState(state: PushState) {
    if (this.state === state) return;
    this.state = state;
    for (const listener of [...this.stateListeners]) listener(state);
  }

  private ensureSocket() {
    if (this.socket || this.retryTimer !== undefined || !this.entries.size) return;
    this.connect();
  }

  private connect() {
    this.retryTimer = undefined;
    if (!this.entries.size) { this.setState("idle"); return; }
    this.setState(this.attempt === 0 && this.state !== "reconnecting" ? "connecting" : "reconnecting");
    let socket: SocketLike;
    try { socket = this.opts.createSocket(this.opts.url); } catch { this.scheduleReconnect(); return; }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.lastMessage = this.opts.now();
      this.watchIdle();
      for (const entry of this.entries.values()) this.sendSubscribe(entry);
    };
    socket.onmessage = (event) => { if (this.socket === socket) this.receive(event.data); };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      for (const entry of this.entries.values()) entry.acknowledged = false;
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.idleTimer !== undefined) { this.opts.clearTimer(this.idleTimer); this.idleTimer = undefined; }
    if (!this.entries.size) { this.setState("idle"); return; }
    this.setState("reconnecting");
    const delay = backoffDelay(this.attempt, this.opts.random, this.opts.baseDelayMs, this.opts.maxDelayMs);
    this.attempt += 1;
    this.retryTimer = this.opts.setTimer(() => this.connect(), delay);
  }

  private watchIdle() {
    if (this.idleTimer !== undefined) this.opts.clearTimer(this.idleTimer);
    this.idleTimer = this.opts.setTimer(() => {
      this.idleTimer = undefined;
      if (!this.socket) return;
      if (this.opts.now() - this.lastMessage >= this.opts.idleMs) {
        // Silent socket: drop it and reconnect (onclose does the rest; call it in case close() never reports).
        const socket = this.socket;
        socket.close(4000, "idle");
        socket.onclose?.({});
      } else this.watchIdle();
    }, Math.max(1000, this.opts.idleMs / 3));
  }

  private send(body: unknown) {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(body));
  }

  private sendSubscribe(entry: Entry) {
    entry.acknowledged = false;
    const cursor = entry.spec.topic === "exam.deltas" ? entry.cursorFrom?.() ?? entry.cursor : undefined;
    this.send({ type: "subscribe", ...entry.spec, ...(cursor !== undefined ? { cursor } : {}) });
  }

  private receive(data: unknown) {
    this.lastMessage = this.opts.now();
    let message: PushEvent;
    try { message = JSON.parse(String(data)); } catch { return; }
    if (!message || typeof message.type !== "string") return;
    if (message.type === "heartbeat" || message.type === "pong") return;
    if (message.type === "resync") {
      // The server dropped messages for this socket: resubscribe everything (deltas from their cursors)
      // and tell every listener to refresh.
      for (const entry of this.entries.values()) {
        this.sendSubscribe(entry);
        for (const listener of [...entry.listeners]) listener({ ...message, topic: entry.spec.topic, exam_id: entry.spec.exam_id });
      }
      return;
    }
    const entry = this.entries.get(pushKey({ topic: message.topic, exam_id: message.exam_id }));
    if (!entry) return;
    if (message.type === "subscribed") {
      entry.acknowledged = true;
      if (typeof message.cursor === "number") entry.cursor = message.cursor;
      if (this.state !== "connected") { this.attempt = 0; this.setState("connected"); }
    } else if (message.type === "deltas" && typeof message.to_seq === "number") entry.cursor = message.to_seq;
    else if (message.type === "snapshot_required" && typeof message.cursor === "number") entry.cursor = message.cursor;
    else if (message.type === "unsubscribed" || message.type === "error") entry.acknowledged = false;
    for (const listener of [...entry.listeners]) listener(message);
    // Every listener of this topic now depends on polling; others are unaffected.
    if ((message.type === "unsubscribed" || message.type === "error") && this.state === "connected") {
      for (const listener of [...this.stateListeners]) listener(this.state);
    }
  }
}

let shared: PushClient | undefined;

/** The page-wide push client for the gateway `/console` socket on this origin. */
export function pushClient() {
  if (!shared) {
    const { protocol, host } = window.location;
    shared = new PushClient({ url: `${protocol === "https:" ? "wss" : "ws"}://${host}/console` });
  }
  return shared;
}

/**
 * Polling that steps aside while push is live (#93): `poll` runs every `intervalMs` while the topic
 * is not confirmed on a connected socket, and every `safetyMs` while it is. Losing push polls at
 * once, so a page never waits a whole safety interval for fresh data.
 */
export function createPushPoller(options: {
  client: PushClient; spec: PushSpec | null; onEvent?: Listener; poll?: () => void | Promise<void>;
  intervalMs: number; safetyMs?: number; cursor?: () => number | undefined;
  /** Poll once at start (false when the page has just loaded its data itself). */
  immediate?: boolean;
  setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (handle: unknown) => void;
  onLive?: (live: boolean) => void;
}) {
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const safetyMs = options.safetyMs ?? 30_000;
  let timer: unknown;
  let stopped = false;
  let live = false;
  let running = false;
  let again = false;
  let subscribedBefore = false;
  const schedule = (ms: number) => {
    if (timer !== undefined) clearTimer(timer);
    timer = options.poll && !stopped ? setTimer(run, ms) : undefined;
  };
  async function run() {
    timer = undefined;
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try { await options.poll?.(); } catch { /* the page shows its own errors */ }
    running = false;
    if (stopped) return;
    if (again) { again = false; void run(); return; }
    if (timer === undefined) schedule(live ? safetyMs : options.intervalMs);
  }
  const update = () => {
    const now = !!options.spec && options.client.isLive(options.spec);
    if (now === live) return;
    live = now;
    options.onLive?.(live);
    // Push lost: poll right away. Push confirmed: the next poll is only a safety check.
    if (!live) { if (timer !== undefined) clearTimer(timer); timer = undefined; void run(); }
    else schedule(safetyMs);
  };
  const offState = options.client.onState(update);
  const offTopic = options.spec ? options.client.subscribe(options.spec, (event) => {
    if (stopped) return;
    if (event.type === "subscribed") { event = { ...event, resumed: subscribedBefore }; subscribedBefore = true; }
    options.onEvent?.(event);
    update();
  }, { cursor: options.cursor }) : () => undefined;
  if (options.immediate === false) schedule(options.intervalMs); else void run();
  return {
    isLive: () => live,
    /** Poll now (for example after a push hint), then continue on the current cadence. */
    pollNow: () => { if (timer !== undefined) clearTimer(timer); timer = undefined; void run(); },
    stop: () => { stopped = true; if (timer !== undefined) clearTimer(timer); offState(); offTopic(); },
  };
}

/**
 * Should a page that re-reads on hints refresh for this event? Hints, a resync, and a subscription
 * confirmed again after a reconnect (changes may have been missed while disconnected).
 */
export function needsRefresh(event: PushEvent) {
  return event.type === "changed" || event.type === "resync" || (event.type === "subscribed" && event.resumed === true);
}

/** The shared client's connection state, for header indicators. */
export function usePushState() {
  const client = typeof window === "undefined" ? null : pushClient();
  const [state, setState] = React.useState<PushState>(client?.state ?? "idle");
  React.useEffect(() => {
    if (!client) return;
    setState(client.state);
    return client.onState(setState);
  }, [client]);
  return state;
}

/**
 * Subscribe a page to a push topic with polling as the fallback. While push is live the page's
 * `fallbackPoll.poll` drops to a slow safety poll (`safetyMs`, 30 s by default); when push fails
 * it resumes at `intervalMs` at once. `spec: null` just polls. Returns whether push is live.
 */
export function usePush(spec: PushSpec | null, onEvent: Listener | undefined,
  fallbackPoll: { poll?: () => void | Promise<void>; intervalMs: number; safetyMs?: number; cursor?: () => number | undefined; immediate?: boolean }) {
  const handlers = React.useRef({ onEvent, ...fallbackPoll });
  handlers.current = { onEvent, ...fallbackPoll };
  const [live, setLive] = React.useState(false);
  const poller = React.useRef<ReturnType<typeof createPushPoller>>();
  const key = spec ? pushKey(spec) : "";
  const hasPoll = !!fallbackPoll.poll;
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const controller = createPushPoller({
      client: pushClient(), spec,
      onEvent: (event) => handlers.current.onEvent?.(event),
      poll: hasPoll ? () => handlers.current.poll?.() : undefined,
      intervalMs: fallbackPoll.intervalMs, safetyMs: fallbackPoll.safetyMs, immediate: fallbackPoll.immediate,
      cursor: () => handlers.current.cursor?.(),
      onLive: setLive,
    });
    poller.current = controller;
    return () => { controller.stop(); poller.current = undefined; setLive(false); };
    // `spec` is identified by `key`; handlers are read through the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, hasPoll, fallbackPoll.intervalMs, fallbackPoll.safetyMs]);
  const pollNow = React.useCallback(() => poller.current?.pollNow(), []);
  return { live, pollNow };
}
