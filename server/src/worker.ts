import http from "node:http";
import { loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { globalStore } from "./store.js";
import { isMain } from "./entrypoint.js";
import { settleAssessments } from "./assessment.js";

export function startWorker(store = globalStore, opts?: { listen?: boolean; available?: () => boolean; mutate?: <T>(work: () => T | Promise<T>) => Promise<T> }) {
  const cfg = loadConfig();
  const log = createLogger("worker", cfg.LOG_LEVEL);
  let lastSuccessfulTick = 0;
  const isReady = () => (opts?.available?.() ?? !cfg.production) && Date.now() - lastSuccessfulTick < 5000;
  const server = http.createServer((req, res) => {
    if (req.url === "/health/live") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "live", service: "worker" }));
      return;
    }
    if (req.url === "/health/ready") {
      res.setHeader("content-type", "application/json");
      const ready = isReady();
      res.statusCode = ready ? 200 : 503;
      res.end(JSON.stringify({ status: ready ? "ready" : "unavailable", service: "worker", checks: store.health() }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  let working = false;
  const tick = () => {
    settleAssessments(store);
    store.expireStaleCommands();
    for (const [id, p] of store.presence) {
      if (p.online && Date.now() - p.ts > 30_000) {
        p.online = false;
        const session = store.sessions.get(id);
        if (session) {
          session.connectivity = "offline";
          store.appendStream(session.examId, { op: "upsert", session_id: id, patch: { connectivity: "offline" } });
        }
      }
    }
    for (const m of store.media.values()) {
      if (m.status === "pending_verification") {
        m.attempts += 1;
        if (m.attempts >= 10) {
          m.status = "dead_letter";
          store.deadLetter.push({ assetId: m.id, reason: "timeout" });
        }
      }
    }
    if (store.redisDown) {
      log.warn({ degraded: "fanout" }, "redis down; durable writes continue");
    }
  };
  const timer = setInterval(() => {
    if (working) return;
    working = true;
    Promise.resolve().then(() => opts?.mutate ? opts.mutate(tick) : tick())
      .then(() => { lastSuccessfulTick = Date.now(); })
      .catch((error) => { lastSuccessfulTick = 0; log.error({ error }, "worker mutation failed"); })
      .finally(() => { working = false; });
  }, 1000);
  timer.unref?.();

  if (opts?.listen !== false) {
    server.listen(cfg.WORKER_PORT, cfg.WORKER_HOST, () => {
      log.info({ host: cfg.WORKER_HOST, port: cfg.WORKER_PORT }, "worker listening");
    });
  }
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    clearInterval(timer);
    return close(callback);
  }) as typeof server.close;
  return Object.assign(server, { isReady });
}

if (isMain(import.meta.url)) {
  startWorker();
}
