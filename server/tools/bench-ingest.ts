/**
 * Benchmark for the in-memory ingest path, the whole-store checkpoint and durable write latency.
 *
 *   npx tsx tools/bench-ingest.ts [events=50000] [sessions=500] [writes=40]
 *
 * Always measures event ingest and the checkpoint (capture, serialise, seal, size). With
 * BENCH_DATABASE_URL pointing at a disposable database it also measures durable writes through
 * DurableStore: `writes` autosave-like answer edits run one after another (latency of a lone
 * write) and then all at once (throughput when many candidates save together).
 *
 * Each durable phase also reports the longest event-loop stall it saw (`loop_max_ms`).
 *
 * The state approximates an exam at `sessions` seats: every candidate has a started attempt on a
 * 40-question paper with half of it answered, plus the ingested agent events and a full audit window.
 */
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { Store } from "../src/store.js";
import { captureStore, sealState, DurableStore } from "../src/db/checkpoint.js";
import { randomUUID } from "node:crypto";

const databaseUrl = process.env.BENCH_DATABASE_URL;
delete process.env.DATABASE_URL;
const total = Number(process.argv[2] || 50_000);
const sessionCount = Number(process.argv[3] || 500);
const writes = Number(process.argv[4] || 40);
const QUESTIONS = 40;

const store = new Store("bench-pepper");
const seeded = store.seedDev();
const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
const exam = store.createExam(ctx, "BENCH", "Bench", { camera: true });
store.assessments.set(exam.id, { version: 1, durationMinutes: 120, instructions: "Answer every question.", restrictClipboard: false,
  questions: Array.from({ length: QUESTIONS }, (_, i) => ({ type: "written" as const, prompt: `Question ${i}: explain the topic in detail.` })) });
store.importRoster(ctx, exam.id, Array.from({ length: sessionCount }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
store.openExam(ctx, exam.id);
const sessionIds: string[] = [];
for (const enrollment of store.enrollments.values()) {
  if (enrollment.examId !== exam.id) continue;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  session.desired = "IN_EXAM";
  session.observed = "IN_EXAM";
  store.agentCapabilities.set(session.id, { allowed: ["camera", "screen"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  const now = Date.now();
  const answers: Record<string, string> = {};
  for (let q = 0; q < QUESTIONS / 2; q++) answers[q] = "An answer of a realistic length. ".repeat(12);
  store.examAttempts.set(enrollment.id, { id: randomUUID(), enrollmentId: enrollment.id, sessionId: session.id, startedAt: now,
    deadline: now + 120 * 60_000, version: QUESTIONS / 2, answers, order: Array.from({ length: QUESTIONS }, (_, i) => i),
    chain: { head: "0".repeat(64), length: QUESTIONS / 2 }, signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {} });
  sessionIds.push(session.id);
}

const hash = "a".repeat(64);
const perSession = Math.ceil(total / sessionCount);
const started = performance.now();
let n = 0;
for (let seq = 1; seq <= perSession && n < total; seq++) {
  for (const sessionId of sessionIds) {
    if (n >= total) break;
    store.ingestEvent(sessionId, seq, `${sessionId}:${seq}`, hash, { event_type: "METRICS", gaze_h: 0.1, face_count: 1 });
    n++;
  }
}
const elapsed = performance.now() - started;
for (let i = 0; i < 2000; i++) store.audit.push({ orgId: seeded.orgId, actorId: seeded.userId, action: "bench.audit", payload: { i } });

const time = <T>(work: () => T): [T, number] => { const at = performance.now(); const value = work(); return [value, performance.now() - at]; };
const [captured, cloneMs] = time(() => captureStore(store));
const [json, stringifyMs] = time(() => JSON.stringify(captured));
const [sealed, sealMs] = time(() => sealState(captured, "bench-secret"));
const memory = {
  events: n, sessions: sessionCount, attempts: store.examAttempts.size,
  ingest_ms: Math.round(elapsed), ms_per_event: Number((elapsed / Math.max(1, n)).toFixed(4)),
  retained: { events: store.events.length, examStream: store.examStream.length, shadows: store.shadows.length, rawOutbox: store.rawOutbox.length, audit: store.audit.length },
  checkpoint_json_bytes: json.length, checkpoint_sealed_bytes: sealed.length,
  capture_clone_ms: Math.round(cloneMs), stringify_ms: Math.round(stringifyMs), seal_ms: Math.round(sealMs),
};

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0);
};

async function durableWrites() {
  if (!databaseUrl) return undefined;
  const durable = new DurableStore(store, databaseUrl, "bench-secret");
  // Longest event-loop stall during a phase (10 ms resolution histogram).
  const loop = () => { const h = monitorEventLoopDelay({ resolution: 10 }); h.enable(); return () => { h.disable(); return Math.round(h.max / 1e6); }; };
  // Startup: load the checkpoint (an empty database: write the whole state once).
  const initLoop = loop();
  const initStart = performance.now();
  await durable.initialize();
  const initialize = { ms: Math.round(performance.now() - initStart), loop_max_ms: initLoop() };
  const enrollments = [...store.examAttempts.keys()];
  let edit = 0;
  const autosave = () => durable.run(() => {
    const attempt = store.examAttempts.get(enrollments[edit++ % enrollments.length])!;
    attempt.answers[QUESTIONS - 1] = "Edited " + edit;
    attempt.version += 1;
  });
  try {
    await autosave(); // warm up
    const sequentialLoop = loop();
    const sequential: number[] = [];
    const sequentialStart = performance.now();
    for (let i = 0; i < writes; i++) {
      const at = performance.now();
      await autosave();
      sequential.push(performance.now() - at);
    }
    const sequentialMs = performance.now() - sequentialStart;
    const sequentialStall = sequentialLoop();
    const burstLoop = loop();
    const concurrent: number[] = [];
    const burstStart = performance.now();
    const outcomes = await Promise.allSettled(Array.from({ length: writes }, () => {
      const at = performance.now();
      return autosave().then(() => { concurrent.push(performance.now() - at); });
    }));
    const burstMs = performance.now() - burstStart;
    const burstStall = burstLoop();
    return {
      initialize, writes,
      sequential: { p50_ms: percentile(sequential, 0.5), p95_ms: percentile(sequential, 0.95), writes_per_s: Number((writes / (sequentialMs / 1000)).toFixed(2)), loop_max_ms: sequentialStall },
      burst: { ok: concurrent.length, failed: outcomes.filter((o) => o.status === "rejected").length,
        p50_ms: percentile(concurrent, 0.5), p95_ms: percentile(concurrent, 0.95), writes_per_s: Number((concurrent.length / (burstMs / 1000)).toFixed(2)), loop_max_ms: burstStall },
    };
  } finally { await durable.close(); }
}

console.log(JSON.stringify({ ...memory, durable: await durableWrites() ?? "set BENCH_DATABASE_URL to measure durable writes" }, null, 2));
