import http from "node:http";
import express from "express";
import { loadConfig } from "./config.js";
import { createApp, createAttemptGuard } from "./app.js";
import { Store } from "./store.js";
import { DurableStore } from "./db/checkpoint.js";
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

export async function startRuntime() {
  const cfg = loadConfig();
  const log = createLogger("runtime", cfg.LOG_LEVEL);
  if (!cfg.DATABASE_URL) throw new Error("DATABASE_URL is required. Run the local setup script first.");
  const keyring = Keyring.fromEnv(cfg as unknown as Parameters<typeof Keyring.fromEnv>[0]);
  const store = new Store(cfg.TOKEN_PEPPER, keyring);
  const live = new LiveDesk(store);
  const durable = new DurableStore(store, cfg.DATABASE_URL, keyring);
  const mutate = <T>(work: () => T | Promise<T>) => durable.run(work);
  const inspect = <T>(work: () => T) => durable.read(work);
  // Failed-attempt limits run before write-queue admission so refused or limited requests never take a slot.
  const attemptGuard = createAttemptGuard(store);
  const application = createApp(cfg, store, live, { mutate, inspect, attemptGuard });
  await durable.initialize();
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
    if ((req.path.startsWith("/api/") || req.path === "/health/ready") && !durable.available) {
      res.status(503).json({ code: "UNAVAILABLE", status: "unavailable", error: "Database ownership lost; service restart required" });
      return;
    }
    if (req.path === "/health/ready" && !worker.isReady()) {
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
  const available = () => durable.available;
  const gateway = startGateway(store, { listen: false, live, mutate, available, inspect });
  const worker = startWorker(store, { listen: false, mutate, inspect, available, pending: () => durable.auditPending,
    alive: (at) => durable.beat(at) });
  // Same-origin console push without a reverse proxy (development, single host): a /console upgrade on
  // the API port is handed to the gateway, which authenticates it exactly as on its own port.
  api.on("upgrade", (req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    if ((req.url || "").split("?")[0] === "/console") gateway.emit("upgrade", req, socket, head);
    else socket.destroy();
  });
  api.requestTimeout = 30_000;
  api.headersTimeout = 15_000;
  const listen = (server: http.Server, port: number, host: string) => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    live.close();
    const deadline = setTimeout(() => {
      for (const server of [api, gateway, worker]) server.closeAllConnections();
    }, 5000);
    deadline.unref();
    await Promise.all([api, gateway, worker].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    clearTimeout(deadline);
    await durable.close();
    await closePool();
  })();
  const onSignal = () => { void close().catch((error) => log.error({ err: error }, "shutdown failed")); };
  try {
    await listen(api, cfg.API_PORT, cfg.API_HOST);
    await listen(gateway, cfg.GATEWAY_PORT, cfg.GATEWAY_HOST);
    await listen(worker, cfg.WORKER_PORT, cfg.WORKER_HOST);
  } catch (error) {
    await close();
    throw error;
  }
  log.info({ url: `http://${cfg.API_HOST}:${cfg.API_PORT}`, persistence: "postgres", topology: "single-instance" }, "control plane ready");
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return { store, api, gateway, worker, close };
}

if (isMain(import.meta.url)) {
  startRuntime().catch((error) => {
    console.error("Control plane startup failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
