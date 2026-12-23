// #131: after a failed job (or a restore) the store's derived indexes are rebuilt from the plain
// collections, not through write tracking's recording proxy, and a rolled-back job drops only the
// indexes over the fields it touched. Before, the first write after any failed job snapshotted every
// retained event and stream row (about 200 ms and 10 MB at exam scale).
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { Store } from "../src/store.js";
import { CHECKPOINT_EXCLUDED } from "../src/db/checkpoint.js";
import { Dirty, StoreTracker } from "../src/db/tracking.js";
import { IncrementalModel } from "../src/db/incremental.js";
import { Keyring } from "../src/keyring.js";

function examStore(candidates = 50, events = 3000, staffSessions = 5) {
  const store = new Store("p");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const raws: string[] = [];
  for (let i = 0; i < staffSessions; i++) raws.push(store.createStaffSession(orgId, userId).raw);
  const exam = store.createExam(ctx, "C" + randomUUID().slice(0, 6), "C", { camera: true });
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: "s" + i, display_name: "c" + i })));
  store.openExam(ctx, exam.id);
  const sessions: string[] = [];
  for (const e of store.enrollments.values()) sessions.push(store.redeemEnrollment(store.issueToken(ctx, e.id).token, "f" + e.id).session_id);
  const seq = new Map<string, number>();
  const ev = (sid: string) => {
    const n = (seq.get(sid) ?? 0) + 1; seq.set(sid, n);
    const p = { event_type: "X", n, pad: "y".repeat(100) };
    store.ingestEvent(sid, n, randomUUID(), createHash("sha256").update(JSON.stringify(p)).digest("hex"), p);
  };
  for (let i = 0; i < events; i++) ev(sessions[i % sessions.length]);
  for (const sid of sessions) store.acceptCommand(ctx, sid, "WARN", randomUUID(), { message: "m" });
  const tracker = new StoreTracker(store, CHECKPOINT_EXCLUDED).install();
  return { store, tracker, sessions, ev, ctx, raws, exam };
}

const job = (tracker: StoreTracker, work: () => void) => {
  const recorder = tracker.begin();
  try { work(); } finally { tracker.end(); }
  return recorder;
};
const ix = (store: Store) => (store as unknown as { ix: Record<string, unknown> }).ix;

test("#131 an index rebuilt inside a job records nothing but what the job itself touched", () => {
  const { store, tracker, sessions, ev, raws, exam } = examStore();
  store.afterRestore(); // as after a restore or any failed job: every index is gone
  const recorder = job(tracker, () => ev(sessions[3]));
  // The new event, the touched session rows: a handful, never every retained event or stream row.
  assert.ok(recorder.objects.size < 10, `snapshots: ${recorder.objects.size}`);
  const dirty = new Dirty();
  tracker.absorb(recorder, dirty);
  assert.ok(dirty.elements.size < 10, `elements to compare: ${dirty.elements.size}`);
  const mapKeys = [...recorder.maps.values()].reduce((n, entry) => n + entry.priors.size, 0);
  assert.ok(mapKeys < 10, `map keys recorded: ${mapKeys}`);
  store.afterRestore();
  const commands = job(tracker, () => store.pendingCommands(sessions[5]));
  assert.ok(commands.objects.size <= 2, `command snapshots: ${commands.objects.size}`);
  store.afterRestore();
  const staff = job(tracker, () => assert.ok(store.lookupStaff(raws[2])));
  assert.ok(staff.objects.size < 10, `staff snapshots: ${staff.objects.size}`);
  store.afterRestore();
  const stream = job(tracker, () => store.deltas(exam.id, 0));
  assert.ok(stream.objects.size < 10, `stream snapshots: ${stream.objects.size}`);
});

test("#131 the first write after a failed job costs about as much as a warm one", async () => {
  const { store, tracker, sessions, ev } = examStore(100, 8000);
  const model = new IncrementalModel(tracker, Keyring.fromSecret("k"));
  await model.planFull(async () => undefined).then((p) => p.apply());
  const measure = (sid: string) => {
    const recorder = job(tracker, () => ev(sid));
    const dirty = new Dirty();
    tracker.absorb(recorder, dirty);
    const plan = model.plan(dirty);
    plan.apply();
    return { snapshots: recorder.objects.size, rows: plan.upserts.length };
  };
  measure(sessions[1]);
  const warm = measure(sessions[2]);
  store.afterRestore();
  const cold = measure(sessions[3]);
  assert.equal(cold.rows, warm.rows);
  assert.ok(cold.snapshots <= warm.snapshots + 2, `cold ${cold.snapshots} vs warm ${warm.snapshots}`);
});

test("#131 undoing a job drops only the indexes over the fields it touched", () => {
  const { store, tracker, sessions, ev } = examStore(20, 400);
  ev(sessions[0]);
  store.pendingCommands(sessions[0]);
  const events = ix(store).events, commands = ix(store).commands;
  assert.ok(events && commands, "indexes built");
  const legal = job(tracker, () => store.legalHold.add(sessions[1]));
  tracker.undo(legal);
  assert.deepEqual([...tracker.touched(legal)], ["legalHold"]);
  store.afterRestore(tracker.touched(legal));
  assert.equal(ix(store).events, events, "the event index survives a job that never touched events");
  assert.equal(ix(store).commands, commands);
  // A job that ingests an event (the index learns it) and trims the log by one: the length is unchanged,
  // so only the invalidation keeps the undone event out of the index.
  const payload = { event_type: "X", n: "undone" };
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const nextSeq = (store.cursors.get(sessions[1]) ?? 0) + 1;
  const eventJob = job(tracker, () => { store.ingestEvent(sessions[1], nextSeq, randomUUID(), hash, payload); store.events.shift(); });
  tracker.undo(eventJob);
  assert.ok(tracker.touched(eventJob).has("events"));
  store.afterRestore(tracker.touched(eventJob));
  assert.equal(ix(store).events, undefined, "a job that touched events drops the event index");
  assert.equal(ix(store).commands, commands, "but not the command index");
  // The rebuilt index is exact: the undone seq takes a different payload (no stale HASH_MISMATCH).
  const other = { event_type: "X", n: "kept" };
  assert.doesNotThrow(() => store.ingestEvent(sessions[1], nextSeq, randomUUID(), createHash("sha256").update(JSON.stringify(other)).digest("hex"), other));
  // A job that only changed the log (here a trim) drops it too.
  store.pendingEventCount();
  const trimJob = job(tracker, () => { store.events.shift(); });
  tracker.undo(trimJob);
  store.afterRestore(tracker.touched(trimJob));
  assert.equal(ix(store).events, undefined, "a job that touched only the event log drops the event index");
  // A job that only moved a cursor also drops it (the index counts rows above each cursor).
  store.pendingEventCount();
  const cursorJob = job(tracker, () => store.cursors.set(sessions[2], 999));
  tracker.undo(cursorJob);
  store.afterRestore(tracker.touched(cursorJob));
  assert.equal(ix(store).events, undefined, "a job that touched cursors drops the event index");
});
