/**
 * Control-plane instrumentation preload (load tests only; no product code changes):
 *
 *   PROBE_OUT=out/probe.jsonl node --import ../loadtest/probe.mjs --import tsx src/runtime.ts
 *
 * Every PROBE_EVERY_MS (default 5000) it appends one JSON line with: process CPU % (user+system,
 * of one core), RSS and heap, event-loop delay (p50/p99/max), and, from a wrapper around
 * pg.Client#query: write transactions per second and their latency (BEGIN..COMMIT), checkpoint
 * statement latency and the sealed checkpoint size, and per-row persist statements by table.
 */
import { createRequire } from "node:module";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const out = process.env.PROBE_OUT || "probe.jsonl";
mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
const every = Number(process.env.PROBE_EVERY_MS || 5000);
// Resolve pg exactly as the server does (from the server package), so the patched prototype is the one in use.
const require = createRequire(path.resolve(process.cwd(), "package.json"));
const pg = require("pg");

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();

function hist() { return { n: 0, sum: 0, max: 0, values: [] }; }
function add(h, v) { h.n++; h.sum += v; if (v > h.max) h.max = v; if (h.values.length < 20000) h.values.push(v); }
function summary(h) {
  if (!h.n) return null;
  const s = [...h.values].sort((a, b) => a - b);
  const p = (q) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] * 10) / 10;
  return { n: h.n, mean: Math.round(h.sum / h.n * 10) / 10, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: Math.round(h.max * 10) / 10 };
}
let tx = hist(), checkpoint = hist(), statements = {}, checkpointBytes = 0, rollbacks = 0, queryErrors = 0;
const BEGIN = Symbol("begin");

const original = pg.Client.prototype.query;
pg.Client.prototype.query = function patched(config, values, callback) {
  const text = typeof config === "string" ? config : config?.text || "";
  const params = Array.isArray(values) ? values : config?.values;
  const head = text.trimStart().slice(0, 60);
  const started = performance.now();
  if (head === "BEGIN") this[BEGIN] = started;
  let kind;
  if (head.startsWith("INSERT INTO control_checkpoint")) { kind = "checkpoint"; checkpointBytes = typeof params?.[0] === "string" ? params[0].length : checkpointBytes; }
  else { const m = /^(INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/i.exec(head); if (m) { kind = `${m[1].split(" ")[0].toLowerCase()}:${m[2]}`; } }
  const done = (error) => {
    const ms = performance.now() - started;
    if (error) queryErrors++;
    if (kind === "checkpoint") add(checkpoint, ms);
    else if (kind) statements[kind] = (statements[kind] || 0) + 1;
    if (head === "COMMIT" && this[BEGIN] !== undefined) { add(tx, performance.now() - this[BEGIN]); this[BEGIN] = undefined; }
    if (head === "ROLLBACK") { rollbacks++; this[BEGIN] = undefined; }
  };
  const result = original.call(this, config, values, callback);
  if (result && typeof result.then === "function") result.then(() => done(), (e) => done(e));
  return result;
};

let cpu = process.cpuUsage();
let at = performance.now();
const timer = setInterval(() => {
  const now = performance.now();
  const used = process.cpuUsage(cpu);
  const elapsed = (now - at) / 1000;
  const mem = process.memoryUsage();
  const row = {
    t: Date.now(), cpu_pct: Math.round((used.user + used.system) / 1e4 / elapsed * 10) / 10,
    rss_mb: Math.round(mem.rss / 1048576), heap_mb: Math.round(mem.heapUsed / 1048576), external_mb: Math.round(mem.external / 1048576),
    loop_ms: { p50: Math.round(lag.percentile(50) / 1e5) / 10, p99: Math.round(lag.percentile(99) / 1e5) / 10, max: Math.round(lag.max / 1e5) / 10 },
    tx_per_s: Math.round(tx.n / elapsed * 10) / 10, tx_ms: summary(tx), checkpoint_ms: summary(checkpoint), checkpoint_bytes: checkpointBytes,
    statements_per_s: Object.fromEntries(Object.entries(statements).map(([k, v]) => [k, Math.round(v / elapsed * 10) / 10])),
    rollbacks, query_errors: queryErrors,
  };
  appendFileSync(out, JSON.stringify(row) + "\n");
  tx = hist(); checkpoint = hist(); statements = {}; lag.reset(); cpu = process.cpuUsage(); at = now;
}, every);
timer.unref();
