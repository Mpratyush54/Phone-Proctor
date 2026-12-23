/** Shared helpers for the load harness: HTTP with a cookie, histograms, JSONL output, arguments. */
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const now = () => Date.now();

/** `--key value` and `--flag` arguments into a map (last wins). */
export function args(argv = process.argv.slice(2)) {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key.slice(2)] = "true";
    else { out[key.slice(2)] = next; i++; }
  }
  return out;
}

/** "camera=1,screen=1,mic=0.2" -> { camera: 1, screen: 1, mic: 0.2 } */
export function mix(spec: string | undefined, defaults: Record<string, number>) {
  const out = { ...defaults };
  for (const part of (spec || "").split(",").filter(Boolean)) {
    const [k, v] = part.split("=");
    out[k.trim()] = Number(v);
  }
  return out;
}

// Keep-alive agents: hundreds of simulated candidates share a few sockets per host, as a browser fleet behind NAT would not,
// but the server cost per request is what we measure, not TCP setup.
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 256 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 256 });

export type Reply = { status: number; headers: http.IncomingHttpHeaders; body: any; ms: number };

/** Minimal JSON request (fetch keeps one global pool and hides socket errors; this is explicit). */
export function request(base: string, method: string, route: string, opts: { headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {}): Promise<Reply> {
  const url = new URL(route, base);
  const payload = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body));
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method, agent: url.protocol === "https:" ? httpsAgent : httpAgent,
      headers: { ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}), ...(opts.headers || {}) },
      timeout: opts.timeoutMs ?? 30_000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: any = text;
        try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        resolve({ status: res.statusCode || 0, headers: res.headers, body, ms: performance.now() - started });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Fixed-bucket latency histogram (1 ms .. 120 s, log spaced) with exact count/sum/max. */
export class Histogram {
  private buckets = new Float64Array(240);
  count = 0; sum = 0; max = 0;
  private static index(ms: number) { return Math.max(0, Math.min(239, Math.floor(Math.log10(Math.max(ms, 0.1) * 10) * 40))); }
  private static value(i: number) { return Math.pow(10, (i + 0.5) / 40) / 10; }
  add(ms: number) { this.buckets[Histogram.index(ms)]++; this.count++; this.sum += ms; if (ms > this.max) this.max = ms; }
  merge(other: Histogram) { for (let i = 0; i < 240; i++) this.buckets[i] += other.buckets[i]; this.count += other.count; this.sum += other.sum; this.max = Math.max(this.max, other.max); }
  percentile(p: number) {
    if (!this.count) return NaN;
    const target = this.count * p / 100;
    let seen = 0;
    for (let i = 0; i < 240; i++) { seen += this.buckets[i]; if (seen >= target) return Histogram.value(i); }
    return this.max;
  }
  summary() {
    const r = (v: number) => Math.round(v * 10) / 10;
    return { n: this.count, mean: this.count ? r(this.sum / this.count) : NaN, p50: r(this.percentile(50)), p95: r(this.percentile(95)), p99: r(this.percentile(99)), max: r(this.max) };
  }
  reset() { this.buckets.fill(0); this.count = 0; this.sum = 0; this.max = 0; }
}

export function percentile(values: number[], p: number) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p / 100 * sorted.length))];
}

export class Jsonl {
  private stream: WriteStream;
  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.stream = createWriteStream(file, { flags: "a" });
  }
  write(row: Record<string, unknown>) { this.stream.write(JSON.stringify({ t: Date.now(), ...row }) + "\n"); }
  close() { return new Promise<void>((resolve) => this.stream.end(resolve)); }
}

export function cookieFrom(headers: http.IncomingHttpHeaders, name: string) {
  const raw = headers["set-cookie"] || [];
  for (const line of raw) if (line.startsWith(name + "=")) return line.split(";")[0];
  return "";
}
