import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { SIGNAL_TIMING, aiWorkerStatus, noteWorkerPoll } from "../src/signals.js";
import { listQueue, mintWorkerCredential, triageTick } from "../src/triage.js";

/**
 * #154 item 4 (AWS campaign 2, F10): above about 7 candidates per worker process the light checks
 * starved and nothing told staff. Each worker shard now reports with its state poll whether it is
 * behind (`?behind=1&tier0=0.42&tier1=0.00`); the control plane shows the exam's AI checks as
 * `behind` and raises one exam-wide `worker_behind` item, like the worker-silent alarm.
 */

const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret-secret-secret-secret-secret-1" };

function fixture(candidates = 2) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "BHD", "Behind", { camera: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: `s${i}`, display_name: `C ${i}` })));
  store.openExam(ctx, exam.id);
  for (const enrollment of store.enrollments.values()) {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    session.desired = session.observed = "IN_EXAM";
  }
  return { store, exam, ctx };
}

const behindItems = (store: Store) => [...store.triageItems.values()].filter((i) => i.kind === "system" && i.alarm?.kind === "worker_behind");
const silentItems = (store: Store) => [...store.triageItems.values()].filter((i) => i.kind === "system" && i.alarm?.kind === "worker_silent");

test("#154 a shard that reports it is behind turns the exam's AI checks to behind and raises one exam-wide item", () => {
  const f = fixture();
  const t = Date.now() - 300_000;
  triageTick(f.store, t);
  noteWorkerPoll(f.store, f.exam.id, t + 1_000, { index: 0, count: 2 }, { behind: false, tier0: 1, tier1: 1 });
  noteWorkerPoll(f.store, f.exam.id, t + 1_000, { index: 1, count: 2 }, { behind: false, tier0: 0.98, tier1: 1 });
  assert.deepEqual(aiWorkerStatus(f.store, f.exam.id, t + 2_000), { state: "ok", last_seen_at: t + 1_000 });
  noteWorkerPoll(f.store, f.exam.id, t + 11_000, { index: 0, count: 2 }, { behind: false, tier0: 1, tier1: 1 });
  noteWorkerPoll(f.store, f.exam.id, t + 11_000, { index: 1, count: 2 }, { behind: true, tier0: 0.96, tier1: 0 });
  noteWorkerPoll(f.store, f.exam.id, t + 21_000, { index: 1, count: 2 }, { behind: true, tier0: 0.42, tier1: 0 });
  const status = aiWorkerStatus(f.store, f.exam.id, t + 22_000);
  assert.deepEqual(status, { state: "behind", last_seen_at: t + 21_000, since: t + 11_000, shards_behind: 1, tier0_ratio: 0.42, tier1_scale: 0 });
  triageTick(f.store, t + 22_000);
  triageTick(f.store, t + 23_000);
  const [item] = behindItems(f.store);
  assert.equal(behindItems(f.store).length, 1, "one item for the exam, not one per tick or per shard");
  assert.equal(item.severity, "medium");
  assert.equal(item.sessionId, "");
  assert.deepEqual(item.alarm, { kind: "worker_behind", since: t + 11_000 });
  assert.match(item.reason, /behind/);
  assert.equal(silentItems(f.store).length, 0, "behind is not silent");
  const view = listQueue(f.store, f.ctx, f.exam.id, "open", t + 23_000);
  assert.equal(view.ai_worker.state, "behind");
  assert.deepEqual(view.items.find((i) => i.id === item.id)!.alarm, { kind: "worker_behind", since: t + 11_000, recovered_at: null });
  // Caught up: every shard reports it keeps up again.
  noteWorkerPoll(f.store, f.exam.id, t + 31_000, { index: 0, count: 2 }, { behind: false, tier0: 1, tier1: 1 });
  noteWorkerPoll(f.store, f.exam.id, t + 31_000, { index: 1, count: 2 }, { behind: false, tier0: 0.99, tier1: 1 });
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t + 32_000).state, "ok");
  triageTick(f.store, t + 32_000);
  assert.equal(item.alarm!.recoveredAt, t + 32_000);
  assert.match(item.reason, /caught up/);
  // Behind again later: the same open item is raised again from the new start.
  noteWorkerPoll(f.store, f.exam.id, t + 41_000, { index: 0, count: 2 }, { behind: true, tier0: 0.5, tier1: 0.1 });
  noteWorkerPoll(f.store, f.exam.id, t + 41_000, { index: 1, count: 2 }, { behind: false, tier0: 1, tier1: 1 });
  triageTick(f.store, t + 42_000);
  assert.equal(behindItems(f.store).length, 1);
  assert.deepEqual(item.alarm, { kind: "worker_behind", since: t + 41_000 });
});

test("#154 a silent shard is down, not behind; its stale behind report expires; an older worker's poll reports nothing", () => {
  const f = fixture();
  const t = Date.now() - 300_000;
  triageTick(f.store, t);
  noteWorkerPoll(f.store, f.exam.id, t + 1_000, { index: 0, count: 1 }, { behind: true, tier0: 0.3, tier1: 0 });
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t + 2_000).state, "behind");
  // The shard falls silent: down wins, and its last report does not keep "behind" alive afterwards.
  const later = t + 1_000 + SIGNAL_TIMING.workerSilentMs + 1;
  assert.equal(aiWorkerStatus(f.store, f.exam.id, later).state, "down");
  triageTick(f.store, later);
  assert.equal(silentItems(f.store).length, 1);
  // Back, polling without a report (an older worker): ok, and both alarms recover.
  noteWorkerPoll(f.store, f.exam.id, later + 1_000, { index: 0, count: 1 });
  assert.equal(aiWorkerStatus(f.store, f.exam.id, later + 1_000).state, "ok");
  triageTick(f.store, later + 1_000);
  assert.ok(silentItems(f.store)[0].alarm!.recoveredAt !== undefined);
  assert.ok(behindItems(f.store).every((i) => i.alarm!.recoveredAt !== undefined));
});

test("#154 a worker back from silence but behind clears the silent alarm and raises the behind one", () => {
  const f = fixture();
  const t = Date.now() - 300_000;
  triageTick(f.store, t);
  const later = t + SIGNAL_TIMING.workerSilentMs + 1;
  triageTick(f.store, later);
  assert.equal(silentItems(f.store).length, 1);
  noteWorkerPoll(f.store, f.exam.id, later + 1_000, undefined, { behind: true, tier0: 0.6, tier1: 0 });
  triageTick(f.store, later + 1_000);
  assert.equal(silentItems(f.store)[0].alarm!.recoveredAt, later + 1_000, "it polls again: the checks run, if not at full rate");
  assert.equal(behindItems(f.store).length, 1);
});

test("#154 only the current shard generation counts: an old generation still polling during a reshard does not raise it", () => {
  const f = fixture();
  const t = Date.now() - 300_000;
  triageTick(f.store, t);
  noteWorkerPoll(f.store, f.exam.id, t + 1_000, { index: 0, count: 1 }, { behind: true, tier0: 0.2, tier1: 0 });
  for (const index of [0, 1]) noteWorkerPoll(f.store, f.exam.id, t + 2_000, { index, count: 2 }, { behind: false, tier0: 1, tier1: 1 });
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t + 3_000).state, "ok");
});

test("#154 /worker/state takes the load report and validates it", async () => {
  const f = fixture();
  const server = http.createServer(createApp(loadConfig(ENV), f.store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1/exams/${f.exam.id}`;
    const auth = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}` };
    assert.equal((await fetch(`${base}/worker/state?shard=1&shards=2&behind=1&tier0=0.42&tier1=0.00`, { headers: auth })).status, 200);
    assert.equal((await fetch(`${base}/worker/state?shard=0&shards=2&behind=0&tier0=1.00&tier1=1`, { headers: auth })).status, 200);
    const status = aiWorkerStatus(f.store, f.exam.id);
    assert.equal(status.state, "behind");
    assert.equal(status.state === "behind" && status.tier0_ratio, 0.42);
    assert.equal((await fetch(`${base}/worker/state?behind=0`, { headers: auth })).status, 200, "unsharded");
    for (const bad of ["behind=2", "behind=yes", "behind=1&tier0=1.5", "behind=1&tier0=-0.1", "behind=1&tier1=x", "tier0=0.5", "behind=1&tier0=0.12345"]) {
      assert.equal((await fetch(`${base}/worker/state?${bad}`, { headers: auth })).status, 400, bad);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("#154 a behind report older than the silence allowance no longer counts", () => {
  const f = fixture();
  const t = Date.now() - 300_000;
  // The worker said it was behind, then stopped polling before anyone was watched; watching starts much later.
  noteWorkerPoll(f.store, f.exam.id, t, undefined, { behind: true, tier0: 0.3, tier1: 0 });
  const later = t + 100_000;
  triageTick(f.store, later);
  assert.equal(aiWorkerStatus(f.store, f.exam.id, later + 1_000).state, "ok", "not silent yet (watching just began), and the old report is stale");
  assert.equal(behindItems(f.store).length, 0);
});
