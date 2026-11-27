import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import express from "express";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ApiError, RETENTION, Store } from "../src/store.js";
import { checkpointMiddleware, isCheckpointedRequest, type Lane } from "../src/db/checkpoint.js";
import { admitMutation } from "../src/admission.js";
import { startGateway } from "../src/gateway.js";
import { startWorker, tickDue } from "../src/worker.js";
import { EvidenceQuota, ThumbnailCache } from "../src/evidence.js";

function fixture(students = 1) {
  const store = new Store("test-pepper");
  const local = store.seedDev();
  const session = store.createStaffSession(local.orgId, local.userId);
  const ctx = store.lookupStaff(session.raw)!;
  const exam = store.createExam(ctx, "P0", "Phase 0", {});
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, Array.from({ length: students }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
  const devices = [...store.enrollments.values()].map((en) => store.redeemEnrollment(store.issueToken(ctx, en.id).token, "fp"));
  return { store, session, ctx, exam, devices, device: devices[0] };
}

/** Serves the app behind the checkpoint middleware with a gate that records what entered the queue. */
async function serveWithGate(store: Store) {
  const runs: Lane[] = [];
  let reads = 0;
  const gate = {
    run: <T>(op: () => T | Promise<T>, lane: Lane = "normal") => { runs.push(lane); return Promise.resolve().then(op); },
    read: <T>(op: () => T) => { reads++; return Promise.resolve().then(op); },
  };
  const app = express();
  app.use(express.json());
  app.use(checkpointMiddleware(gate, admitMutation(store)));
  app.use(createApp(loadConfig({ NODE_ENV: "test", DEV_LOGIN_ENABLED: "true", DEV_LOGIN_SECRET: "phase0-durability-dev-secret" } as NodeJS.ProcessEnv), store));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { base: `http://127.0.0.1:${port}`, runs, reads: () => reads,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("GET requests use the read path and never checkpoint", async () => {
  const f = fixture();
  const running = await serveWithGate(f.store);
  try {
    const cookie = `pp_session=${f.session.raw}`;
    for (const path of ["/api/v1/me", `/api/v1/console/deltas?exam_id=${f.exam.id}&after_seq=0`, `/api/v1/sessions/${f.device.session_id}`, "/api/v1/me"]) {
      const response = await fetch(running.base + path, { headers: { cookie } });
      assert.equal(response.status, 200, path);
    }
    // Anonymous GET floods are answered without touching the write queue.
    for (let i = 0; i < 20; i++) assert.equal((await fetch(running.base + "/api/v1/me")).status, 401);
    assert.deepEqual(running.runs, []);
    assert.ok(running.reads() >= 24);
  } finally { await running.close(); }
  assert.equal(isCheckpointedRequest("GET", "/api/v1/auth/callback"), false, "IdP exchange runs outside the queue");
  assert.equal(isCheckpointedRequest("POST", "/api/v1/auth/step-up"), false);
  assert.equal(isCheckpointedRequest("GET", "/api/v1/exams/x/submissions"), true, "settling GET still checkpoints");
  assert.equal(isCheckpointedRequest("GET", "/api/v1/media/x/thumbnail"), false);
  assert.equal(isCheckpointedRequest("PATCH", "/api/v1/candidate/answer"), true);
});

test("unauthenticated or forged writes are rejected before entering the queue", async () => {
  const f = fixture();
  const running = await serveWithGate(f.store);
  try {
    const json = { "content-type": "application/json" };
    const attempts: Array<[string, Record<string, string>]> = [
      ["/api/v1/exams", json],
      ["/api/v1/exams", { ...json, cookie: "pp_session=forged" }],
      ["/api/v1/exams", { ...json, cookie: `pp_session=${f.session.raw}` }], // missing CSRF
      [`/api/v1/sessions/${f.device.session_id}/phone-snapshots`, { ...json, authorization: "Bearer wrong", "x-device-credential-id": f.device.device_credential_id }],
      ["/api/v1/candidate/answer", json],
    ];
    for (const [path, headers] of attempts) {
      const response = await fetch(running.base + path, { method: path.includes("answer") ? "PATCH" : "POST", headers, body: "{}" });
      assert.ok([401, 403].includes(response.status), `${path} -> ${response.status}`);
    }
    assert.deepEqual(running.runs, []);
    const created = await fetch(running.base + "/api/v1/exams", { method: "POST", body: JSON.stringify({ code: "Q", title: "Queued" }),
      headers: { ...json, cookie: `pp_session=${f.session.raw}`, "x-csrf-token": f.session.csrf } });
    assert.equal(created.status, 201);
    const forged = await fetch(running.base + "/api/v1/enroll", { method: "POST", headers: json, body: JSON.stringify({ token: "x", fingerprint: "y" }) });
    assert.equal(forged.status, 401);
    assert.deepEqual(running.runs, ["normal"], "unknown enrollment tokens never enter the queue");
    // Admission must recognise real tokens (guards against token hashing drifting from the store).
    const enrollment = [...f.store.enrollments.values()][0];
    f.store.sessions.get(f.device.session_id)!.desired = "READY";
    const token = f.store.issueToken(f.ctx, enrollment.id).token;
    const enroll = await fetch(running.base + "/api/v1/enroll", { method: "POST", headers: json, body: JSON.stringify({ token, fingerprint: "y" }) });
    assert.equal(enroll.status, 200);
    const dev = await fetch(running.base + "/api/v1/auth/dev-login", { method: "POST", headers: { ...json, "x-dev-login-secret": "phase0-durability-dev-secret" }, body: "{}" });
    assert.equal(dev.status, 200);
    assert.deepEqual(running.runs, ["normal", "credential", "public"], "enrollment uses the reserved credential lane; only dev login uses the capped public lane");
  } finally { await running.close(); }
});

test("event history stays bounded while dedup and cursors keep working", () => {
  const f = fixture(300);
  const ids = f.devices.map((d) => d.session_id);
  const hash = (n: number) => n.toString(16).padStart(64, "0");
  const perSession = 100;
  for (let seq = 1; seq <= perSession; seq++) {
    for (const sid of ids) f.store.ingestEvent(sid, seq, `${sid}:${seq}`, hash(seq), { event_type: seq % 10 ? "METRICS" : "FACE_ABSENT" });
  }
  const s = f.store;
  assert.equal(s.eventsIngested, 300 * perSession);
  assert.ok(s.events.length <= RETENTION.eventsHigh, `events ${s.events.length}`);
  assert.ok(s.rawOutbox.length <= RETENTION.rawOutbox * 1.25 + 1);
  assert.ok(s.shadows.length <= RETENTION.shadows * 1.25 + 1);
  assert.ok(s.examStream.length <= 20_000);
  const sid = ids[0];
  assert.equal(s.cursors.get(sid), perSession);
  // Trimmed (old) and retained (recent) duplicates are both acknowledged, not re-stored.
  assert.equal(s.recentEvents(sid, 1000).some((e) => e.seq === 1), false, "oldest rows left memory");
  assert.deepEqual(s.ingestEvent(sid, 1, `${sid}:1`, hash(1), { event_type: "METRICS" }), { duplicate: true, acked_through: perSession });
  assert.deepEqual(s.ingestEvent(sid, perSession, "other-batch", hash(perSession), { event_type: "METRICS" }), { duplicate: true, acked_through: perSession });
  assert.throws(() => s.ingestEvent(sid, perSession, "x", hash(999), { event_type: "METRICS" }), (e: ApiError) => e.code === "HASH_MISMATCH");
  assert.throws(() => s.ingestEvent(sid, perSession + 1, `${sid}:${perSession}`, hash(1), { event_type: "METRICS" }), (e: ApiError) => e.code === "CONFLICT");
  assert.throws(() => s.ingestEvent(sid, perSession + RETENTION.maxSeqAhead + 1, "far", hash(1), { event_type: "METRICS" }), (e: ApiError) => e.code === "SEQ_GAP");
  assert.throws(() => s.ingestEvent(sid, perSession + 1, "big", hash(1), { event_type: "METRICS", blob: "x".repeat(RETENTION.eventPayloadBytes) }), (e: ApiError) => e.status === 413);
  // Out-of-order arrival still advances the cursor once the gap closes.
  s.ingestEvent(sid, perSession + 2, "gap-2", hash(2), { event_type: "METRICS" });
  assert.equal(s.cursors.get(sid), perSession);
  s.ingestEvent(sid, perSession + 1, "gap-1", hash(1), { event_type: "METRICS" });
  assert.equal(s.cursors.get(sid), perSession + 2);
  assert.deepEqual(s.cameraSummary(sid), { absence: perSession / 10, multipleFaces: 0, unavailable: 0 }, "review totals survive trimming");
  assert.equal(s.recentEvents(sid, 50).length, 50);
});

test("settled commands and expired staff sessions are pruned; pending commands are kept", () => {
  const f = fixture();
  const sid = f.device.session_id;
  const warn = f.store.acceptCommand(f.ctx, sid, "WARN", "w1", {});
  f.store.commandResult(sid, warn.id, true, "READY");
  const pending = f.store.acceptCommand(f.ctx, sid, "WARN", "w2", {});
  warn.createdAt = pending.createdAt = Date.now() - 2 * RETENTION.settledCommandMs;
  assert.equal(f.store.maintenanceDue(), true);
  assert.equal(f.store.pruneSettledCommands(), 1);
  assert.equal(f.store.commands.has(warn.id), false);
  assert.equal(f.store.pendingCommands(sid)[0]?.id, pending.id);
  const old = f.store.createStaffSession(f.ctx.orgId, f.ctx.userId);
  f.store.staffSessions.get(old.id)!.expires = Date.now() - 1;
  assert.equal(f.store.pruneStaffSessions(), 1);
  assert.equal(f.store.lookupStaff(old.raw), null);
  assert.ok(f.store.lookupStaff(f.session.raw), "live sessions stay");
});

test("evidence quota is per organisation, bounded globally and warns at 80%", () => {
  const store = new Store();
  const warnings: string[] = [];
  const quota = new EvidenceQuota(store, 1000, 1500, ({ orgId }) => warnings.push(orgId));
  const add = (orgId: string, bytes: number) => {
    quota.check(orgId, bytes);
    const id = `${orgId}-${store.media.size}`;
    store.media.set(id, { id, orgId, sessionId: "s", key: id, type: "image/jpeg", bytes, sha256: "", status: "verified", attempts: 0 });
    quota.add(orgId, bytes);
  };
  add("a", 700);
  assert.deepEqual(warnings, []);
  add("a", 100); // 856 bytes with envelopes: above 80%
  assert.deepEqual(warnings, ["a"]);
  assert.throws(() => quota.check("a", 200), /organisation/);
  add("b", 500); // another organisation still has room
  assert.throws(() => quota.check("b", 300), /quota reached$/, "global upper bound");
  assert.equal(quota.used("b"), 528);
});

test("thumbnail cache is an LRU bounded by bytes and entries", () => {
  const cache = new ThumbnailCache(100, 3);
  for (const id of ["a", "b", "c"]) cache.set(id, Buffer.alloc(30));
  assert.ok(cache.get("a"));
  cache.set("d", Buffer.alloc(30)); // evicts b (least recently used)
  assert.equal(cache.get("b"), undefined);
  assert.ok(cache.get("a") && cache.get("c") && cache.get("d"));
  cache.set("e", Buffer.alloc(60));
  assert.ok(cache.totalBytes <= 100 && cache.size <= 3);
});

function listen(server: http.Server) {
  return new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`ws://127.0.0.1:${(server.address() as { port: number }).port}`)));
}

test("heartbeats stay ephemeral; oversized events are rejected; commands are pushed on enqueue", async () => {
  const f = fixture();
  let mutations = 0;
  const server = startGateway(f.store, { listen: false, mutate: async (work) => { mutations++; return work(); } });
  const ws = new WebSocket(await listen(server));
  try {
    await new Promise((r) => ws.once("open", r));
    const inbox: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (d) => { inbox.push(JSON.parse(String(d))); waiters.splice(0).forEach((w) => w()); });
    const next = async (type: string) => {
      for (;;) {
        const index = inbox.findIndex((m) => m.type === type || m.type === "nack");
        if (index >= 0) return inbox.splice(index, 1)[0];
        await new Promise<void>((r) => waiters.push(r));
      }
    };
    ws.send(JSON.stringify({ v: 1, type: "hello" }));
    await next("hello-ok");
    const d = f.device;
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: { session_id: d.session_id, device_credential_id: d.device_credential_id, refresh_token: d.refresh_token } }));
    assert.equal((await next("resumed")).type, "resumed");
    const afterResume = mutations;
    for (let i = 0; i < 5; i++) {
      ws.send(JSON.stringify({ v: 1, type: "heartbeat" }));
      assert.equal((await next("heartbeat-ok")).type, "heartbeat-ok");
    }
    assert.equal(mutations, afterResume, "heartbeats must not enter the checkpoint queue");
    assert.equal(f.store.presence.get(d.session_id)?.online, true);
    ws.send(JSON.stringify({ v: 1, type: "event", seq_no: 1, batch_id: "big", payload_hash: "a".repeat(64), payload: { event_type: "METRICS", blob: "x".repeat(20_000) } }));
    const nack = await next("ack");
    assert.equal(nack.type, "nack");
    assert.equal((nack.payload as { code: string }).code, "SCHEMA_REJECT");
    assert.equal(mutations, afterResume, "rejected events never reach the queue");
    // Default poll is 500 ms; an enqueue wakes delivery immediately.
    const started = Date.now();
    f.store.acceptCommand(f.ctx, d.session_id, "WARN", "push", { message: "hi" });
    const command = await next("command");
    assert.equal(command.type, "command");
    assert.ok(Date.now() - started < 400, "command delivered without waiting for the poll");
  } finally {
    ws.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("idle worker ticks do not checkpoint; due work does", async () => {
  const f = fixture();
  let mutations = 0;
  assert.equal(tickDue(f.store), false);
  const worker = startWorker(f.store, { listen: false, mutate: async (work) => { mutations++; return work(); } });
  try {
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(mutations, 0);
    assert.equal(worker.isReady(), true, "idle ticks still count as healthy");
    f.store.presence.set(f.device.session_id, { online: true, ts: Date.now() - 60_000 });
    f.store.sessions.get(f.device.session_id)!.connectivity = "online";
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(mutations, 1);
    assert.equal(f.store.sessions.get(f.device.session_id)!.connectivity, "offline");
  } finally { worker.close(); }
});
