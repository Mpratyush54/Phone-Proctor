import http from "node:http";
import express from "express";
import { loadConfig } from "./config.js";
import { createApp, createAttemptGuard } from "./app.js";
import { Store } from "./store.js";
import { DurableStore, type Lane, type RunOptions } from "./db/checkpoint.js";
import { closePool } from "./db/pool.js";
import { startGateway } from "./gateway.js";
import { startWorker } from "./worker.js";
import { createLogger } from "./log.js";
import { isMain } from "./entrypoint.js";
import { LiveDesk } from "./live-desk.js";
import { admitMutation } from "./admission.js";
import { Keyring } from "./keyring.js";
import { webhookClaims } from "./media.js";
import { workerAdmission } from "./triage.js";
import { installSupervision } from "./supervision.js";

export interface RuntimeOptions {
  /**
   * Called when PostgreSQL cannot be recovered (reconnect bound exceeded, another instance took
   * the lock). Default: log and exit non-zero so the supervisor (systemd Restart=always, compose
   * restart: unless-stopped) restarts the process from the durable checkpoint.
   */
  onFatal?: (error: Error) => void;
  /** Overrides CONTROL_PLANE_STANDBY. */
  standby?: boolean;
}

export async function startRuntime(options: RuntimeOptions = {}) {
  const cfg = loadConfig();
  const log = createLogger("runtime", cfg.LOG_LEVEL);
  if (!cfg.DATABASE_URL) throw new Error("DATABASE_URL is required. Run the local setup script first.");
  const standby = options.standby ?? cfg.CONTROL_PLANE_STANDBY === "true";
  const keyring = Keyring.fromEnv(cfg as unknown as Parameters<typeof Keyring.fromEnv>[0]);
  const store = new Store(cfg.TOKEN_PEPPER, keyring);
  const live = new LiveDesk(store);
  const onFatal = options.onFatal ?? ((error: Error) => {
    log.fatal({ err: error }, "durable store lost; exiting for a supervised restart");
    process.exit(1);
  });
  const durable = new DurableStore(store, cfg.DATABASE_URL, keyring, { onFatal });
  /** True while a STANDBY instance waits for the active one to release the database. */
  let waiting = standby;
  const mutate = <T>(work: () => T | Promise<T>, lane?: Lane, options?: RunOptions) => durable.run(work, lane, options);
  const inspect = <T>(work: () => T) => durable.read(work);
  // Failed-attempt limits run before write-queue admission so refused or limited requests never take a slot.
  const attemptGuard = createAttemptGuard(store);
  const application = createApp(cfg, store, live, { mutate, inspect, attemptGuard });
  if (!standby) await durable.initialize();
  let worker: ReturnType<typeof startWorker> | undefined;
  const app = express();
  app.use(express.json({ limit: "512kb" }), (error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    const kind = (error as { type?: string }).type;
    if (kind === "entity.parse.failed" || kind === "entity.too.large") {
      res.status(kind === "entity.too.large" ? 413 : 400).json({ code: "VALIDATION", error: "invalid JSON request body" });
      return;
    }
    next(error);
  });
  app.use((req, res, next) => {
    // Liveness: a standby waiting for the lock is alive; an owner that lost PostgreSQL is not.
    if (req.path === "/health/live") {
      if (waiting) { res.json({ status: "live", service: "api", role: "standby" }); return; }
      if (!durable.available) {
        res.status(503).json({ status: "unavailable", service: "api", reconnecting: durable.reconnecting, error: "The durable store is unavailable." });
        return;
      }
    }
    if ((req.path.startsWith("/api/") || req.path === "/health/ready") && (waiting || !durable.available)) {
      res.status(503).json(waiting
        ? { code: "UNAVAILABLE", status: "standby", error: "This instance is a hot standby waiting for the active control plane." }
        : { code: "UNAVAILABLE", status: "unavailable", error: "The durable store is unavailable; reconnecting." });
      return;
    }
    if (req.path === "/health/ready" && !worker?.isReady()) {
      res.status(503).json({ status: "unavailable", service: "api", error: "Assessment worker has not completed a recent durable tick." });
      return;
    }
    next();
  });
  app.set("trust proxy", cfg.trustProxy);
  app.use(attemptGuard);
  app.use(durable.middleware(admitMutation(store, { mediaWebhook: (authorization) => !!webhookClaims(cfg, authorization),
    workerService: workerAdmission(store, cfg) })));
  app.use(application);
  const api = http.createServer(app);
  const listen = (server: http.Server, port: number, host: string) => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  if (standby) {
    // Answer health checks (live 200, ready 503) while waiting, so the load balancer keeps this
    // instance out of rotation until it owns the database.
    await listen(api, cfg.API_PORT, cfg.API_HOST);
    log.info({ url: `http://${cfg.API_HOST}:${cfg.API_PORT}` }, "standby: waiting for the active control plane to release the database");
    try { await durable.initialize({ standby: true }); } catch (error) {
      live.close();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      throw error;
    }
    waiting = false;
    log.info("standby: took over the database");
  }
  // Leases are in memory: after a start or takeover every candidate is uncovered until consoles
  // reconnect, so supervision gets a grace period (supervision.ts) instead of locking anyone out.
  installSupervision(store, (sessionId) => !cfg.production || live.hasCoverage(sessionId));
  const available = () => durable.available;
  const gateway = startGateway(store, { listen: false, live, mutate, available, inspect });
  const workerServer = startWorker(store, { listen: false, mutate, inspect, available, pending: () => durable.auditPending,
    alive: (at) => durable.beat(at) });
  worker = workerServer;
  // Same-origin console push without a reverse proxy (development, single host): a /console upgrade on
  // the API port is handed to the gateway, which authenticates it exactly as on its own port.
  api.on("upgrade", (req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const route = (req.url || "").split("?")[0];
    if (route === "/console") gateway.emit("upgrade", req, socket, head);
    // A candidate's coding terminal (coding.ts): authenticated by its one-time ticket.
    else if (route === "/api/v1/candidate/terminal" && typeof application.locals.terminalUpgrade === "function") application.locals.terminalUpgrade(req, socket, head);
    else socket.destroy();
  });
  api.requestTimeout = 30_000;
  api.headersTimeout = 15_000;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    live.close();
    const deadline = setTimeout(() => {
      for (const server of [api, gateway, workerServer]) server.closeAllConnections();
    }, 5000);
    deadline.unref();
    await Promise.all([api, gateway, workerServer].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    clearTimeout(deadline);
    await durable.close();
    await closePool();
  })();
  const onSignal = () => { void close().catch((error) => log.error({ err: error }, "shutdown failed")); };
  try {
    if (!api.listening) await listen(api, cfg.API_PORT, cfg.API_HOST);
    await listen(gateway, cfg.GATEWAY_PORT, cfg.GATEWAY_HOST);
    await listen(workerServer, cfg.WORKER_PORT, cfg.WORKER_HOST);
  } catch (error) {
    await close();
    throw error;
  }
  log.info({ url: `http://${cfg.API_HOST}:${cfg.API_PORT}`, persistence: "postgres", role: standby ? "active (took over from standby)" : "active" },
    "control plane ready");
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return { store, api, gateway, worker: workerServer, durable, close };
}

if (isMain(import.meta.url)) {
  startRuntime().catch((error) => {
    console.error("Control plane startup failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
