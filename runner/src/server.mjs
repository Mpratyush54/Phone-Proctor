import http from "node:http";
import { existsSync } from "node:fs";
import { Verifier } from "./auth.mjs";
import { config, RequestError, runProgram } from "./execute.mjs";
import { runSql } from "./sql.mjs";
import { assertIsolation, nsjailArgs } from "./sandbox.mjs";

/**
 * The runner service: an internal HTTP API (POST /v1/run, POST /v1/sql, WebSocket /v1/terminal,
 * GET /healthz) that executes code and SQL in per-run sandboxes. Every request is signed by the
 * control plane (auth.mjs). Work is bounded: RUNNER_CONCURRENCY runs at once, RUNNER_QUEUE waiting,
 * the rest get 429 so the control plane can tell the candidate to retry.
 */
const MAX_BODY = 3_000_000;
export function createRunner({ secret = process.env.RUNNER_SECRET, concurrency = Number(process.env.RUNNER_CONCURRENCY ?? 4), queueLimit = Number(process.env.RUNNER_QUEUE ?? 32),
  handlers = { run: runProgram, sql: runSql }, terminal } = {}) {
  const verifier = new Verifier(secret);
  let active = 0;
  const waiting = [];
  const slot = () => new Promise((resolve, reject) => {
    if (active < concurrency) { active++; resolve(); return; }
    if (waiting.length >= queueLimit) { reject(new RequestError("busy", 429)); return; }
    waiting.push(resolve);
  });
  const free = () => { const next = waiting.shift(); if (next) next(); else active--; };

  const server = http.createServer((req, res) => {
    const reply = (status, body) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/healthz") return reply(200, { ok: true, active, waiting: waiting.length });
    const route = req.method === "POST" && (req.url === "/v1/run" ? "run" : req.url === "/v1/sql" ? "sql" : undefined);
    if (!route) return reply(404, { error: "not found" });
    const chunks = [];
    let size = 0;
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reply(413, { error: "too large" }); req.destroy(); } else chunks.push(c); });
    req.on("end", async () => {
      if (size > MAX_BODY) return;
      const body = Buffer.concat(chunks).toString("utf8");
      if (!verifier.verify("POST", req.url, body, req.headers)) return reply(401, { error: "unauthorized" });
      let parsed;
      try { parsed = JSON.parse(body); } catch { return reply(400, { error: "json" }); }
      try {
        await slot();
        try { reply(200, await handlers[route](parsed)); } finally { free(); }
      } catch (error) {
        if (error instanceof RequestError) reply(error.status, { error: error.message });
        else { console.error(error); reply(500, { error: "internal" }); }
      }
    });
  });

  if (terminal !== false) {
    // The WebSocket server comes from the `ws` package (installed in the image).
    import("ws").then(({ WebSocketServer }) => {
      const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
      server.on("upgrade", (req, socket, head) => {
        if (req.url !== "/v1/terminal") { socket.destroy(); return; }
        sockets.handleUpgrade(req, socket, head, (ws) => {
          // The signed start request is the first message; it must arrive at once.
          const timer = setTimeout(() => ws.close(), 5000);
          ws.once("message", async (data) => {
            clearTimeout(timer);
            // Messages that follow the start (input typed at once) arrive while the request is checked
            // and a slot is taken: keep them for the session instead of dropping them.
            const early = [];
            const keep = (m) => early.push(m);
            ws.on("message", keep);
            const text = String(data);
            if (!verifier.verify("GET", "/v1/terminal", text, req.headers)) { ws.close(4401, "unauthorized"); return; }
            try { await slot(); } catch { ws.send(JSON.stringify({ type: "error", message: "busy" })); ws.close(); return; }
            ws.once("close", free);
            const handle = terminal ?? (await import("./terminal.mjs")).handleTerminal;
            ws.off("message", keep);
            handle(ws, text, early);
          });
        });
      });
    }).catch(() => console.error("ws is not installed: the terminal is disabled"));
  }
  return server;
}

/** Refuse to start without a working sandbox (unless explicitly in local development). */
export function preflight() {
  if (config.unsafeLocal) { console.warn("RUNNER_UNSAFE_LOCAL=1: code runs WITHOUT a sandbox. Development only."); return; }
  if (!existsSync(config.nsjail)) throw new Error(`nsjail not found at ${config.nsjail}`);
  assertIsolation(nsjailArgs({ workDir: "/tmp", cmd: ["/bin/true"], timeMs: 1000, memoryMb: 64 }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  preflight();
  const port = Number(process.env.RUNNER_PORT ?? 8090);
  createRunner().listen(port, process.env.RUNNER_HOST ?? "0.0.0.0", () => console.log(`runner listening on ${port}`));
}
