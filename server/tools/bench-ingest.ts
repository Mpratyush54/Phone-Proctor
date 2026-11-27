/**
 * Micro-benchmark for the in-memory ingest path and checkpoint size.
 *   npx tsx tools/bench-ingest.ts [events=50000] [sessions=500]
 * Runs without DATABASE_URL so only in-memory work is measured.
 */
import { performance } from "node:perf_hooks";
import { Store } from "../src/store.js";
import { captureStore, sealState } from "../src/db/checkpoint.js";

delete process.env.DATABASE_URL;
const total = Number(process.argv[2] || 50_000);
const sessionCount = Number(process.argv[3] || 500);

const store = new Store("bench-pepper");
const seeded = store.seedDev();
const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
const exam = store.createExam(ctx, "BENCH", "Bench", { camera: true });
store.importRoster(ctx, exam.id, Array.from({ length: sessionCount }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
const sessionIds: string[] = [];
for (const enrollment of store.enrollments.values()) {
  const token = store.issueToken(ctx, enrollment.id);
  sessionIds.push(store.redeemEnrollment(token.token, "fp").session_id);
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
const captureStart = performance.now();
const sealed = sealState(captureStore(store), "bench-secret");
const captureMs = performance.now() - captureStart;
console.log(JSON.stringify({
  events: n, sessions: sessionCount,
  total_ms: Math.round(elapsed), ms_per_event: Number((elapsed / n).toFixed(4)),
  retained: { events: store.events.length, examStream: store.examStream.length, shadows: store.shadows.length, rawOutbox: store.rawOutbox.length },
  checkpoint_ms: Math.round(captureMs), checkpoint_bytes: sealed.length,
}));
