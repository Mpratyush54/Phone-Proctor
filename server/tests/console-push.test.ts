import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WebSocket as RealSocket } from "ws";
import { compactDeltas, ConsolePush, type PushOptions } from "../src/push.js";
import { startGateway } from "../src/gateway.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";

type Message = { type: string; topic?: string; exam_id?: string; [key: string]: unknown };

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Message[] = [];
  pings = 0;
  closed?: { code?: number; reason?: string };
  terminated = false;
  send(text: string) { this.sent.push(JSON.parse(text)); }
  ping() { this.pings += 1; }
  close(code?: number, reason?: string) { this.closed = { code, reason }; this.readyState = 3; this.emit("close"); }
  terminate() { this.terminated = true; this.readyState = 3; this.emit("close"); }
  msg(body: unknown) { this.emit("message", Buffer.from(JSON.stringify(body))); }
  of(type: string) { return this.sent.filter((m) => m.type === type); }
  take() { const out = this.sent; this.sent = []; return out; }
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

function fixture(options: PushOptions = {}) {
  const store = new Store("push-pepper");
  const seeded = store.seedDev();
  const admin = store.createStaffSession(seeded.orgId, seeded.userId);
  const context = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(context, "PSH", "Push", {});
  store.importRoster(context, exam.id, [{ student_external_id: "1", display_name: "A" }, { student_external_id: "2", display_name: "B" }]);
  store.openExam(context, exam.id);
  const credentials = [...store.enrollments.values()].map((enrollment) => store.redeemEnrollment(store.issueToken(context, enrollment.id).token, "fp"));
  const user = store.upsertUser("inv@example.edu", "https://idp", "inv", "Invigilator");
  store.memberships.set(`${seeded.orgId}:${user.id}`, { orgId: seeded.orgId, userId: user.id });
  store.roles.push({ orgId: seeded.orgId, userId: user.id, role: "invigilator" }, { orgId: seeded.orgId, userId: user.id, role: "reviewer" });
  const invigilator = store.createStaffSession(seeded.orgId, user.id);
  const live = new LiveDesk(store);
  // Long intervals: the tests drive ticks and heartbeats themselves.
  const push = new ConsolePush(store, { tickMs: 60_000, heartbeatMs: 60_000, live, ...options });
  const connect = (raw = admin.raw) => { const ws = new FakeSocket(); push.attach(ws as never, raw); return ws; };
  const sessions = credentials.map((c) => c.session_id);
  const upsert = (sessionId: string, patch: Record<string, unknown>) => store.appendStream(exam.id, { op: "upsert", session_id: sessionId, patch });
  return { store, context, exam, user, invigilator, push, live, connect, sessions, upsert,
    close: () => { push.close(); live.close(); } };
}

test("compactDeltas merges patches per session and drops stateless rows", () => {
  const out = compactDeltas([
    { op: "upsert", session_id: "a", patch: { lifecycle: "READY", connectivity: "online" } },
    { op: "event", session_id: "a" },
    { op: "upsert", session_id: "b", patch: { risk: 1 } },
    { op: "upsert", session_id: "a", patch: { lifecycle: "IN_EXAM" } },
    { op: "heartbeat" },
  ]);
  assert.deepEqual(out, [
    { session_id: "b", op: "upsert", patch: { risk: 1 } },
    { session_id: "a", op: "upsert", patch: { lifecycle: "IN_EXAM", connectivity: "online" } },
  ]);
});

test("subscriptions are authorized per topic, and unassignment revokes them with a reason", async () => {
  const f = fixture();
  try {
    const ws = f.connect(f.invigilator.raw);
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id });
    await settle();
    assert.equal(ws.of("error")[0]?.code, "FORBIDDEN", "an unassigned invigilator cannot subscribe");
    ws.msg({ type: "subscribe", topic: `session.${f.sessions[0]}` });
    await settle();
    assert.equal(ws.of("error")[1]?.code, "FORBIDDEN", "nor to a session of that exam");
    f.store.assignStaff(f.context, f.exam.id, f.user.id, "reviewer");
    ws.take();
    ws.msg({ type: "subscribe", topic: "livedesk", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id });
    await settle();
    assert.equal(ws.of("error")[0]?.code, "FORBIDDEN", "a reviewer assignment does not grant live viewing");
    assert.equal(ws.of("subscribed")[0]?.topic, "exam.deltas");
    f.store.assignStaff(f.context, f.exam.id, f.user.id, "invigilator");
    ws.msg({ type: "subscribe", topic: "livedesk", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "exam.queue", exam_id: f.exam.id });
    await settle();
    assert.equal(ws.of("subscribed").length, 3);
    ws.take();
    f.store.unassignStaff(f.context, f.exam.id, f.user.id, "invigilator");
    await f.push.tick();
    const revoked = ws.of("unsubscribed");
    assert.deepEqual(revoked.map((m) => m.topic).sort(), ["exam.queue", "livedesk"]);
    assert.ok(revoked.every((m) => m.reason === "access_revoked"));
    f.store.unassignStaff(f.context, f.exam.id, f.user.id, "reviewer");
    await f.push.tick();
    assert.equal(ws.of("unsubscribed").length, 3);
    f.upsert(f.sessions[0], { risk: 4 });
    await f.push.tick();
    assert.equal(ws.of("deltas").length, 0, "nothing flows after revocation");
    // Signing out closes the socket.
    f.store.logout(f.invigilator.raw);
    await f.push.tick();
    assert.equal(ws.closed?.code, 4403);
  } finally { f.close(); }
});

test("cursor resume returns the backlog; a cursor outside the ring gets snapshot_required", async () => {
  const f = fixture();
  try {
    const first = f.upsert(f.sessions[0], { lifecycle: "READY" });
    f.upsert(f.sessions[0], { connectivity: "online" });
    const last = f.upsert(f.sessions[1], { risk: 2 });
    const ws = f.connect();
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id, cursor: first });
    await settle();
    const [subscribed, batch] = ws.take();
    assert.equal(subscribed.type, "subscribed");
    assert.equal(subscribed.cursor, last);
    assert.equal(batch.type, "deltas");
    assert.equal(batch.from_seq, first + 1);
    assert.equal(batch.to_seq, last);
    assert.equal((batch.items as unknown[]).length, 2);
    // A cursor ahead of the stream, and one the ring dropped, both need a fresh snapshot.
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id, cursor: last + 100 });
    await settle();
    assert.deepEqual(ws.take().map((m) => m.type), ["subscribed", "snapshot_required"]);
    for (let i = 0; i < 21_000; i++) f.upsert(f.sessions[0], { n: i });
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id, cursor: first });
    await settle();
    const resumed = ws.take();
    assert.deepEqual(resumed.map((m) => m.type), ["subscribed", "snapshot_required"]);
    assert.equal(resumed[1].cursor, f.store.streamCursors.get(f.exam.id));
    // Live deltas continue from there.
    f.upsert(f.sessions[1], { risk: 3 });
    await f.push.tick();
    const live = ws.of("deltas");
    assert.equal(live.length, 1);
    assert.equal(live[0].to_seq, f.store.streamCursors.get(f.exam.id));
  } finally { f.close(); }
});

test("changes are coalesced into one message per topic per tick", async () => {
  const f = fixture();
  try {
    const consoles = [f.connect(), f.connect()];
    for (const ws of consoles) {
      ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id });
      ws.msg({ type: "subscribe", topic: `session.${f.sessions[0]}` });
      ws.msg({ type: "subscribe", topic: "exam.checks", exam_id: f.exam.id });
    }
    await settle();
    for (const ws of consoles) ws.take();
    const start = f.store.streamCursors.get(f.exam.id)!;
    for (let i = 0; i < 50; i++) {
      f.upsert(f.sessions[0], { attention: i });
      f.store.appendStream(f.exam.id, { op: "event", session_id: f.sessions[1], seq: i });
    }
    f.upsert(f.sessions[1], { checks: { ready: true } });
    await f.push.tick();
    assert.equal(f.push.counters.published, 3, "one deltas, one session and one checks message");
    for (const ws of consoles) {
      const [deltas] = ws.of("deltas");
      assert.equal(ws.of("deltas").length, 1);
      assert.equal(deltas.from_seq, start + 1);
      assert.equal(deltas.to_seq, start + 101);
      assert.deepEqual(deltas.items, [
        { session_id: f.sessions[0], op: "upsert", patch: { attention: 49 } },
        { session_id: f.sessions[1], op: "upsert", patch: { checks: { ready: true } } },
      ]);
      assert.equal(ws.of("changed").filter((m) => m.topic === `session.${f.sessions[0]}`).length, 1);
      assert.deepEqual(ws.of("changed").find((m) => m.topic === "exam.checks")?.session_ids, [f.sessions[1]]);
    }
    await f.push.tick();
    assert.equal(f.push.counters.published, 3, "an idle tick publishes nothing");
  } finally { f.close(); }
});

test("queue and live desk changes are pushed as hints without frame data", async () => {
  const f = fixture();
  try {
    const ws = f.connect();
    ws.msg({ type: "subscribe", topic: "exam.queue", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "livedesk", exam_id: f.exam.id });
    await settle();
    ws.take();
    const session = f.store.sessions.get(f.sessions[0])!;
    f.store.triageItems.set("item-1", { id: "item-1", orgId: session.orgId, examId: f.exam.id, sessionId: session.id, kind: "spot_check",
      severity: "low", reason: "spot", types: [], episodeIds: [], evidence: [], riskAtCreation: 0, status: "open", createdAt: 1, updatedAt: 1 });
    f.live.start(f.context, f.exam.id, [session.id], "room");
    await f.push.tick();
    const changed = ws.of("changed");
    assert.equal(changed.find((m) => m.topic === "exam.queue")?.type, "changed");
    const live = changed.find((m) => m.topic === "livedesk")!;
    assert.deepEqual(live.session_ids, [session.id]);
    assert.deepEqual(live.reasons, ["coverage"]);
    assert.ok(!JSON.stringify(ws.sent).includes("data\":"), "no frame payloads");
    ws.take();
    await f.push.tick();
    assert.equal(ws.sent.length, 0, "an unchanged queue is not re-announced");
    f.store.triageItems.get("item-1")!.updatedAt = 2;
    await f.push.tick();
    assert.equal(ws.of("changed").length, 1);
  } finally { f.close(); }
});

test("a slow consumer is dropped to resync and paused until it subscribes again", async () => {
  const f = fixture({ maxQueue: 5, highWaterBytes: 1000 });
  try {
    const slow = f.connect(), fast = f.connect();
    for (const ws of [slow, fast]) ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id });
    await settle();
    slow.take(); fast.take();
    slow.bufferedAmount = 10_000; // the client stopped reading
    for (let i = 0; i < 8; i++) { f.upsert(f.sessions[0], { attention: i }); await f.push.tick(); }
    assert.equal(fast.of("deltas").length, 8);
    assert.deepEqual(slow.take().map((m) => m.type), ["resync"]);
    assert.equal(f.push.counters.resyncs, 1);
    slow.bufferedAmount = 0;
    f.upsert(f.sessions[0], { attention: 99 });
    await f.push.tick();
    assert.equal(slow.sent.length, 0, "paused until the client resubscribes");
    const cursor = f.store.streamCursors.get(f.exam.id)! - 3;
    slow.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id, cursor });
    await settle();
    const resumed = slow.take();
    assert.deepEqual(resumed.map((m) => m.type), ["subscribed", "deltas"]);
    assert.equal(resumed[1].from_seq, cursor + 1);
    f.upsert(f.sessions[0], { attention: 100 });
    await f.push.tick();
    assert.equal(slow.of("deltas").length, 1);
  } finally { f.close(); }
});

test("bufferedAmount backpressure holds messages in the queue until the socket drains", async () => {
  const f = fixture({ maxQueue: 50, highWaterBytes: 1000 });
  try {
    const ws = f.connect();
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id });
    await settle();
    ws.take();
    ws.bufferedAmount = 5000;
    for (let i = 0; i < 3; i++) { f.upsert(f.sessions[0], { attention: i }); await f.push.tick(); }
    assert.equal(ws.sent.length, 0);
    assert.equal(f.push.stats().queued, 3);
    ws.bufferedAmount = 0;
    await f.push.tick();
    assert.equal(ws.of("deltas").length, 3);
    assert.equal(f.push.stats().queued, 0);
  } finally { f.close(); }
});

test("per-socket subscription cap, invalid topics and message rate", async () => {
  const f = fixture({ maxSubscriptions: 2, messagesPerSecond: 10 });
  try {
    const ws = f.connect();
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "exam.checks", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id }); // resubscribing does not count twice
    ws.msg({ type: "subscribe", topic: "exam.queue", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "exam.everything", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "exam.deltas", exam_id: f.exam.id, cursor: -1 });
    await settle();
    assert.equal(ws.of("subscribed").length, 3);
    assert.deepEqual(ws.of("error").map((m) => m.code), ["SUBSCRIPTION_LIMIT", "INVALID_TOPIC", "INVALID_CURSOR"]);
    assert.equal(f.push.stats().subscriptions, 2);
    ws.msg({ type: "unsubscribe", topic: "exam.checks", exam_id: f.exam.id });
    ws.msg({ type: "subscribe", topic: "exam.queue", exam_id: f.exam.id });
    await settle();
    assert.equal(f.push.stats().subscriptions, 2);
    for (let i = 0; i < 5; i++) ws.msg({ type: "ping" });
    assert.equal(ws.closed?.code, 4429);
    assert.equal(f.push.stats().subscriptions, 0, "a closed socket releases its subscriptions");
  } finally { f.close(); }
});

test("heartbeats ping sockets and terminate ones that stopped answering", async () => {
  const f = fixture({ heartbeatMs: 30 });
  try {
    const answering = f.connect(), dead = f.connect();
    answering.on("ping-check", () => undefined);
    const pong = setInterval(() => answering.emit("pong"), 10);
    await new Promise((resolve) => setTimeout(resolve, 120));
    clearInterval(pong);
    assert.ok(answering.pings >= 2);
    assert.ok(answering.of("heartbeat").length >= 2, "browsers get an application heartbeat");
    assert.equal(answering.terminated, false);
    assert.equal(dead.terminated, true);
    assert.equal(f.push.counters.dead, 1);
    assert.equal(f.push.stats().sockets, 1);
  } finally { f.close(); }
});

test("the gateway accepts push-only console sockets and pushes deltas end to end", async () => {
  const store = new Store("push-gateway");
  const seeded = store.seedDev();
  const staff = store.createStaffSession(seeded.orgId, seeded.userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "PGW", "Push gateway", {});
  store.importRoster(ctx, exam.id, [{ student_external_id: "1", display_name: "A" }]);
  store.openExam(ctx, exam.id);
  const [credential] = [...store.enrollments.values()].map((e) => store.redeemEnrollment(store.issueToken(ctx, e.id).token, "fp"));
  const server = startGateway(store, { listen: false, push: { tickMs: 20 } });
  const url = await new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`ws://127.0.0.1:${(server.address() as { port: number }).port}`)));
  try {
    const ws = new RealSocket(`${url}/console`, { headers: { cookie: `pp_session=${staff.raw}` } });
    const messages: Message[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "subscribe", topic: "exam.deltas", exam_id: exam.id }));
    const wait = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(check()); };
    await wait(() => messages.some((m) => m.type === "subscribed"));
    const seq = store.appendStream(exam.id, { op: "upsert", session_id: credential.session_id, patch: { risk: 5 } });
    await wait(() => messages.some((m) => m.type === "deltas"));
    const batch = messages.find((m) => m.type === "deltas")!;
    assert.equal(batch.to_seq, seq);
    assert.ok(!messages.some((m) => m.type === "console-delta"), "a push client does not also get the legacy feed");
    assert.equal(server.push.stats().sockets, 1);
    ws.close();
    // Without a staff session there is no socket.
    const refused = await new Promise<number>((resolve) => {
      const bad = new RealSocket(`${url}/console`);
      bad.once("unexpected-response", (_req, res) => { resolve(res.statusCode || 0); res.resume(); bad.terminate(); });
      bad.on("error", () => undefined);
    });
    assert.equal(refused, 401);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
