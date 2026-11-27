import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { globalStore, onCommandQueued, RETENTION, type Store } from "./store.js";
import { loadAjv, rejectUnknownMajor } from "./contracts.js";
import { isMain } from "./entrypoint.js";
import { startAssessmentForSession } from "./assessment.js";
import type { LiveDesk } from "./live-desk.js";
import { managedFingerprint } from "./desktop.js";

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

interface GatewayOptions {
  listen?: boolean; port?: number; host?: string;
  mutate?: <T>(work: () => T | Promise<T>) => Promise<T>;
  inspect?: <T>(work: () => T) => Promise<T>;
  live?: LiveDesk;
  available?: () => boolean;
}

export function startGateway(store: Store = globalStore, opts: GatewayOptions = {}) {
  const cfg = loadConfig();
  const log = createLogger("gateway", cfg.LOG_LEVEL);
  const agents = new Map<string, WebSocket>();
  const authenticated = new WeakMap<WebSocket, { sessionId: string; deviceId: string; secret: string }>();
  const delivered = new WeakMap<WebSocket, Set<string>>();
  const liveDemand = new WeakMap<WebSocket, { kinds: string; at: number }>();
  const consoles = new Map<WebSocket, { examId: string; session: string; seq: number }>();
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
  const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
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
        try {
          const ctx = store.lookupStaff(console.session);
          if (!ctx) throw new Error("session expired");
          store.require(ctx, "session.read");
          const exam = store.exams.get(console.examId);
          if (!exam) throw new Error("exam missing");
          store.assertOrg(ctx, exam.orgId);
          for (const item of store.deltas(console.examId, console.seq)) {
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

  wss.on("connection", (ws, req) => {
    if (draining || wss.clients.size > cfg.GATEWAY_MAX_CONNECTIONS * 2) { ws.close(4429, "capacity"); return; }
    if (req.headers.origin && !cfg.origins.includes(req.headers.origin)) { ws.close(4403, "origin"); return; }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const deadline = setTimeout(() => { if (!authenticated.has(ws) && !consoles.has(ws)) ws.close(4408, "authentication timeout"); }, 10_000);
    deadline.unref();
    if (url.pathname === "/console") {
      void inspect(() => {
        try {
          const raw = req.headers.cookie?.split(";").map((s) => s.trim()).find((s) => s.startsWith("pp_session="))?.slice(11) || "";
          const ctx = store.lookupStaff(raw);
          if (!ctx) throw new Error("authentication required");
          store.require(ctx, "session.read");
          const examId = url.searchParams.get("exam_id") || "";
          const exam = store.exams.get(examId);
          if (!exam) throw new Error("exam missing");
          store.assertOrg(ctx, exam.orgId);
          const seq = Number(url.searchParams.get("after_seq") || 0);
          if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("invalid cursor");
          consoles.set(ws, { examId, session: raw, seq });
          clearTimeout(deadline);
        } catch { ws.close(4403, "console access denied"); }
      }).catch(() => ws.close(1011, "service unavailable"));
    } else if (url.pathname !== "/" && url.pathname !== "/agent") {
      ws.close(4404, "unknown endpoint");
    } else {
      let deviceFingerprint: string | undefined;
      try { deviceFingerprint = managedFingerprint(cfg, { get: (name) => {
        const value = req.headers[name.toLowerCase()];
        return typeof value === "string" ? value : undefined;
      } }); }
      catch { ws.close(4403, "managed desktop certificate required"); return; }
      let hello = false;
      let bucket = { count: 0, start: Date.now() };
      let pending = 0;
      let messageChain = Promise.resolve();
      ws.on("message", (data) => {
        if (Date.now() - bucket.start >= 1000) bucket = { count: 0, start: Date.now() };
        if (++bucket.count > 40 || ++pending > 40) { ws.close(4429, "rate limit"); return; }
        messageChain = messageChain.then(async () => {
          const outgoing: unknown[] = [];
          try {
            const msg = JSON.parse(String(data));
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
                });
              }
              send(ws, { v: 1, type: "heartbeat-ok" });
              return;
            }
            if (msg.type === "event") {
              const auth = authenticated.get(ws);
              if (!auth || agents.get(auth.sessionId) !== ws) { ws.close(4401, "resume required"); return; }
              spendEventBytes(auth.sessionId, validateEventMessage(msg));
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
                if (session.observed === "IN_EXAM") session.observed = "DEGRADED";
                session.connGen += 1;
                session.connectivity = "online";
                store.presence.set(session.id, { online: true, ts: Date.now() });
                store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { connectivity: "online", lifecycle: session.observed } });
                store.noteConnection(session.id, true);
                // Install socket ownership only after the transaction commits below.
                const policy = store.capturePolicy(session.examId);
                outgoing.push({ v: 1, type: "resumed", payload: { session_id: session.id, connection_generation: session.connGen,
                  camera_enabled: policy.open && policy.camera, screen_enabled: policy.open && policy.screen, acked_through: store.cursors.get(session.id) || 0,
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
                store.agentCapabilities.set(session.id, { allowed, observationMode: p.observation_mode, deviceId: auth.deviceId });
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
            const code = (error as { code?: string }).code || "UNAVAILABLE";
            const retryAfterS = (error as { retryAfterS?: number }).retryAfterS;
            send(ws, { v: 1, type: "nack", payload: { code, terminal: code === "SCHEMA_REJECT" || code === "AUTH_DENIED",
              ...(retryAfterS ? { retry_after_s: retryAfterS } : {}) } });
            if (code === "AUTH_DENIED") ws.close(4401, "invalid credential");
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
  server.on("close", () => { clearInterval(timer); unsubscribe(); });
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    draining = true;
    clearInterval(timer);
    unsubscribe();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    return close(callback);
  }) as typeof server.close;
  if (opts.listen !== false) server.listen(opts.port ?? cfg.GATEWAY_PORT, opts.host ?? cfg.GATEWAY_HOST, () => log.info("gateway listening"));
  return server;
}

if (isMain(import.meta.url)) {
  console.error("Run npm run dev to start the API, gateway and worker together.");
  process.exitCode = 1;
}
