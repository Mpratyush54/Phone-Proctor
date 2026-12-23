import http from "node:http";
import type { Duplex } from "node:stream";
import express from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { globalStore, onCommandQueued, RETENTION, type Store } from "./store.js";
import { loadAjv, rejectUnknownMajor } from "./contracts.js";
import { isMain } from "./entrypoint.js";
import { startAssessmentForSession } from "./assessment.js";
import type { LiveDesk } from "./live-desk.js";
import { managedFingerprint } from "./desktop.js";
import { mediaPolicy } from "./media.js";
import { ConsolePush, type PushOptions } from "./push.js";

/**
 * NACK codes after which resending the same message can never succeed. Batch-scoped ones
 * (the server already holds that sequence number with other content) name the event so
 * the agent quarantines it and continues; the others end the connection.
 */
export const TERMINAL_NACKS = new Set(["SCHEMA_REJECT", "AUTH_DENIED", "EVENT_CONFLICT", "HASH_MISMATCH"]);
export const BATCH_TERMINAL_NACKS = new Set(["EVENT_CONFLICT", "HASH_MISMATCH"]);

/** Per-session event byte budget: sustained rate and burst. */
export const EVENT_BYTES_PER_SECOND = 64 * 1024;
export const EVENT_BYTES_BURST = 512 * 1024;

type Validator = ((value: unknown) => boolean) & { errors?: unknown };
let eventValidator: Validator | undefined;
function validateEventMessage(msg: unknown) {
  eventValidator ??= loadAjv().getSchema("event") as Validator;
  if (!eventValidator(msg)) throw Object.assign(new Error("event does not match contract"), { code: "SCHEMA_REJECT" });
  const bytes = Buffer.byteLength(JSON.stringify((msg as { payload: unknown }).payload));
  if (bytes > RETENTION.eventPayloadBytes) throw Object.assign(new Error("event payload too large"), { code: "SCHEMA_REJECT" });
  return bytes;
}

/** Agents without upgrade credentials must send a valid `resume` within this window. */
export const FIRST_MESSAGE_AUTH_MS = 3000;
/** Default pending (not yet authenticated) agent sockets per client address and in total (GATEWAY_PENDING_*). */
export const PENDING_PER_ADDRESS = 8;
export const PENDING_TOTAL = 128;

type UpgradeAuth = {
  /** `examId` is set for the legacy single-exam delta feed (`?exam_id=`); push-only sockets subscribe to topics instead. */
  console?: { examId?: string; session: string; seq: number };
  agent?: { deviceFingerprint?: string; preauth?: { sessionId: string; deviceId: string; secret: string }; release?: () => void };
};

/** Client address with Express `req.ip` semantics, so TRUST_PROXY applies to the gateway exactly as to the API. */
export function clientAddress(trustProxy: boolean | number | string) {
  const app = express();
  app.set("trust proxy", trustProxy);
  return (req: http.IncomingMessage): string => {
    const view = Object.create(app.request, {
      app: { value: app }, headers: { value: req.headers }, socket: { value: req.socket }, connection: { value: req.socket },
    }) as { ip?: string };
    return view.ip || req.socket.remoteAddress || "unknown";
  };
}

interface GatewayOptions {
  listen?: boolean; port?: number; host?: string;
  mutate?: <T>(work: () => T | Promise<T>) => Promise<T>;
  inspect?: <T>(work: () => T) => Promise<T>;
  live?: LiveDesk;
  available?: () => boolean;
  /** Console push tuning (tests, load runs). */
  push?: PushOptions;
}

export function startGateway(store: Store = globalStore, opts: GatewayOptions = {}) {
  const cfg = loadConfig();
  const log = createLogger("gateway", cfg.LOG_LEVEL);
  const agents = new Map<string, WebSocket>();
  const authenticated = new WeakMap<WebSocket, { sessionId: string; deviceId: string; secret: string }>();
  const delivered = new WeakMap<WebSocket, Set<string>>();
  const liveDemand = new WeakMap<WebSocket, { kinds: string; at: number }>();
  const consoles = new Map<WebSocket, { examId?: string; session: string; seq: number }>();
  const eventBudget = new Map<string, { tokens: number; at: number }>();
  const spendEventBytes = (sessionId: string, bytes: number) => {
    const now = Date.now();
    if (eventBudget.size > 4096) {
      // Buckets outlive reconnects (a reconnect must not refill the budget); drop only long-idle ones.
      for (const [id, b] of eventBudget) if (now - b.at > 600_000) eventBudget.delete(id);
    }
    const bucket = eventBudget.get(sessionId) || { tokens: EVENT_BYTES_BURST, at: now };
    bucket.tokens = Math.min(EVENT_BYTES_BURST, bucket.tokens + (now - bucket.at) * EVENT_BYTES_PER_SECOND / 1000);
    bucket.at = now;
    eventBudget.set(sessionId, bucket);
    if (bucket.tokens < bytes) {
      // Tell the agent how long to back off on the same socket instead of reconnecting.
      const retryAfterS = Math.min(60, Math.max(1, Math.ceil((bytes - bucket.tokens) / EVENT_BYTES_PER_SECOND)));
      throw Object.assign(new Error("event byte rate exceeded"), { code: "RATE_LIMITED", retryAfterS });
    }
    bucket.tokens -= bytes;
  };
  const mutate = opts.mutate || (async <T>(work: () => T | Promise<T>) => work());
  const inspect = opts.inspect || (async <T>(work: () => T) => work());
  const push = new ConsolePush(store, { inspect, live: opts.live, log, ...opts.push });
  const send = (ws: WebSocket, body: unknown) => { if (ws.readyState === 1) ws.send(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    if (req.url === "/health/live" || req.url === "/health/ready") {
      const checks = store.health();
      const ready = opts?.available ? opts.available() : !cfg.production && (!cfg.DATABASE_URL || checks.postgres === "ok");
      res.statusCode = req.url.endsWith("ready") && !ready ? 503 : 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: req.url.endsWith("live") ? "live" : ready ? "ready" : "unavailable", service: "gateway", agents: agents.size, checks }));
    } else { res.statusCode = 404; res.end(); }
  });
  // Upgrades are authenticated before a WebSocket exists (see the upgrade handler below).
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const addressOf = clientAddress(cfg.trustProxy);
  /** Agent sockets that have not yet proved a device credential, per client address and in total. */
  const pendingByAddress = new Map<string, number>();
  let pendingTotal = 0;
  let pumping = false;
  let draining = false;
  let wake = false;
  const pump = () => {
    if (pumping) { wake = true; return; }
    if (!agents.size && !consoles.size) return;
    pumping = true;
    wake = false;
    void inspect(() => {
      for (const [sessionId, ws] of agents) {
        const auth = authenticated.get(ws);
        if (!auth || ws.readyState !== 1) continue;
        try { if (!store.authenticateDevice(sessionId, auth.deviceId, auth.secret, "laptop")) throw new Error("credential revoked"); }
        catch { ws.close(4401, "credential revoked"); continue; }
        if (opts.live && store.agentCapabilities.get(sessionId)?.observationMode === "desktop-v1") {
          const demand = opts.live.demand(sessionId);
          const { kinds } = demand;
          const key = demand.mode + ":" + kinds.join(",");
          const last = liveDemand.get(ws);
          const now = Date.now();
          if (last?.kinds !== key || (kinds.length && now - last.at >= 2000)) {
            liveDemand.set(ws, { kinds: key, at: now });
            send(ws, { v: 1, type: "live-demand", payload: demand });
          }
        }
        const seen = delivered.get(ws)!;
        for (const cmd of store.pendingCommands(sessionId)) {
          if (seen.has(cmd.id)) continue;
          if (["EXAM_START", "START", "EXAM_RESUME", "RESUME"].includes(cmd.type)
              && (!store.agentCapabilities.has(sessionId) || !store.assessmentReady(sessionId))) continue;
          if (cfg.production && ["EXAM_START", "START", "EXAM_RESUME", "RESUME"].includes(cmd.type) &&
              store.assessments.has(store.sessions.get(sessionId)!.examId) && !opts.live?.hasCoverage(sessionId)) continue;
          seen.add(cmd.id);
          send(ws, { v: 1, type: "command", payload: {
            command_id: cmd.id, type: cmd.type, idempotency_key: cmd.idempotencyKey, session_id: sessionId,
            control_generation: cmd.controlGen,
            body: (cmd as typeof cmd & { body?: unknown }).body || {},
          } });
        }
      }
      for (const [ws, console] of consoles) {
        // Sockets that subscribed to topics get exam.deltas from console push instead.
        if (push.isPushClient(ws)) continue;
        try {
          const ctx = store.lookupStaff(console.session);
          if (!ctx) throw new Error("session expired");
          store.require(ctx, "session.read");
          const exam = store.exams.get(console.examId!);
          if (!exam) throw new Error("exam missing");
          store.assertOrg(ctx, exam.orgId);
          store.requireOnExam(ctx, "session.read", exam.id);
          for (const item of store.deltas(console.examId!, console.seq)) {
            send(ws, { v: 1, type: "console-delta", payload: item });
            console.seq = item.stream_seq;
          }
        } catch { ws.close(4403, "access expired"); }
      }
    }).catch((error) => log.error({ error }, "gateway read failed")).finally(() => {
      pumping = false;
      if (wake && !draining) setImmediate(pump);
    });
  };
  const timer = setInterval(pump, cfg.COMMAND_POLL_MS);
  timer.unref();
  // Event-driven delivery: a queued command wakes the pump. The pump reads through
  // the consistent read path, so it only sees the command after its write commits.
  const unsubscribe = onCommandQueued(store, (sessionId) => {
    if (!draining && agents.has(sessionId)) setImmediate(pump);
  });

  /**
   * Authentication happens at the HTTP upgrade, before a WebSocket is allocated:
   * - /console needs a valid staff session cookie with session.read on an exam in scope;
   * - an agent may present X-Session-Id, X-Device-Credential-Id and Authorization: Bearer <refresh token>;
   * - agents without headers (the first-message `resume` flow) are admitted only within a per-address
   *   and total cap of pending unauthenticated sockets, and must prove a credential within 3 seconds.
   */
  const deviceHeaders = (req: http.IncomingMessage) => {
    const header = (name: string) => { const value = req.headers[name]; return typeof value === "string" ? value : undefined; };
    const sessionId = header("x-session-id"), deviceId = header("x-device-credential-id");
    const secret = /^Bearer (\S{1,512})$/.exec(header("authorization") || "")?.[1];
    if (sessionId === undefined && deviceId === undefined && header("authorization") === undefined) return undefined;
    return { sessionId, deviceId, secret };
  };
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const reject = (status: number, reason: string) => {
      if (socket.writable) socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (String(req.headers.upgrade || "").toLowerCase() !== "websocket") return reject(400, "Bad Request");
    if (draining || wss.clients.size >= cfg.GATEWAY_MAX_CONNECTIONS * 2) return reject(503, "Service Unavailable");
    if (req.headers.origin && !cfg.origins.includes(req.headers.origin)) return reject(403, "Forbidden");
    let url: URL;
    try { url = new URL(req.url || "/", "http://127.0.0.1"); } catch { return reject(400, "Bad Request"); }
    const accept = (auth: UpgradeAuth) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, auth));
    if (url.pathname === "/console") {
      void inspect(() => {
        const raw = req.headers.cookie?.split(";").map((s) => s.trim()).find((s) => s.startsWith("pp_session="))?.slice(11) || "";
        const ctx = raw ? store.lookupStaff(raw) : null;
        if (!ctx) return 401;
        const examId = url.searchParams.get("exam_id") || "";
        const seq = Number(url.searchParams.get("after_seq") || 0);
        // Without exam_id the socket only carries console push topics, each authorized on subscribe.
        if (!ctx.permissions.has("session.read") || (url.searchParams.has("exam_id") && !(store.hasExamScope(ctx, examId) && store.examContext(ctx, examId).permissions.has("session.read")))) return 403;
        if (!Number.isSafeInteger(seq) || seq < 0) return 400;
        return { console: { examId: url.searchParams.has("exam_id") ? examId : undefined, session: raw, seq } };
      }).then((result) => {
        if (typeof result === "number") return reject(result, result === 401 ? "Unauthorized" : result === 400 ? "Bad Request" : "Forbidden");
        accept(result);
      }).catch(() => reject(503, "Service Unavailable"));
      return;
    }
    if (url.pathname !== "/" && url.pathname !== "/agent") return reject(404, "Not Found");
    let deviceFingerprint: string | undefined;
    try { deviceFingerprint = managedFingerprint(cfg, { get: (name) => {
      const value = req.headers[name.toLowerCase()];
      return typeof value === "string" ? value : undefined;
    } }); }
    catch { return reject(403, "Forbidden"); }
    const presented = deviceHeaders(req);
    if (presented) {
      const { sessionId, deviceId, secret } = presented;
      if (!sessionId || !deviceId || !secret) return reject(401, "Unauthorized");
      void inspect(() => store.authenticateDevice(sessionId, deviceId, secret, "laptop") &&
        (!deviceFingerprint || deviceFingerprint === store.devices.get(deviceId)?.managedFingerprint))
        .then((ok) => ok ? accept({ agent: { deviceFingerprint, preauth: { sessionId, deviceId, secret } } }) : reject(401, "Unauthorized"))
        .catch(() => reject(503, "Service Unavailable"));
      return;
    }
    const address = addressOf(req);
    const count = pendingByAddress.get(address) || 0;
    if (count >= cfg.GATEWAY_PENDING_PER_ADDRESS || pendingTotal >= cfg.GATEWAY_PENDING_TOTAL) return reject(429, "Too Many Requests");
    pendingByAddress.set(address, count + 1);
    pendingTotal += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      pendingTotal -= 1;
      const left = (pendingByAddress.get(address) || 1) - 1;
      if (left > 0) pendingByAddress.set(address, left); else pendingByAddress.delete(address);
    };
    socket.once("close", release);
    accept({ agent: { deviceFingerprint, release } });
  });

  wss.on("connection", (ws: WebSocket, _req: http.IncomingMessage, upgrade: UpgradeAuth) => {
    let verified = false;
    const deadline = setTimeout(() => { if (!verified && !authenticated.has(ws) && !upgrade.console) ws.close(4408, "authentication timeout"); },
      upgrade.agent && !upgrade.agent.preauth ? FIRST_MESSAGE_AUTH_MS : 10_000);
    deadline.unref();
    if (upgrade.console) {
      if (upgrade.console.examId) consoles.set(ws, upgrade.console);
      push.attach(ws, upgrade.console.session);
      clearTimeout(deadline);
    } else if (upgrade.agent) {
      const { deviceFingerprint, preauth } = upgrade.agent;
      const release = () => upgrade.agent?.release?.();
      ws.once("close", release);
      let hello = false;
      let bucket = { count: 0, start: Date.now() };
      let pending = 0;
      let messageChain = Promise.resolve();
      /** Received, not yet processed messages, in order. Each chain step takes the next one. */
      const inbox: WebSocket.RawData[] = [];
      const nackFor = (msg: { type?: unknown; seq_no?: unknown; batch_id?: unknown } | undefined, error: unknown) => {
        const code = (error as { code?: string }).code || "UNAVAILABLE";
        const retryAfterS = (error as { retryAfterS?: number }).retryAfterS;
        log.warn({ code, type: msg?.type, error: (error as Error)?.message?.slice(0, 200) }, "gateway nack");
        const batch = BATCH_TERMINAL_NACKS.has(code) && msg?.type === "event" && Number.isSafeInteger(msg.seq_no)
          ? { scope: "batch", seq_no: msg.seq_no, ...(typeof msg.batch_id === "string" ? { batch_id: msg.batch_id.slice(0, 200) } : {}) } : {};
        send(ws, { v: 1, type: "nack", payload: { code, terminal: TERMINAL_NACKS.has(code), ...batch,
          ...(retryAfterS ? { retry_after_s: retryAfterS } : {}) } });
        if (code === "AUTH_DENIED") ws.close(4401, "invalid credential");
        return code;
      };
      /**
       * Event messages already waiting behind this one (an agent flushes up to 20 at once) join it
       * in one write transaction instead of one transaction each (#117). Anything that is not a
       * valid event stays queued for its own step.
       */
      const takeQueuedEvents = (sessionId: string) => {
        const taken: Array<Record<string, unknown>> = [];
        while (inbox.length && taken.length < 19) {
          let next: Record<string, unknown>;
          try { next = JSON.parse(String(inbox[0])); } catch { break; }
          if (!next || typeof next !== "object" || Array.isArray(next) || next.type !== "event" || next.v !== 1) break;
          try { spendEventBytes(sessionId, validateEventMessage(next)); } catch { break; }
          inbox.shift();
          taken.push(next);
        }
        return taken;
      };
      const ingestOne = (auth: { sessionId: string; deviceId: string; secret: string }, msg: Record<string, any>) => mutate(async () => {
        if (agents.get(auth.sessionId) !== ws) throw Object.assign(new Error("resume required"), { code: "AUTH_DENIED" });
        if (!store.authenticateDevice(auth.sessionId, auth.deviceId, auth.secret, "laptop")) throw Object.assign(new Error("credential revoked"), { code: "AUTH_DENIED" });
        const result = store.ingestEvent(auth.sessionId, msg.seq_no, msg.batch_id, msg.payload_hash, msg.payload);
        await store.awaitDurable();
        return result;
      });
      const ingestBatch = async (auth: { sessionId: string; deviceId: string; secret: string }, batch: Array<Record<string, any>>) => {
        let results: Array<{ acked_through: number }> | undefined;
        try {
          results = await mutate(async () => {
            if (agents.get(auth.sessionId) !== ws) throw Object.assign(new Error("resume required"), { code: "AUTH_DENIED" });
            if (!store.authenticateDevice(auth.sessionId, auth.deviceId, auth.secret, "laptop")) throw Object.assign(new Error("credential revoked"), { code: "AUTH_DENIED" });
            const rows = batch.map((msg) => store.ingestEvent(auth.sessionId, msg.seq_no, msg.batch_id, msg.payload_hash, msg.payload));
            await store.awaitDurable();
            return rows;
          });
        } catch {
          // The whole batch rolled back. Isolate the failure: one transaction per event, exactly
          // as without batching, so each event gets its own ACK or NACK.
          for (const msg of batch) {
            try {
              const result = await ingestOne(auth, msg);
              send(ws, { v: 1, type: "ack", payload: { acked_through: result.acked_through, session_id: auth.sessionId } });
            } catch (error) {
              if (nackFor(msg, error) === "AUTH_DENIED") return;
            }
          }
          return;
        }
        for (const result of results) send(ws, { v: 1, type: "ack", payload: { acked_through: result.acked_through, session_id: auth.sessionId } });
      };
      ws.on("message", (raw) => {
        if (Date.now() - bucket.start >= 1000) bucket = { count: 0, start: Date.now() };
        if (++bucket.count > 40 || ++pending > 40) { ws.close(4429, "rate limit"); return; }
        inbox.push(raw);
        messageChain = messageChain.then(async () => {
          const outgoing: unknown[] = [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          let msg: any;
          try {
            // An earlier step may have taken this message into its event batch.
            const data = inbox.shift();
            if (data === undefined) return;
            msg = JSON.parse(String(data));
            if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw Object.assign(new Error("invalid envelope"), { code: "SCHEMA_REJECT" });
            rejectUnknownMajor(msg);
            if (msg.type === "hello") {
              if (hello) throw Object.assign(new Error("hello already received"), { code: "CONFLICT" });
              hello = true;
              send(ws, { v: 1, type: "hello-ok" });
              return;
            }
            if (!hello) { ws.close(4400, "hello required"); return; }
            if (msg.type === "live-frame") {
              const auth = authenticated.get(ws);
              if (!opts.live || !auth || agents.get(auth.sessionId) !== ws) return;
              const verified = await inspect(() => store.authenticateDevice(auth.sessionId, auth.deviceId, auth.secret, "laptop") &&
                store.agentCapabilities.get(auth.sessionId)?.observationMode === "desktop-v1");
              if (verified) await opts.live.ingest(auth.sessionId, msg.payload?.kind, msg.payload?.data, inspect);
              return;
            }
            if (msg.type === "heartbeat") {
              // Presence is ephemeral: a heartbeat only enters the checkpoint queue when
              // it changes durable connectivity (for example after the worker marked it offline).
              const auth = authenticated.get(ws);
              if (!auth || agents.get(auth.sessionId) !== ws) { ws.close(4401, "resume required"); return; }
              const stale = await inspect(() => {
                if (!store.authenticateDevice(auth.sessionId, auth.deviceId, auth.secret, "laptop")) throw Object.assign(new Error("credential revoked"), { code: "AUTH_DENIED" });
                store.presence.set(auth.sessionId, { online: true, ts: Date.now() });
                return store.sessions.get(auth.sessionId)?.connectivity !== "online";
              });
              if (stale) {
                await mutate(() => {
                  const session = store.sessions.get(auth.sessionId);
                  if (!session || session.connectivity === "online") return;
                  session.connectivity = "online";
                  store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { connectivity: "online" } });
                  // Recovery after a heartbeat timeout: RECONNECTED once, and the exam clock restarts.
                  store.noteConnection(session.id, true, "heartbeat_resumed");
                });
              }
              send(ws, { v: 1, type: "heartbeat-ok" });
              return;
            }
            if (msg.type === "event") {
              const auth = authenticated.get(ws);
              if (!auth || agents.get(auth.sessionId) !== ws) { ws.close(4401, "resume required"); return; }
              spendEventBytes(auth.sessionId, validateEventMessage(msg));
              const queued = takeQueuedEvents(auth.sessionId);
              if (queued.length) { await ingestBatch(auth, [msg, ...queued]); return; }
            }
            if (msg.type === "resume") {
              if (authenticated.has(ws)) throw Object.assign(new Error("already authenticated"), { code: "CONFLICT" });
              const p = msg.payload || {};
              if (preauth && (p.session_id !== preauth.sessionId || p.device_credential_id !== preauth.deviceId || p.refresh_token !== preauth.secret)) {
                throw Object.assign(new Error("resume does not match upgrade credentials"), { code: "AUTH_DENIED" });
              }
              // Verify on the read path first: a failed resume never enters the serialized write queue.
              const valid = typeof p.session_id === "string" && typeof p.device_credential_id === "string" && typeof p.refresh_token === "string" &&
                await inspect(() => store.authenticateDevice(p.session_id, p.device_credential_id, p.refresh_token, "laptop") &&
                  (!deviceFingerprint || deviceFingerprint === store.devices.get(p.device_credential_id)?.managedFingerprint));
              if (!valid) throw Object.assign(new Error("invalid credential"), { code: "AUTH_DENIED" });
              if (!verified) { verified = true; release(); }
            } else {
              const auth = authenticated.get(ws);
              if (!auth || agents.get(auth.sessionId) !== ws) { ws.close(4401, "resume required"); return; }
            }
            await mutate(async () => {
              if (msg.type === "resume") {
                if (authenticated.has(ws)) throw Object.assign(new Error("already authenticated"), { code: "CONFLICT" });
                const p = msg.payload || {};
                if (!store.authenticateDevice(p.session_id, p.device_credential_id, p.refresh_token, "laptop")) throw Object.assign(new Error("invalid credential"), { code: "AUTH_DENIED" });
                if (deviceFingerprint && deviceFingerprint !== store.devices.get(p.device_credential_id)?.managedFingerprint) {
                  throw Object.assign(new Error("device certificate mismatch"), { code: "AUTH_DENIED" });
                }
                if (!agents.has(p.session_id) && agents.size >= cfg.GATEWAY_MAX_CONNECTIONS) { ws.close(4429, "capacity"); return; }
                const session = store.sessions.get(p.session_id)!;
                store.agentCapabilities.delete(session.id);
                // IN_EXAM -> DEGRADED: the interruption is recorded; a clean reconnect resumes by itself (#127).
                store.noteReconnect(session.id, p.device_credential_id);
                session.connGen += 1;
                session.connectivity = "online";
                store.presence.set(session.id, { online: true, ts: Date.now() });
                store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { connectivity: "online", lifecycle: session.observed } });
                store.noteConnection(session.id, true);
                // Install socket ownership only after the transaction commits below.
                const policy = mediaPolicy(store, session.examId);
                outgoing.push({ v: 1, type: "resumed", payload: { session_id: session.id, connection_generation: session.connGen,
                  camera_enabled: policy.open && policy.camera, screen_enabled: policy.open && policy.screen, acked_through: store.cursors.get(session.id) || 0,
                  microphone_enabled: policy.open && policy.microphone, media_transport: policy.transport,
                  audio_beacon_enabled: policy.open && policy.audioBeacon,
                  // network.ts: the laptop applies its network lock (and must, to start) and reports its hotspot.
                  network_lock_required: policy.open && policy.networkLockRequired,
                  hotspot_required: policy.open && policy.hotspotRequired,
                  // Windows exam lockdown (desktop app): on while the exam runs; the assistive tools it leaves available.
                  lockdown_enabled: policy.open && policy.lockdown, lockdown_assistive: policy.lockdownAssistive,
                  desired_lifecycle_state: session.desired, observed_lifecycle_state: session.observed,
                  control_generation: session.controlGen, pending_commands: store.pendingCommands(session.id).length } });
                return;
              }
              const auth = authenticated.get(ws);
              if (!auth || agents.get(auth.sessionId) !== ws) { ws.close(4401, "resume required"); return; }
              if (!store.authenticateDevice(auth.sessionId, auth.deviceId, auth.secret, "laptop")) throw Object.assign(new Error("credential revoked"), { code: "AUTH_DENIED" });
              if (msg.type === "agent-status") {
                const p = msg.payload || {};
                const session = store.sessions.get(auth.sessionId)!;
                const state = p.observed_lifecycle_state;
                const pausedUpdate = state === "PAUSED" && session.observed === "PAUSED" && ["PAUSED", "IN_EXAM"].includes(session.desired);
                const waitingForStart = session.desired === "IN_EXAM" && session.observed === "READY" && !store.examAttempts.has(session.enrollmentId);
                if ((!pausedUpdate && !["READY", "DEGRADED", "BLOCKED"].includes(state)) || session.desired === "ENDED" || session.observed === "ENDED"
                  || (state === "READY" && session.desired !== "READY" && !waitingForStart
                    && !store.pendingCommands(session.id).some((command) => ["EXAM_START", "START"].includes(command.type)))) {
                  throw Object.assign(new Error("invalid precheck transition"), { code: "CONFLICT" });
                }
                const allowed = p.allowed_capabilities;
                if (!Array.isArray(allowed) || allowed.some((v) => typeof v !== "string" || !["camera", "microphone", "screen", "keystrokes", "network_monitor"].includes(v))
                  || typeof p.observation_mode !== "string" || p.observation_mode.length > 100) {
                  throw Object.assign(new Error("invalid capabilities"), { code: "SCHEMA_REJECT" });
                }
                session.observed = state;
                store.syncExamClock(session.id);
                store.agentCapabilities.set(session.id, { allowed, observationMode: p.observation_mode, deviceId: auth.deviceId });
                // #127: after a reconnect, a healthy agent whose journal is replayed resumes without an invigilator.
                if (state === "DEGRADED") store.noteResumeReport(session.id, auth.deviceId, p.resume_ready, p.wal_through);
                else delete session.autoResume;
                store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { lifecycle: state, desktop_ready: store.assessmentReady(session.id) } });
                outgoing.push({ v: 1, type: "agent-status-ok", payload: { observed_lifecycle_state: state } });
              } else if (msg.type === "event") {
                const result = store.ingestEvent(auth.sessionId, msg.seq_no, msg.batch_id, msg.payload_hash, msg.payload);
                await store.awaitDurable();
                outgoing.push({ v: 1, type: "ack", payload: { acked_through: result.acked_through, session_id: auth.sessionId } });
              } else if (msg.type === "command-result") {
                const p = msg.payload || {};
                const result = store.commandResult(auth.sessionId, p.command_id, p.ok, p.observed_lifecycle_state, { displayed_at: p.displayed_at });
                if (result.status === "acked" && ["EXAM_START", "START", "EXAM_RESUME", "RESUME"].includes(result.type)) {
                  startAssessmentForSession(store, auth.sessionId, !cfg.production || opts.live?.hasCoverage(auth.sessionId) === true);
                }
                outgoing.push({ v: 1, type: "command-result-ok", payload: { command_id: result.id, status: result.status } });
              } else throw Object.assign(new Error("unknown message type"), { code: "SCHEMA_REJECT" });
            });
            if (msg.type === "resume" && outgoing.length) {
              const p = msg.payload;
              const previous = agents.get(p.session_id);
              if (previous && previous !== ws) previous.close(4409, "takeover");
              opts.live?.forget(p.session_id);
              agents.set(p.session_id, ws);
              authenticated.set(ws, { sessionId: p.session_id, deviceId: p.device_credential_id, secret: p.refresh_token });
              delivered.set(ws, new Set());
              clearTimeout(deadline);
            }
            for (const reply of outgoing) send(ws, reply);
          } catch (error) {
            nackFor(msg, error);
          } finally { pending -= 1; }
        }).catch((error) => { log.error({ error }, "gateway message failure"); ws.close(1011, "message failure"); });
      });
    }
    ws.on("error", (error) => log.warn({ error }, "websocket error"));
    ws.on("close", () => {
      clearTimeout(deadline);
      consoles.delete(ws);
      const auth = authenticated.get(ws);
      if (!draining && auth && agents.get(auth.sessionId) === ws) {
        agents.delete(auth.sessionId);
        void mutate(() => {
          const session = store.sessions.get(auth.sessionId);
          if (session) {
            session.connectivity = "offline";
            opts.live?.forget(session.id);
            store.presence.set(session.id, { online: false, ts: Date.now() });
            store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { connectivity: "offline" } });
            store.noteConnection(session.id, false, "laptop connection closed");
          }
        }).catch((error) => log.error({ error }, "disconnect state failed"));
      }
    });
  });
  server.on("close", () => { clearInterval(timer); unsubscribe(); push.close(); });
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    draining = true;
    clearInterval(timer);
    unsubscribe();
    push.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    return close(callback);
  }) as typeof server.close;
  if (opts.listen !== false) server.listen(opts.port ?? cfg.GATEWAY_PORT, opts.host ?? cfg.GATEWAY_HOST, () => log.info("gateway listening"));
  return Object.assign(server, { push });
}

if (isMain(import.meta.url)) {
  console.error("Run npm run dev to start the API, gateway and worker together.");
  process.exitCode = 1;
}
