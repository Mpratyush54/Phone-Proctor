import assert from "node:assert/strict";
import test from "node:test";
import { applyDelta, type Snapshot } from "./stream.ts";

test("duplicate ignored; gap forces snapshot", () => {
  const snap: Snapshot = { exam_id: "e", stream_seq: 2, readiness: "Ready", sessions: [{ session_id: "s1", lifecycle: "READY" }] };
  const dup = applyDelta(snap, { exam_id: "e", stream_seq: 2, op: "heartbeat" });
  assert.equal((dup as Snapshot).stream_seq, 2);
  assert.equal(applyDelta(snap, { exam_id: "e", stream_seq: 4, op: "heartbeat" }), "resnapshot");
  const next = applyDelta(snap, { exam_id: "e", stream_seq: 3, op: "upsert", session_id: "s1", patch: { lifecycle: "IN_EXAM" } }) as Snapshot;
  assert.equal(next.sessions[0].lifecycle, "IN_EXAM");
  assert.equal(next.stream_seq, 3);
});

test("a foreign exam delta never mutates this exam", () => {
  const snap: Snapshot = { exam_id: "exam-a", stream_seq: 2, readiness: "Ready", sessions: [{ session_id: "s1", lifecycle: "READY" }] };
  assert.equal(applyDelta(snap, { exam_id: "exam-b", stream_seq: 3, op: "upsert", session_id: "s1", patch: { lifecycle: "ENDED" } }), "resnapshot");
  assert.equal(snap.sessions[0].lifecycle, "READY");
});
test("a newly inserted session requires a complete snapshot; removals do not mutate the original", () => {
  const snap: Snapshot = { exam_id: "e", stream_seq: 2, readiness: "Ready", sessions: [{ session_id: "s1", lifecycle: "READY" }] };
  assert.equal(applyDelta(snap, { exam_id: "e", stream_seq: 3, op: "upsert", session_id: "s2", patch: { lifecycle: "READY" } }), "resnapshot");
  const removed = applyDelta(snap, { exam_id: "e", stream_seq: 3, op: "remove", session_id: "s1" }) as Snapshot;
  assert.equal(removed.sessions.length, 0);
  assert.equal(snap.sessions.length, 1);
});
