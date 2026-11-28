import assert from "node:assert/strict";
import test from "node:test";
import { RETENTION, Store } from "../src/store.js";

/**
 * #127 item 5: state growth over an exam. Measured on the current branch (#91 incremental
 * checkpoint, docs/capacity-and-cost.md section 12): at 50 seats the retained agent events grew by
 * ~100 kB a minute for the whole exam, because compaction started only at a fixed 24 000 events
 * whatever the seat count (about 80 minutes at 50 seats, ~8.5 MB of events kept in memory and in
 * control_state). Only the last `eventsPerSession` per session are ever read (dedup window,
 * session drawer), so retention now scales with the sessions that send events.
 */

function exam(seats: number) {
  const store = new Store("growth-127");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const created = store.createExam(ctx, "G127", "Growth", { camera: true });
  store.importRoster(ctx, created.id, Array.from({ length: seats }, (_, i) => ({ student_external_id: `g${i}`, display_name: `G ${i}` })));
  store.openExam(ctx, created.id);
  const ids = [...store.enrollments.values()].map((e) => store.redeemEnrollment(store.issueToken(ctx, e.id).token, "fp-" + e.id).session_id);
  return { store, ids };
}

const hash = (n: number) => n.toString(16).padStart(64, "0");

test("#127 retained agent events scale with the sessions, not a fixed 24 000", () => {
  const { store, ids } = exam(50);
  // 50 seats x 300 events: a 50-minute exam at one event every 10 s.
  for (let seq = 1; seq <= 300; seq++) for (const sid of ids) store.ingestEvent(sid, seq, `${sid}:${seq}`, hash(seq), { event_type: "METRICS", gaze_h: 0.1 });
  const limit = Math.max(RETENTION.eventsMin, 2 * RETENTION.eventsPerSession * ids.length);
  assert.ok(store.events.length <= limit + RETENTION.compactEvery, `events ${store.events.length} (limit ${limit})`);
  assert.ok(store.events.length < 15_000 / 2, "far below everything ingested");
  for (const sid of ids) {
    const recent = store.recentEvents(sid);
    assert.equal(recent.length, RETENTION.eventsPerSession, "each session keeps its full recent window");
    assert.equal(recent.at(-1)!.seq, 300);
    // Dedup still answers for the newest events.
    assert.equal(store.ingestEvent(sid, 300, `${sid}:300`, hash(300), { event_type: "METRICS", gaze_h: 0.1 }).duplicate, true);
  }
});

test("#127 a large exam still compacts at the global ceiling", () => {
  const { store, ids } = exam(400);
  for (let seq = 1; seq <= 80; seq++) for (const sid of ids) store.ingestEvent(sid, seq, `${sid}:${seq}`, hash(seq), { event_type: "METRICS" });
  assert.ok(store.events.length <= RETENTION.eventsHigh + RETENTION.compactEvery, `events ${store.events.length}`);
});

test("#127 the exam delta stream keeps history in proportion to the seats", () => {
  const { store, ids } = exam(50);
  for (let seq = 1; seq <= 300; seq++) for (const sid of ids) store.ingestEvent(sid, seq, `${sid}:${seq}`, hash(seq), { event_type: "METRICS" });
  const limit = Math.max(RETENTION.streamMin, RETENTION.streamPerSession * store.sessions.size);
  assert.ok(store.examStream.length <= limit, `stream ${store.examStream.length} (limit ${limit})`);
  assert.ok(store.examStream.length >= limit * 0.8 - 1, "recent history is kept");
});
