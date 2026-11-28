import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { shardOf } from "../src/shard.js";
import { SIGNAL_TIMING, aiWorkerStatus, noteWorkerPoll } from "../src/signals.js";
import { mintWorkerCredential, triageTick } from "../src/triage.js";

/**
 * #127 item 3: N AI workers per exam, each taking the sessions whose id hashes to its shard
 * (rendezvous hashing, identical in ai_worker/shard.py). /worker/state?shard=i&shards=n lists only
 * that shard's sessions, and worker liveness is watched per shard: one silent shard is an alarm
 * even while the others poll.
 */

// Shared with tests/test_ai_worker_shard_127.py: both implementations must agree.
const VECTORS: Array<[string, number, number]> = [
  ["11111111-1111-1111-1111-111111111111", 2, 0],
  ["11111111-1111-1111-1111-111111111111", 3, 0],
  ["22222222-2222-2222-2222-222222222222", 4, 3],
  ["0f8fad5b-d9cb-469f-a165-70867728950e", 4, 1],
  ["7c9e6679-7425-40de-944b-e07fc1f90ae7", 8, 4],
];

test("#127 shardOf: rendezvous hashing, stable vectors, even spread, minimal movement when a shard is added", () => {
  for (const [id, count, shard] of VECTORS) assert.equal(shardOf(id, count), shard, `${id} / ${count}`);
  assert.equal(shardOf("anything", 1), 0);
  const ids = Array.from({ length: 4000 }, (_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`);
  const counts = [0, 0, 0, 0];
  for (const id of ids) counts[shardOf(id, 4)]++;
  for (const c of counts) assert.ok(c > 900 && c < 1100, `spread ${counts}`);
  // Consistent: going from 4 to 5 workers moves only the sessions the new shard takes (~1/5).
  const moved = ids.filter((id) => shardOf(id, 5) !== shardOf(id, 4));
  assert.ok(moved.every((id) => shardOf(id, 5) === 4), "a session moves only to the new shard");
  assert.ok(moved.length > 600 && moved.length < 1000, `moved ${moved.length}`);
});

const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret-secret-secret-secret-secret-1" };

function fixture(candidates: number) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "SHD", "Shards", { camera: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: `s${i}`, display_name: `C ${i}` })));
  store.openExam(ctx, exam.id);
  for (const enrollment of store.enrollments.values()) {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    session.desired = session.observed = "IN_EXAM";
  }
  return { store, exam };
}

test("#127 /worker/state?shard=i&shards=n lists only that shard's sessions and says which shard it is", async () => {
  const f = fixture(12);
  const server = http.createServer(createApp(loadConfig(ENV), f.store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1/exams/${f.exam.id}`;
    const auth = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}` };
    const all = await (await fetch(`${base}/worker/state`, { headers: auth })).json();
    assert.equal(all.sessions.length, 12);
    assert.deepEqual(all.shard, { index: 0, count: 1 });
    const seen = new Set<string>();
    for (const index of [0, 1, 2]) {
      const body = await (await fetch(`${base}/worker/state?shard=${index}&shards=3`, { headers: auth })).json();
      assert.deepEqual(body.shard, { index, count: 3 });
      for (const row of body.sessions) {
        assert.equal(shardOf(row.session_id, 3), index);
        assert.ok(!seen.has(row.session_id), "shards are disjoint");
        seen.add(row.session_id);
      }
    }
    assert.equal(seen.size, 12, "together the shards cover every session");
    for (const bad of ["shard=3&shards=3", "shard=-1&shards=2", "shard=0&shards=0", "shard=0&shards=65", "shard=x&shards=2", "shard=1"]) {
      assert.equal((await fetch(`${base}/worker/state?${bad}`, { headers: auth })).status, 400, bad);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("#127 worker liveness is per shard: one silent shard raises the alarm while the others poll", () => {
  const f = fixture(2);
  const t = Date.now() - 200_000;
  triageTick(f.store, t);
  noteWorkerPoll(f.store, f.exam.id, t + 1_000, { index: 0, count: 2 });
  noteWorkerPoll(f.store, f.exam.id, t + 1_000, { index: 1, count: 2 });
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t + 2_000).state, "ok");
  // Shard 0 keeps polling; shard 1 stops.
  for (let s = 10_000; s <= 30_000; s += 10_000) noteWorkerPoll(f.store, f.exam.id, t + s, { index: 0, count: 2 });
  const down = aiWorkerStatus(f.store, f.exam.id, t + 1_000 + SIGNAL_TIMING.workerSilentMs + 1);
  assert.equal(down.state, "down", "the silent shard's candidates are unwatched");
  assert.equal(down.last_seen_at, t + 30_000, "last_seen_at is still the latest poll of any shard");
  triageTick(f.store, t + 1_000 + SIGNAL_TIMING.workerSilentMs + 1);
  assert.equal([...f.store.triageItems.values()].filter((i) => i.kind === "system" && i.alarm?.kind === "worker_silent").length, 1);
  noteWorkerPoll(f.store, f.exam.id, t + 60_000, { index: 0, count: 2 });
  noteWorkerPoll(f.store, f.exam.id, t + 61_000, { index: 1, count: 2 });
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t + 61_000).state, "ok");
  // A shard that never polled at all counts from when the exam was first watched.
  const g = fixture(1);
  triageTick(g.store, t);
  for (let s = 0; s <= 60_000; s += 10_000) noteWorkerPoll(g.store, g.exam.id, t + s, { index: 0, count: 3 });
  assert.equal(aiWorkerStatus(g.store, g.exam.id, t + SIGNAL_TIMING.workerSilentMs + 1).state, "down");
  // Back to one unsharded worker: only its polls count.
  noteWorkerPoll(g.store, g.exam.id, t + 61_000);
  assert.equal(aiWorkerStatus(g.store, g.exam.id, t + 61_000 + 5_000).state, "ok");
});
