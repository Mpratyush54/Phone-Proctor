/**
 * Console push load test (#92, #93).
 *   npx tsx tools/console-push-load.ts [sessions=500] [consoles=10] [seconds=20] [eventsPerSessionPerSecond=2]
 *
 * One in-memory control plane (no DATABASE_URL): `sessions` candidates ingest events at the given
 * rate (agent METRICS events through Store.ingestEvent, plus a state change — attention — on 10% of
 * ticks, as the real ingest path appends both kinds of stream rows). Three phases of `seconds` each:
 *   baseline  events only, no consoles;
 *   push      `consoles` staff consoles (a child process) subscribe to exam.deltas over /console;
 *   poll      the same consoles poll GET /api/v1/console/deltas every 2 s instead (the old console).
 * Reported per phase: stream rows/s produced, rows/s and messages/s delivered to consoles, latency
 * from stream append to console receipt (p50/p95/p99), server process CPU and memory, requests/s.
 * The child process holds the consoles, so the server's CPU is measured without client work.
 */
import { fork } from "node:child_process";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const wallNow = () => performance.timeOrigin + performance.now();

type ChildConfig = { mode: "push" | "poll"; gateway: string; api: string; examId: string; cookies: string[]; seconds: number };
type Receipt = [from: number, to: number, at: number, items: number];

async function child(config: ChildConfig) {
  const sockets: WebSocket[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  let messages = 0, requests = 0, bytes = 0;
  const flush: Receipt[] = [];
  const report = setInterval(() => { if (flush.length) process.send!({ kind: "receipts", receipts: flush.splice(0) }); }, 250);
  if (config.mode === "push") {
    await Promise.all(config.cookies.map((raw) => new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${config.gateway}/console`, { headers: { cookie: `pp_session=${raw}` } });
      sockets.push(ws);
      ws.on("message", (data) => {
        const text = String(data);
        bytes += text.length;
        const message = JSON.parse(text);
        if (message.type === "subscribed") resolve();
        if (message.type !== "deltas") return;
        messages += 1;
        flush.push([message.from_seq, message.to_seq, wallNow(), message.items.length]);
      });
      ws.once("open", () => ws.send(JSON.stringify({ type: "subscribe", topic: "exam.deltas", exam_id: config.examId })));
      ws.once("error", reject);
    })));
  } else {
    // The old console: snapshot once, then deltas after the last seen seq every 2 s.
    for (const raw of config.cookies) {
      let seq = -1;
      const poll = async () => {
        try {
          if (seq < 0) {
            const snap = await fetch(`${config.api}/api/v1/console/snapshot?exam_id=${config.examId}&limit=500`, { headers: { cookie: `pp_session=${raw}` } });
            const text = await snap.text(); bytes += text.length; requests += 1;
            seq = JSON.parse(text).stream_seq;
          } else {
            const res = await fetch(`${config.api}/api/v1/console/deltas?exam_id=${config.examId}&after_seq=${seq}`, { headers: { cookie: `pp_session=${raw}` } });
            const text = await res.text(); bytes += text.length; requests += 1;
            const body = JSON.parse(text);
            if (res.status === 409) seq = -1;
            else if (body.items?.length) {
              const from = seq + 1;
              seq = body.items[body.items.length - 1].stream_seq;
              messages += 1;
              flush.push([from, seq, wallNow(), body.items.length]);
            }
          }
        } catch { /* keep polling */ }
        timers.push(setTimeout(poll, 2000));
      };
      timers.push(setTimeout(poll, Math.random() * 2000)); // consoles do not poll in lockstep
    }
  }
  process.send!({ kind: "ready" });
  process.on("message", (msg: { kind: string }) => {
    if (msg.kind === "measure") { messages = 0; requests = 0; bytes = 0; return; }
    if (msg.kind !== "stop") return;
    clearInterval(report);
    for (const timer of timers) clearTimeout(timer);
    for (const ws of sockets) ws.close();
    if (flush.length) process.send!({ kind: "receipts", receipts: flush.splice(0) });
    process.send!({ kind: "done", messages, requests, bytes }, () => process.exit(0));
  });
}

function percentile(values: number[], p: number) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p / 100 * sorted.length))];
}

async function main() {
  delete process.env.DATABASE_URL;
  process.env.LOG_LEVEL ??= "warn";
  const sessionCount = Number(process.argv[2] || 500);
  const consoleCount = Number(process.argv[3] || 10);
  const seconds = Number(process.argv[4] || 20);
  const perSessionRate = Number(process.argv[5] || 2);
  const { Store } = await import("../src/store.js");
  const { startGateway } = await import("../src/gateway.js");
  const { createApp } = await import("../src/app.js");
  const { loadConfig } = await import("../src/config.js");
  const { LiveDesk } = await import("../src/live-desk.js");

  const store = new Store("load-pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const exam = store.createExam(ctx, "LOAD", "Console push load", { camera: true });
  store.importRoster(ctx, exam.id, Array.from({ length: sessionCount }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
  store.openExam(ctx, exam.id);
  const sessionIds: string[] = [];
  for (const enrollment of store.enrollments.values()) sessionIds.push(store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp").session_id);
  const cookies = Array.from({ length: consoleCount }, () => store.createStaffSession(seeded.orgId, seeded.userId).raw);

  const live = new LiveDesk(store);
  const gateway = startGateway(store, { listen: false, live });
  const api = http.createServer(createApp(loadConfig({ NODE_ENV: "test", LOG_LEVEL: "warn" } as NodeJS.ProcessEnv), store, live));
  const listen = (server: http.Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  const gatewayPort = await listen(gateway), apiPort = await listen(api);

  // Event generator: every 10 ms, a slice of sessions sends its next METRICS event.
  const appendedAt = new Map<number, number>();
  const seqs = new Map<string, number>(sessionIds.map((id) => [id, 0]));
  const hash = "a".repeat(64);
  let produced = 0, cursor = 0, carry = 0;
  const unhook = (await import("../src/store.js")).onStreamAppend(store, (examId, seq) => { if (examId === exam.id) appendedAt.set(seq, wallNow()); });
  let lastTick = performance.now();
  const generator = setInterval(() => {
    // Timer resolution varies (about 15 ms on Windows): produce by elapsed time, not by tick count.
    const now = performance.now();
    carry += sessionCount * perSessionRate * (now - lastTick) / 1000;
    lastTick = now;
    const count = Math.floor(carry);
    carry -= count;
    for (let i = 0; i < count; i++) {
      const sessionId = sessionIds[cursor++ % sessionIds.length];
      const seq = seqs.get(sessionId)! + 1;
      seqs.set(sessionId, seq);
      store.ingestEvent(sessionId, seq, `${sessionId}:${seq}`, hash, { event_type: "METRICS", gaze_h: 0.1, face_count: 1 });
      if (seq % 10 === 0) store.appendStream(exam.id, { op: "upsert", session_id: sessionId, patch: { attention: seq % 20 ? "ok" : "look_away" } });
      produced += 1;
    }
    // Keep latency bookkeeping bounded to the ring.
    if (appendedAt.size > 40_000) for (const key of [...appendedAt.keys()].slice(0, 20_000)) appendedAt.delete(key);
  }, 10);

  async function phase(mode: "baseline" | "push" | "poll") {
    const latencies: number[] = [];
    let rowsDelivered = 0, childStats = { messages: 0, requests: 0, bytes: 0 };
    let proc: ReturnType<typeof fork> | undefined;
    if (mode !== "baseline") {
      proc = fork(fileURLToPath(import.meta.url), ["--child"], { execArgv: process.execArgv });
      proc.on("message", (msg: { kind: string; receipts?: Receipt[]; messages?: number; requests?: number; bytes?: number }) => {
        if (msg.kind === "receipts") for (const [from, to, at] of msg.receipts!) {
          for (let seq = from; seq <= to; seq++) {
            const t = appendedAt.get(seq);
            if (t !== undefined) latencies.push(at - t);
          }
          rowsDelivered += to - from + 1;
        }
        if (msg.kind === "done") childStats = { messages: msg.messages!, requests: msg.requests!, bytes: msg.bytes! };
      });
      const ready = new Promise<void>((resolve) => proc!.on("message", (msg: { kind: string }) => { if (msg.kind === "ready") resolve(); }));
      proc.send({ mode, gateway: `ws://127.0.0.1:${gatewayPort}`, api: `http://127.0.0.1:${apiPort}`, examId: exam.id, cookies, seconds } satisfies ChildConfig);
      await ready;
      await new Promise((resolve) => setTimeout(resolve, 1000)); // settle (first snapshot, subscriptions)
      proc.send({ kind: "measure" });
      latencies.length = 0; rowsDelivered = 0;
    }
    const startProduced = produced;
    const startPush = { ...gateway.push.counters };
    const cpu = process.cpuUsage();
    const started = performance.now();
    let peakRss = 0, peakHeap = 0;
    const sampler = setInterval(() => { const m = process.memoryUsage(); peakRss = Math.max(peakRss, m.rss); peakHeap = Math.max(peakHeap, m.heapUsed); }, 250);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    const elapsed = (performance.now() - started) / 1000;
    const used = process.cpuUsage(cpu);
    clearInterval(sampler);
    if (proc) {
      const done = new Promise<void>((resolve) => proc!.on("exit", () => resolve()));
      proc.send({ kind: "stop" });
      await done;
    }
    const rows = produced - startProduced;
    return {
      phase: mode,
      events_per_s: Math.round(rows / elapsed),
      stream_rows_per_s: undefined as number | undefined,
      rows_delivered_per_s: Math.round(rowsDelivered / elapsed),
      console_messages_per_s: Number((childStats.messages / elapsed).toFixed(1)),
      http_requests_per_s: Number((childStats.requests / elapsed).toFixed(1)),
      kb_per_s_to_consoles: Number((childStats.bytes / 1024 / elapsed).toFixed(1)),
      push_published_per_s: Number(((gateway.push.counters.published - startPush.published) / elapsed).toFixed(1)),
      latency_ms: { p50: Math.round(percentile(latencies, 50)), p95: Math.round(percentile(latencies, 95)), p99: Math.round(percentile(latencies, 99)) },
      server_cpu_pct: Number(((used.user + used.system) / 1000 / (elapsed * 1000) * 100).toFixed(1)),
      peak_rss_mb: Math.round(peakRss / 1048576), peak_heap_mb: Math.round(peakHeap / 1048576),
    };
  }

  await new Promise((resolve) => setTimeout(resolve, 1000));
  const streamBefore = store.streamCursors.get(exam.id) || 0;
  const t0 = performance.now();
  const results = [];
  for (const mode of ["baseline", "push", "poll"] as const) results.push(await phase(mode));
  const streamRate = ((store.streamCursors.get(exam.id) || 0) - streamBefore) / ((performance.now() - t0) / 1000);
  for (const r of results) r.stream_rows_per_s = Math.round(streamRate);
  clearInterval(generator);
  unhook();
  console.log(JSON.stringify({ sessions: sessionCount, consoles: consoleCount, seconds_per_phase: seconds, events_per_session_per_s: perSessionRate,
    // The old console, per open console: deltas every 2 s, live desk 1.25 s, drawer 5 s, queue 4 s, checks 5 s.
    old_polling_model_req_per_s_per_console: Number((1 / 2 + 1 / 1.25 + 1 / 5 + 1 / 4 + 1 / 5).toFixed(2)),
    results }, null, 2));
  live.close();
  await Promise.all([gateway, api].map((server) => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); })));
  process.exit(0);
}

if (process.argv.includes("--child")) {
  process.once("message", (config: ChildConfig) => void child(config));
} else {
  void main();
}
