import assert from "node:assert/strict";
import test from "node:test";
import { backoffDelay, createPushPoller, PushClient, type SocketLike } from "./push.ts";
import { applyBatch, type Snapshot } from "./stream.ts";

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { if (this.closed) return; this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  drop() { this.readyState = 3; this.closed = true; this.onclose?.({}); }
  receive(body: unknown) { this.onmessage?.({ data: JSON.stringify(body) }); }
  subscribes() { return this.sent.filter((m) => m.type === "subscribe"); }
}

/** Deterministic timers. */
function clock() {
  let now = 0, id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { timers.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (handle: unknown) => { timers.delete(handle as number); },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await Promise.resolve();
      }
      now = end;
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
    pending: () => timers.size,
  };
}

function setup(random = () => 0.5) {
  const time = clock();
  const sockets: FakeSocket[] = [];
  const client = new PushClient({ url: "ws://test/console", random, now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer,
    createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; } });
  const last = () => sockets[sockets.length - 1];
  return { time, sockets, client, last };
}

test("full jitter backoff stays within [0, min(cap, base * 2^attempt))", () => {
  assert.equal(backoffDelay(0, () => 0.999, 500, 30_000), 499);
  assert.equal(backoffDelay(3, () => 0.5, 500, 30_000), 2000);
  assert.equal(backoffDelay(20, () => 0.999, 500, 30_000), 29_970);
  assert.equal(backoffDelay(5, () => 0, 500, 30_000), 0);
});

test("topics are reference counted: one server subscription per topic", async () => {
  const { client, last, time } = setup();
  const a: string[] = [], b: string[] = [];
  const offA = client.subscribe({ topic: "exam.queue", exam_id: "e1" }, (e) => a.push(e.type));
  const offB = client.subscribe({ topic: "exam.queue", exam_id: "e1" }, (e) => b.push(e.type));
  const offC = client.subscribe({ topic: "session.s1" }, () => undefined);
  last().open();
  assert.deepEqual(last().subscribes().map((m) => m.topic), ["exam.queue", "session.s1"]);
  last().receive({ type: "subscribed", topic: "exam.queue", exam_id: "e1" });
  last().receive({ type: "changed", topic: "exam.queue", exam_id: "e1" });
  assert.deepEqual(a, ["subscribed", "changed"]);
  assert.deepEqual(b, ["subscribed", "changed"]);
  assert.equal(client.state, "connected");
  offA();
  assert.equal(last().sent.filter((m) => m.type === "unsubscribe").length, 0, "another listener still needs it");
  offB();
  assert.deepEqual(last().sent.filter((m) => m.type === "unsubscribe").map((m) => m.topic), ["exam.queue"]);
  assert.equal(client.subscriptionCount, 1);
  offC();
  offC(); // idempotent
  await time.advance(5000);
  assert.equal(last().closed, true, "the socket closes after the last subscription lingers out");
  assert.equal(client.state, "idle");
});

test("reconnects with jittered backoff and resumes exam.deltas from its cursor", async () => {
  const { client, sockets, last, time } = setup(() => 0.5);
  const events: Array<Record<string, unknown>> = [];
  let snapshotSeq = 10;
  client.subscribe({ topic: "exam.deltas", exam_id: "e1" }, (e) => events.push(e), { cursor: () => snapshotSeq });
  client.subscribe({ topic: "exam.checks", exam_id: "e1" }, () => undefined);
  last().open();
  assert.equal(last().subscribes()[0].cursor, 10, "the first subscription resumes from the loaded snapshot");
  last().receive({ type: "subscribed", topic: "exam.deltas", exam_id: "e1", cursor: 10 });
  last().receive({ type: "deltas", topic: "exam.deltas", exam_id: "e1", from_seq: 11, to_seq: 14, items: [] });
  snapshotSeq = 14;
  last().drop();
  assert.equal(client.state, "reconnecting");
  assert.equal(client.isLive({ topic: "exam.deltas", exam_id: "e1" }), false);
  await time.advance(249);
  assert.equal(sockets.length, 1, "first retry waits random * 500 ms");
  await time.advance(1);
  assert.equal(sockets.length, 2);
  last().drop(); // fails again: the cap doubles
  await time.advance(499);
  assert.equal(sockets.length, 2);
  await time.advance(1);
  assert.equal(sockets.length, 3);
  last().open();
  const resubscribed = last().subscribes();
  assert.deepEqual(resubscribed.map((m) => [m.topic, m.cursor]), [["exam.deltas", 14], ["exam.checks", undefined]]);
  last().receive({ type: "subscribed", topic: "exam.deltas", exam_id: "e1", cursor: 14 });
  assert.equal(client.state, "connected");
  assert.equal(client.isLive({ topic: "exam.deltas", exam_id: "e1" }), true);
  last().drop(); // backoff restarted after a successful connection
  await time.advance(250);
  assert.equal(sockets.length, 4);
  assert.ok(events.some((e) => e.type === "deltas"));
});

test("a silent socket is dropped after the idle window; resync resubscribes and notifies", async () => {
  const { client, sockets, last, time } = setup(() => 0);
  const events: string[] = [];
  client.subscribe({ topic: "exam.deltas", exam_id: "e1" }, (e) => events.push(e.type));
  last().open();
  last().receive({ type: "subscribed", topic: "exam.deltas", exam_id: "e1", cursor: 3 });
  last().receive({ type: "deltas", topic: "exam.deltas", exam_id: "e1", from_seq: 4, to_seq: 9, items: [] });
  last().receive({ type: "resync", topic: "", reason: "slow_consumer" });
  assert.deepEqual(last().subscribes().map((m) => m.cursor), [undefined, 9]);
  assert.deepEqual(events, ["subscribed", "deltas", "resync"]);
  await time.advance(30_000);
  last().receive({ type: "heartbeat", topic: "" });
  await time.advance(30_000);
  assert.equal(sockets.length, 1, "heartbeats keep the socket");
  await time.advance(46_000);
  assert.equal(sockets[0].closed, true);
  await time.advance(1);
  assert.equal(sockets.length, 2, "and a new one replaces it");
});

test("revoked or refused topics are not live; other topics stay live", () => {
  const { client, last } = setup();
  client.subscribe({ topic: "livedesk", exam_id: "e1" }, () => undefined);
  client.subscribe({ topic: "exam.deltas", exam_id: "e1" }, () => undefined);
  last().open();
  last().receive({ type: "subscribed", topic: "livedesk", exam_id: "e1" });
  last().receive({ type: "subscribed", topic: "exam.deltas", exam_id: "e1" });
  last().receive({ type: "unsubscribed", topic: "livedesk", exam_id: "e1", reason: "access_revoked" });
  assert.equal(client.isLive({ topic: "livedesk", exam_id: "e1" }), false);
  assert.equal(client.isLive({ topic: "exam.deltas", exam_id: "e1" }), true);
});

test("polling stops to a slow safety poll while push is live and resumes when push fails", async () => {
  const { client, last, time } = setup(() => 0);
  let polls = 0;
  const live: boolean[] = [];
  const poller = createPushPoller({ client, spec: { topic: "exam.queue", exam_id: "e1" }, poll: () => { polls += 1; },
    intervalMs: 2000, safetyMs: 30_000, setTimer: time.setTimer, clearTimer: time.clearTimer, onLive: (v) => live.push(v) });
  await time.advance(0);
  assert.equal(polls, 1, "polls immediately");
  await time.advance(4000);
  assert.equal(polls, 3, "polls every 2 s before push connects");
  last().open();
  last().receive({ type: "subscribed", topic: "exam.queue", exam_id: "e1" });
  assert.deepEqual(live, [true]);
  const before = polls;
  await time.advance(29_000);
  assert.equal(polls, before, "no polling while push is live");
  await time.advance(1000);
  assert.equal(polls, before + 1, "only the 30 s safety poll");
  last().drop();
  await time.advance(0);
  assert.deepEqual(live, [true, false]);
  assert.equal(polls, before + 2, "push lost: polls at once");
  await time.advance(2000);
  assert.equal(polls, before + 3, "and every 2 s again");
  poller.stop();
  await time.advance(10_000);
  assert.equal(polls, before + 3);
});

test("a push that never connects leaves polling at its normal cadence", async () => {
  const { client, last, time } = setup(() => 0);
  let polls = 0;
  const poller = createPushPoller({ client, spec: { topic: "exam.checks", exam_id: "e1" }, poll: () => { polls += 1; },
    intervalMs: 5000, setTimer: time.setTimer, clearTimer: time.clearTimer });
  last().drop();
  await time.advance(20_000);
  assert.equal(polls, 5);
  assert.equal(poller.isLive(), false);
  poller.stop();
});

test("applyBatch applies merged patches, tolerates overlap and resnapshots on gaps or new sessions", () => {
  const snap: Snapshot = { exam_id: "e", stream_seq: 5, readiness: "Ready", sessions: [{ session_id: "s1", lifecycle: "READY", risk: 0 }, { session_id: "s2" }] };
  const next = applyBatch(snap, { exam_id: "e", from_seq: 4, to_seq: 9, items: [{ session_id: "s1", op: "upsert", patch: { risk: 4 } }, { session_id: "s2", op: "remove" }] }) as Snapshot;
  assert.equal(next.stream_seq, 9);
  assert.deepEqual(next.sessions, [{ session_id: "s1", lifecycle: "READY", risk: 4 }]);
  assert.equal(snap.sessions.length, 2, "the original is untouched");
  assert.equal(applyBatch(snap, { exam_id: "e", from_seq: 2, to_seq: 5, items: [] }), snap);
  assert.equal(applyBatch(snap, { exam_id: "e", from_seq: 7, to_seq: 9, items: [] }), "resnapshot");
  assert.equal(applyBatch(snap, { exam_id: "e", from_seq: 6, to_seq: 6, items: [{ session_id: "s3", op: "upsert", patch: {} }] }), "resnapshot");
  assert.equal(applyBatch(snap, { exam_id: "other", from_seq: 6, to_seq: 6, items: [] }), "resnapshot");
});
