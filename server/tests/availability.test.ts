// Availability (#117): group commit isolation, queue shedding, PostgreSQL loss and hot standby.
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../src/store.js";
import { captureStore, checkpointMiddleware, DurableStore, restoreStore, serializeStore } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { enqueuePersist } from "../src/db/persist.js";
import { startWorker } from "../src/worker.js";
import type { ExamAttempt } from "../src/assessment.js";

const url = process.env.TEST_DATABASE_URL;
// The suites share one database: seal with the key the other suites use.
const SECRET = "test-encryption-key";

async function admin<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
}

/** The backend that holds the control-plane advisory lock (the owner's connection). */
const ownerPid = () => admin(async (client) => {
  // Advisory locks are per database and other servers share this PostgreSQL: only this test database.
  const { rows } = await client.query(`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 190749 AND objid = 1 AND objsubid = 2 AND granted
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
  return rows[0]?.pid as number | undefined;
});
/** Terminate one backend, and only if it is connected to this test database (never another server's connection). */
const terminate = (pid: number) => admin(async (client) => {
  const { rows } = await client.query("SELECT pg_terminate_backend(pid) AS done FROM pg_stat_activity WHERE pid = $1 AND datname = current_database()", [pid]);
  assert.equal(rows[0]?.done, true, `backend ${pid} is not a connection to this test database`);
});

async function until(check: () => boolean | Promise<boolean>, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("restoreStore lists checkpoint keys without cloning the whole store", () => {
  const store = new Store("pepper");
  store.seedDev();
  const state = JSON.parse(serializeStore(store));
  const original = globalThis.structuredClone;
  const whole: unknown[] = [];
  globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
    if (value && typeof value === "object" && "orgs" in value && "sessions" in value) whole.push(value);
    return original(value, options);
  }) as typeof structuredClone;
  try {
    restoreStore(store, state, { owned: true });
    restoreStore(store, JSON.parse(serializeStore(store)));
  } finally { globalThis.structuredClone = original; }
  assert.equal(whole.length, 0, "no structuredClone of the full checkpoint state");
  assert.equal(store.orgs.size, 1);
  assert.deepEqual(JSON.parse(serializeStore(store)), JSON.parse(JSON.stringify(captureStore(store))), "serialize matches the sealed checkpoint form");
});

test("checkpoint middleware skips requests whose caller left and sheds requests that waited too long", async () => {
  const seen: Array<{ maxWaitMs?: number; cancelled?: () => boolean }> = [];
  const gate = {
    run: <T>(op: () => T | Promise<T>, _lane?: unknown, options?: { maxWaitMs?: number; cancelled?: () => boolean }) => {
      seen.push(options ?? {});
      return Promise.reject(Object.assign(new Error("shed"), { code: "OVERLOADED", retryAfterS: 3 })) as Promise<T>;
    },
    read: <T>(op: () => T) => Promise.resolve().then(op),
  };
  const headers: Record<string, string> = {};
  let status = 0;
  let body: unknown;
  const req = { path: "/api/v1/x", method: "POST", aborted: false, socket: { destroyed: false } } as never;
  const res = {
    end: () => undefined, once: () => undefined, writableFinished: false, destroyed: false, headersSent: false,
    removeHeader: () => undefined, setHeader: (name: string, value: string) => { headers[name] = value; },
    status(code: number) { status = code; return this; }, json(value: unknown) { body = value; return this; },
  } as never;
  checkpointMiddleware(gate, undefined, { queueWaitMs: 1234 })(req, res, () => undefined);
  await delay(10);
  assert.equal(seen[0].maxWaitMs, 1234);
  assert.equal(typeof seen[0].cancelled, "function");
  assert.equal(seen[0].cancelled!(), false);
  assert.equal(status, 503);
  assert.equal(headers["Retry-After"], "3");
  assert.equal((body as { code: string }).code, "OVERLOADED");
});

test("worker readiness does not depend on its tick waiting in the write queue", async () => {
  const store = new Store("pepper");
  let release!: () => void;
  let mutations = 0;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let fail = false;
  const worker = startWorker(store, { listen: false, available: () => true, pending: () => true,
    mutate: async <T>(work: () => T | Promise<T>) => {
      mutations += 1;
      if (mutations === 1) { await blocked; return work(); }
      if (fail) throw new Error("tick failed");
      return work();
    } });
  try {
    await until(() => mutations === 1, 3000, "the first tick");
    // The tick has waited in the queue far longer than the 5 s freshness window.
    await delay(6500);
    assert.equal(worker.isReady(), true, "a tick queued behind other writes is load, not a failure");
    release();
    await until(() => mutations >= 2, 3000, "the next tick");
    fail = true;
    await until(() => !worker.isReady(), 3000, "a failed tick to make the worker unready");
    fail = false;
    await until(() => worker.isReady(), 3000, "recovery after a successful tick");
  } finally { release(); worker.close(); }
});

test("PostgreSQL: group commit isolates a failing request and rewrites only the rows it changed", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  const store = new Store("test-pepper");
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 150 });
  await durable.initialize();
  try {
    const stamp = Date.now();
    const before = { batches: durable.stats.batches, rows: durable.stats.rows };
    // Three writes queued together: the middle one fails after changing memory and queueing SQL.
    const results = await Promise.allSettled([
      durable.run(() => store.createOrg("Group A", `group-a-${stamp}`).id),
      durable.run(() => {
        store.createOrg("Group B", `group-b-${stamp}`);
        store.audit.push({ orgId: "00000000-0000-0000-0000-000000000001", action: "group.b", payload: {} });
        enqueuePersist(async () => { throw new Error("simulated failure in B"); });
      }),
      durable.run(async () => { await delay(5); return store.createOrg("Group C", `group-c-${stamp}`).id; }),
    ]);
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "rejected");
    assert.match(String((results[1] as PromiseRejectedResult).reason), /simulated failure in B/);
    assert.equal(results[2].status, "fulfilled");
    assert.equal(durable.stats.batches - before.batches, 1, "the three writes shared one transaction");
    // No whole-store capture (#91): each job keeps an undo record of what it touched, and the
    // checkpoint rewrites only the rows of what the committed jobs changed (two orgs, the audit tail).
    const rows = durable.stats.rows - before.rows;
    assert.ok(rows >= 2 && rows <= 4, `rows rewritten: ${rows}`);
    const slugs = [...store.orgs.values()].map((org) => org.slug);
    assert.ok(slugs.includes(`group-a-${stamp}`) && slugs.includes(`group-c-${stamp}`));
    assert.ok(!slugs.includes(`group-b-${stamp}`), "the failed write is undone in memory");
    assert.ok(!store.audit.some((row) => row.action === "group.b"), "its audit row is undone too");
    const audited = await admin((client) => client.query("SELECT count(*)::int AS n FROM audit_action WHERE action = 'group.b'"));
    assert.equal(audited.rows[0].n, 0);
    // The single committed checkpoint holds exactly A and C.
    await durable.close();
    const restored = new Store("test-pepper");
    const reopened = new DurableStore(restored, url, SECRET);
    await reopened.initialize();
    try {
      const restoredSlugs = [...restored.orgs.values()].map((org) => org.slug);
      assert.ok(restoredSlugs.includes(`group-a-${stamp}`) && restoredSlugs.includes(`group-c-${stamp}`));
      assert.ok(!restoredSlugs.includes(`group-b-${stamp}`));
      assert.equal((results[0] as PromiseFulfilledResult<string>).value, restored.orgs.get((results[0] as PromiseFulfilledResult<string>).value)?.id);
    } finally { await reopened.close(); }
  } finally { await durable.close(); }
});

test("PostgreSQL: queued writes are shed after their wait limit and skipped when cancelled", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  const store = new Store("test-pepper");
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 0, maxBatch: 1 });
  await durable.initialize();
  try {
    let ran = 0;
    const slow = durable.run(async () => { await delay(300); });
    await delay(20);
    const shed = durable.run(() => { ran += 1; }, "normal", { maxWaitMs: 100 });
    const cancelled = durable.run(() => { ran += 1; }, "normal", { cancelled: () => true });
    const kept = durable.run(() => { ran += 10; return "kept"; }, "normal", { maxWaitMs: 5000 });
    await slow;
    await assert.rejects(shed, (error: { code?: string }) => error.code === "OVERLOADED");
    await assert.rejects(cancelled, (error: { code?: string }) => error.code === "CANCELLED");
    assert.equal(await kept, "kept");
    assert.equal(ran, 10, "shed and cancelled jobs never ran");
    assert.equal(durable.stats.shed, 1);
    assert.equal(durable.stats.cancelled, 1);
  } finally { await durable.close(); }
});

test("PostgreSQL: a terminated connection is re-established and the lock re-taken", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  const store = new Store("test-pepper");
  const fatal: Error[] = [];
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 0, watchdogMs: 200, reconnectMs: 10_000, onFatal: (error) => { fatal.push(error); } });
  await durable.initialize();
  try {
    await durable.run(() => store.createOrg("Before loss", `before-loss-${Date.now()}`));
    const pid = await ownerPid();
    assert.ok(pid, "the owner holds the advisory lock");
    await terminate(pid!);
    await until(() => durable.stats.reconnects >= 1 && durable.available, 8000, "reconnection");
    assert.equal(fatal.length, 0);
    assert.ok(durable.stats.reconnects >= 1);
    const after = await ownerPid();
    assert.ok(after && after !== pid, "the lock is held again on a new connection");
    const org = await durable.run(() => store.createOrg("After loss", `after-loss-${Date.now()}`));
    assert.ok(store.orgs.has(org.id));
  } finally { await durable.close(); }
});

test("PostgreSQL: losing the database for longer than the bound stops the instance", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  const store = new Store("test-pepper");
  const fatal: Error[] = [];
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 0, watchdogMs: 200, reconnectMs: 1500, onFatal: (error) => { fatal.push(error); } });
  await durable.initialize();
  // Another holder grabs the lock the moment the owner's backend dies: reconnecting cannot re-take it.
  const rival = new pg.Client({ connectionString: url });
  await rival.connect();
  try {
    const pid = await ownerPid();
    await terminate(pid!);
    await until(async () => (await rival.query("SELECT pg_try_advisory_lock(190749, 1) AS ok")).rows[0].ok, 3000, "the rival to take the lock");
    await until(() => fatal.length > 0, 6000, "the instance to give up");
    assert.match(fatal[0].message, /another control-plane instance|unavailable/);
    assert.equal(durable.available, false);
    await assert.rejects(durable.run(() => undefined));
  } finally {
    await rival.end();
    await durable.close();
  }
});

test("PostgreSQL: a STANDBY instance takes over when the owner dies, restores state and credits the outage", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  const primaryStore = new Store("test-pepper");
  const primaryFatal: Error[] = [];
  // reconnectMs 0: a crashed process does not come back, so the primary never retries.
  const primary = new DurableStore(primaryStore, url, SECRET, { groupCommitMs: 0, watchdogMs: 200, reconnectMs: 0, onFatal: (error) => { primaryFatal.push(error); } });
  await primary.initialize();
  const standbyStore = new Store("test-pepper");
  const standby = new DurableStore(standbyStore, url, SECRET, { groupCommitMs: 0, standbyPollMs: 200 });
  let tookOver = false;
  const waiting = standby.initialize({ standby: true }).then(() => { tookOver = true; });
  try {
    const seeded = await primary.run(() => {
      const { orgId, userId } = primaryStore.seedDev();
      const ctx = primaryStore.lookupStaff(primaryStore.createStaffSession(orgId, userId).raw)!;
      const exam = primaryStore.createExam(ctx, `STANDBY-${Date.now()}`, "Standby", { camera: true });
      primaryStore.importRoster(ctx, exam.id, [{ student_external_id: "standby-1", display_name: "Standby" }]);
      primaryStore.openExam(ctx, exam.id);
      const enrollment = [...primaryStore.enrollments.values()].find((row) => row.examId === exam.id)!;
      const laptop = primaryStore.redeemEnrollment(primaryStore.issueToken(ctx, enrollment.id).token, "standby-device");
      const now = Date.now();
      primaryStore.examAttempts.set(enrollment.id, { id: "00000000-0000-4000-8000-000000000117", enrollmentId: enrollment.id, sessionId: laptop.session_id,
        startedAt: now, deadline: now + 60 * 60_000, version: 0, answers: { 0: "kept across takeover" }, order: [0],
        signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: now - 60_000 });
      return { enrollmentId: enrollment.id, deadline: now + 60 * 60_000 };
    });
    await delay(700);
    assert.equal(tookOver, false, "the standby waits while the owner is alive");
    // The owner was last alive a minute ago (as if it hung, then died).
    await admin((client) => client.query("UPDATE control_checkpoint SET alive_at = now() - interval '60 seconds' WHERE id = 1"));
    const victim = (await ownerPid())!;
    await terminate(victim);
    await until(() => tookOver, 5000, "the standby to take over");
    await waiting;
    assert.ok(standby.available);
    const attempt = standbyStore.examAttempts.get(seeded.enrollmentId);
    assert.equal(attempt?.answers[0], "kept across takeover", "state restored from the checkpoint");
    // The outage since the last durable heartbeat is credited; the laptop (not yet reconnected
    // to the new owner) then holds the clock as device_offline.
    const outage = attempt?.adjustments?.find((row) => row.reason === "server_unavailable");
    assert.ok(outage && outage.creditedMs >= 59_000, `outage credited: ${JSON.stringify(attempt?.adjustments)}`);
    assert.equal(attempt?.deadline, seeded.deadline + outage!.creditedMs);
    assert.equal(attempt?.hold?.reason, "device_offline");
    await until(() => primaryFatal.length > 0, 3000, "the old owner to stop");
    // The new owner keeps writing.
    await standby.run(() => { standbyStore.createOrg("After takeover", `after-takeover-${Date.now()}`); });
  } finally {
    await primary.close();
    await standby.close();
    await waiting.catch(() => undefined);
  }
});

test("PostgreSQL: runtime STANDBY serves health while waiting, takes over, and reports liveness by the durable store", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const { startRuntime } = await import("../src/runtime.js");
  const net = await import("node:net");
  const port = async () => {
    const server = net.createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port: free } = server.address() as import("node:net").AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return free;
  };
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  Object.assign(process.env, { DATABASE_URL: url, NODE_ENV: "test", TOKEN_PEPPER: "test-pepper", SESSION_SECRET: "test-encryption-key",
    RETENTION_JOB_ENABLED: "false", LOG_LEVEL: "error" });
  const ports = async () => Object.assign(process.env, { API_PORT: String(await port()), GATEWAY_PORT: String(await port()), WORKER_PORT: String(await port()) });
  await ports();
  // Start from an empty checkpoint sealed with this runtime's key, and leave none behind for the next suite.
  const reset = () => admin((client) => client.query("DELETE FROM control_checkpoint"));
  await reset();
  t.after(reset);
  const fatal: Error[] = [];
  const active = await startRuntime({ onFatal: (error) => { fatal.push(error); } });
  await ports();
  const base = `http://127.0.0.1:${process.env.API_PORT}`;
  const standbyFatal: Error[] = [];
  let standby: Awaited<ReturnType<typeof startRuntime>> | undefined;
  const starting = startRuntime({ standby: true, onFatal: (error) => { standbyFatal.push(error); } }).then((runtime) => { standby = runtime; });
  const status = async (path: string) => (await fetch(base + path).catch(() => ({ status: 0 }))).status;
  try {
    await until(async () => await status("/health/live") === 200, 5000, "the standby to answer health checks");
    assert.equal(await status("/health/ready"), 503, "a waiting standby is not ready");
    assert.equal(await status("/api/v1/auth/config"), 503, "nor does it serve the API");
    await active.close();
    await until(() => !!standby, 8000, "the standby to take over");
    await starting;
    await until(async () => await status("/health/ready") === 200, 8000, "the new owner to become ready");
    // Lose PostgreSQL with the lock taken by someone else: liveness turns 503 and the instance gives up.
    const rival = new pg.Client({ connectionString: url });
    await rival.connect();
    try {
      await terminate((await ownerPid())!);
      await until(async () => (await rival.query("SELECT pg_try_advisory_lock(190749, 1) AS ok")).rows[0].ok, 3000, "the rival lock");
      await until(async () => await status("/health/live") === 503, 8000, "liveness to report the lost store");
      await until(() => standbyFatal.length > 0, 8000, "the fatal callback (process exit in production)");
    } finally { await rival.end(); }
    assert.equal(fatal.length, 0);
  } finally {
    await active.close().catch(() => undefined);
    await starting.catch(() => undefined);
    await standby?.close().catch(() => undefined);
  }
});

test("PostgreSQL: a stalled database with no restart credits the exam clock from the last good worker tick (#144 C3)", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  const store = new Store("test-pepper");
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 20 });
  await durable.initialize();
  const attempt = await durable.run(() => {
    const { orgId, userId } = store.seedDev();
    const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
    const exam = store.createExam(ctx, `STALL-${Date.now()}`, "Stall", { camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
    store.importRoster(ctx, exam.id, [{ student_external_id: "stall-1", display_name: "Stall" }]);
    store.openExam(ctx, exam.id);
    const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "stall-device");
    const session = store.sessions.get(laptop.session_id)!;
    Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
    const now = Date.now();
    const row: ExamAttempt = { id: "00000000-0000-4000-8000-000000000144", enrollmentId: enrollment.id, sessionId: session.id, startedAt: now,
      deadline: now + 3600_000, version: 0, answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {},
      lastAccruedAt: now };
    store.examAttempts.set(enrollment.id, row);
    return row;
  });
  const worker = startWorker(store, { listen: false, mutate: (work) => durable.run(work), inspect: (work) => durable.read(work),
    available: () => durable.available, alive: (at) => durable.beat(at) });
  const blocker = new pg.Client({ connectionString: url });
  await blocker.connect();
  try {
    await delay(2_500);
    const deadline0 = attempt.deadline;
    // The database stalls (no restart): every write waits on the checkpoint table.
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE control_checkpoint IN ACCESS EXCLUSIVE MODE");
    const stallStart = Date.now();
    // A candidate's save during the stall is not saved, while the exam clock keeps running.
    const save = durable.run(() => { attempt.version += 1; }, "normal", { maxWaitMs: 7_000 }).then(() => "saved", (error) => String(error?.code ?? error?.message));
    // Longer than the statement timeout (15 s): the save fails, and in-memory reads succeed again
    // while the database is still stalled, so only durable work may count as a good tick.
    await delay(28_000);
    await blocker.query("COMMIT");
    const stalled = Date.now() - stallStart;
    await save;
    await until(() => attempt.deadline > deadline0, 8_000, "the stall to be credited");
    const outage = attempt.adjustments?.find((row) => row.reason === "server_unavailable");
    assert.ok(outage, `credited as the server's outage: ${JSON.stringify(attempt.adjustments)}`);
    assert.ok(outage!.creditedMs >= stalled - 2_000, `credited ${outage!.creditedMs} ms for a ${stalled} ms stall`);
    assert.ok(outage!.from <= stallStart, "credited from the last good tick before the stall");
    assert.equal(attempt.deadline, deadline0 + outage!.creditedMs);
    assert.equal(attempt.hold, undefined, "the laptop stayed online: the clock runs again");
    // Credited once: the idle worker's ticks are reads again.
    await delay(1_500);
    const jobs = durable.stats.jobs;
    await delay(3_000);
    assert.ok(durable.stats.jobs - jobs <= 1, `the worker kept writing after the credit: ${durable.stats.jobs - jobs} jobs`);
    assert.equal(attempt.adjustments?.filter((row) => row.reason === "server_unavailable").length, 1, "the stall is credited once");
    // The credit is durable: a restart restores it.
    worker.close();
    await durable.close();
    const restored = new Store("test-pepper");
    const again = new DurableStore(restored, url, SECRET, { groupCommitMs: 0 });
    await again.initialize();
    try {
      const back = restored.examAttempts.get(attempt.enrollmentId)!;
      assert.ok(back.adjustments?.some((row) => row.reason === "server_unavailable" && row.creditedMs === outage!.creditedMs), "the credit was committed");
    } finally { await again.close(); }
  } finally {
    await blocker.end().catch(() => undefined);
    worker.close();
    await durable.close().catch(() => undefined);
  }
});

test("PostgreSQL: a stall whose first durable tick is due work is still credited, before any deadline in it is enforced (#147 item 1)", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  const store = new Store("test-pepper");
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 20 });
  await durable.initialize();
  const [a, b] = await durable.run(() => {
    const { orgId, userId } = store.seedDev();
    const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
    const exam = store.createExam(ctx, `STALLD-${Date.now()}`, "Stall", { camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
    store.importRoster(ctx, exam.id, [{ student_external_id: "stalld-1", display_name: "A" }, { student_external_id: "stalld-2", display_name: "B" }]);
    store.openExam(ctx, exam.id);
    const now = Date.now();
    return [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment, i) => {
      const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "stalld-device-" + i);
      const session = store.sessions.get(laptop.session_id)!;
      Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
      const row: ExamAttempt = { id: `00000000-0000-4000-8000-00000000147${i}`, enrollmentId: enrollment.id, sessionId: session.id, startedAt: now,
        deadline: now + 3600_000, version: 0, answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {},
        lastAccruedAt: now };
      store.examAttempts.set(enrollment.id, row);
      return row;
    });
  });
  const worker = startWorker(store, { listen: false, mutate: (work) => durable.run(work), inspect: (work) => durable.read(work),
    available: () => durable.available, alive: (at) => durable.beat(at) });
  const blocker = new pg.Client({ connectionString: url });
  await blocker.connect();
  try {
    await delay(2_500);
    const deadline0 = a.deadline;
    // Candidate B's time runs out at the start of the stall: from then on every worker tick is due work,
    // so the first durable success after the stall is a write tick, not the idle heartbeat.
    // Re-fetched inside the job (#153): a job changes rows it reads from the store, not a reference
    // an earlier job returned, or the checkpoint misses the change (CHECKPOINT-VERIFY-MISMATCH).
    await durable.run(() => { store.examAttempts.get(b.enrollmentId)!.deadline = Date.now() + 500; });
    const bDeadline0 = b.deadline;
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE control_checkpoint IN ACCESS EXCLUSIVE MODE");
    const stallStart = Date.now();
    await delay(25_000);
    await blocker.query("COMMIT");
    const stallEnd = Date.now();
    const stalled = stallEnd - stallStart;
    await until(() => a.deadline > deadline0, 8_000, "the stall to be credited to A");
    // The tick that ends the stall credits it up to when it ran; if its own write then waited out the
    // rest of the stall, the next tick credits that tail.
    await delay(2_000);
    const outages = (a.adjustments ?? []).filter((row) => row.reason === "server_unavailable");
    const credited = outages.reduce((sum, row) => sum + row.creditedMs, 0);
    assert.ok(outages.length >= 1 && outages.length <= 2, `credited as the server's outage: ${JSON.stringify(a.adjustments)}`);
    assert.ok(credited >= stalled - 2_000, `credited ${credited} ms for a ${stalled} ms stall: ${JSON.stringify(outages)}`);
    assert.ok(outages[0].from <= stallStart, "credited from the last good tick before the stall");
    assert.equal(a.deadline, deadline0 + credited);
    // B's deadline fell inside the stall: the stall is credited to B before its time limit is enforced.
    const bCredited = (b.adjustments ?? []).filter((row) => row.reason === "server_unavailable").reduce((sum, row) => sum + row.creditedMs, 0);
    assert.ok(bCredited > 0, `B's share of the stall was not credited: receipt ${JSON.stringify(b.receipt)}, adjustments ${JSON.stringify(b.adjustments)}`);
    assert.equal(b.deadline, bDeadline0 + bCredited);
    assert.ok(!b.receipt || b.receipt.at >= stallEnd, `B was auto-submitted (${b.receipt?.reason}) mid-stall`);
    // Credited once: no further credit once the stall is over.
    await delay(3_000);
    assert.equal((a.adjustments ?? []).filter((row) => row.reason === "server_unavailable").length, outages.length, "the stall is credited once");
  } finally {
    await blocker.end().catch(() => undefined);
    worker.close();
    await durable.close().catch(() => undefined);
  }
});
