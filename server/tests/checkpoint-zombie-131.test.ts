// #131: a write job cut off at its deadline must not keep changing state after its rollback. Its
// handler keeps the queue until it finishes (and everything it does is rolled back with its job), a
// handler that does not finish within the grace fails its batch and stops the instance, and code
// still running in a settled job's context can neither query nor change tracked state.
// Needs TEST_DATABASE_URL (a disposable database).
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import http from "node:http";
import { once } from "node:events";
import express from "express";
import pg from "pg";
import { Store } from "../src/store.js";
import { checkpointMiddleware, DurableStore } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { mutationContext } from "../src/db/context.js";
import { enqueuePersist } from "../src/db/persist.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t: TestContext, options: { onFatal?: (error: Error) => void; groupCommitMs?: number } = {}) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) { t.skip("Set TEST_DATABASE_URL to a disposable database"); return undefined; }
  await runMigrations(url);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query("DELETE FROM control_checkpoint"); await admin.query("DELETE FROM control_state");
  await admin.query("CREATE TABLE IF NOT EXISTS zz_zombie_131 (v text)"); await admin.query("DELETE FROM zz_zombie_131");
  const store = new Store("p");
  const durable = new DurableStore(store, url, "s", { groupCommitMs: options.groupCommitMs ?? 0, watchdogMs: 0, reconnectMs: 0,
    ...(options.onFatal ? { onFatal: options.onFatal } : {}) });
  await durable.initialize();
  let orgId = "";
  await durable.run(() => { orgId = store.seedDev().orgId; });
  const originalName = store.orgs.get(orgId)!.name;
  const zombieRows = async () => (await admin.query("SELECT count(*)::int AS n FROM zz_zombie_131")).rows[0].n as number;
  const restoredName = async () => {
    const fresh = new Store("p");
    const again = new DurableStore(fresh, url, "s", { groupCommitMs: 0, watchdogMs: 0 });
    await again.initialize();
    const name = fresh.orgs.get(orgId)!.name;
    await again.close();
    return name;
  };
  const serve = async (app: express.Express) => {
    const server = http.createServer(app); server.listen(0, "127.0.0.1"); await once(server, "listening");
    return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  };
  // Leave no checkpoint sealed with this test's secret behind for the next test file.
  const done = async () => {
    await admin.query("DROP TABLE IF EXISTS zz_zombie_131");
    await admin.query("DELETE FROM control_checkpoint"); await admin.query("DELETE FROM control_state");
    await admin.end();
  };
  return { url, store, durable, orgId, originalName, zombieRows, restoredName, serve, done };
}

test("#131 a request slower than its deadline is rolled back whole: no later memory or SQL escapes", async (t) => {
  process.env.CHECKPOINT_VERIFY = "1";
  const f = await fixture(t);
  if (!f) return;
  const { store, durable, orgId } = f;
  const app = express();
  app.use(checkpointMiddleware(durable, undefined, { timeoutMs: 100, graceMs: 2_000 }));
  app.post("/api/slow", async (_req, res) => {
    const org = store.orgs.get(orgId)!;            // taken inside the job
    org.name = "before-timeout";
    await delay(300);                              // slower than the deadline
    org.name = "after-timeout";                    // after the caller was cut off
    store.legalHold.add("zombie-hold");
    await mutationContext.getStore()!.client.query("INSERT INTO zz_zombie_131 VALUES ('zombie')");
    res.json({ ok: true });
  });
  const { server, base } = await f.serve(app);
  try {
    const started = Date.now();
    const reply = fetch(`${base}/api/slow`, { method: "POST" }).then((r) => r.status, () => "reset");
    await delay(200);
    // Unrelated writes queue behind the cancelled request and run after it was rolled back.
    const other = durable.run(async () => { store.legalHold.add("x"); await delay(50); });
    assert.equal(await reply, "reset", "the caller is cut off at the deadline");
    assert.ok(Date.now() - started < 250, "the reset is not delayed by the grace");
    await other;
    await durable.run(() => { store.legalHold.add("y"); });
    assert.equal(await f.zombieRows(), 0, "SQL of the rolled-back request must not commit");
    assert.equal(store.orgs.get(orgId)!.name, f.originalName, "memory of the rolled-back request must not change");
    assert.equal(store.legalHold.has("zombie-hold"), false);
    assert.deepEqual([...store.legalHold].sort(), ["x", "y"]);
    assert.equal(durable.stats.verifyFailures, 0);
  } finally {
    await durable.close(); server.closeAllConnections(); server.close();
  }
  assert.equal(await f.restoredName(), f.originalName);
  await f.done();
});

test("#131 a request that never finishes fails its batch and stops the instance; its late writes are refused", async (t) => {
  process.env.CHECKPOINT_VERIFY = "1";
  const fatal: Error[] = [];
  const f = await fixture(t, { onFatal: (error) => fatal.push(error), groupCommitMs: 200 });
  if (!f) return;
  const { store, durable } = f;
  const late: string[] = [];
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => { release = resolve; });
  const app = express();
  app.use(checkpointMiddleware(durable, undefined, { timeoutMs: 100, graceMs: 100 }));
  app.post("/api/stuck", async (_req, res) => {
    const context = mutationContext.getStore()!;
    store.legalHold.add("stuck-before");
    await stuck;                                    // released long after the job was given up
    try { store.legalHold.add("stuck-after"); late.push("memory accepted"); } catch (error) { late.push((error as { code?: string }).code ?? "?"); }
    try { await context.client.query("INSERT INTO zz_zombie_131 VALUES ('late')"); late.push("sql accepted"); } catch (error) { late.push((error as { code?: string }).code ?? "?"); }
    try { enqueuePersist(async () => undefined); late.push("persist accepted"); } catch (error) { late.push((error as { code?: string }).code ?? "?"); }
    res.json({ ok: true });
  });
  const { server, base } = await f.serve(app);
  try {
    // A quick write and the stuck request share one batch (group commit): the batch fails as a whole.
    const quick = durable.run(() => { store.legalHold.add("same-batch"); return "quick"; });
    const reply = fetch(`${base}/api/stuck`, { method: "POST" }).then((r) => r.status, () => "reset");
    await assert.rejects(quick, /did not finish/);
    assert.equal(await reply, "reset");
    assert.equal(fatal.length, 1, "the instance stops (restart from the last commit)");
    assert.match(fatal[0].message, /did not finish/);
    assert.equal(durable.available, false);
    await assert.rejects(durable.run(() => undefined), /restart required/);
    assert.equal(store.legalHold.has("same-batch"), false, "the batch was rolled back in memory");
    assert.equal(store.legalHold.has("stuck-before"), false);
    release();
    await delay(50);
    assert.deepEqual(late, ["JOB_SETTLED", "JOB_SETTLED", "JOB_SETTLED"], "late memory, SQL and persist writes are refused");
    assert.equal(store.legalHold.has("stuck-after"), false);
    assert.equal(await f.zombieRows(), 0);
  } finally {
    release();
    await durable.close(); server.closeAllConnections(); server.close();
  }
  await f.done();
});

test("#131 a callback left behind by a finished job cannot change state or query afterwards", async (t) => {
  process.env.CHECKPOINT_VERIFY = "1";
  const f = await fixture(t);
  if (!f) return;
  const { store, durable } = f;
  const outcomes: string[] = [];
  let leftover!: Promise<void>;
  try {
    await durable.run(() => {
      const context = mutationContext.getStore()!;
      store.legalHold.add("committed");
      leftover = (async () => {
        await delay(30);
        try { store.legalHold.add("leftover"); outcomes.push("memory accepted"); } catch (error) { outcomes.push((error as { code?: string }).code ?? "?"); }
        try { await context.client.query("INSERT INTO zz_zombie_131 VALUES ('leftover')"); outcomes.push("sql accepted"); } catch (error) { outcomes.push((error as { code?: string }).code ?? "?"); }
        // A read from the leftover context waits for the open batch: it never sees uncommitted state.
        outcomes.push(await durable.read(() => store.legalHold.has("next") ? "read after commit" : "read uncommitted"));
      })();
    });
    // The next job is open while the leftover runs: nothing may land in it.
    await durable.run(async () => { await delay(80); store.legalHold.add("next"); });
    await leftover;
    assert.deepEqual(outcomes, ["JOB_SETTLED", "JOB_SETTLED", "read after commit"]);
    assert.deepEqual([...store.legalHold].sort(), ["committed", "next"]);
    assert.equal(await f.zombieRows(), 0);
    // Writes outside any job's context (a timer, the worker tick) still work as before.
    await new Promise<void>((resolve) => setImmediate(() => { mutationContext.exit(() => store.streamCursors.set("outside", 1)); resolve(); }));
    await durable.run(() => undefined);
    assert.equal(store.streamCursors.get("outside"), 1);
    assert.equal(durable.stats.verifyFailures, 0);
  } finally {
    await durable.close();
  }
  await f.done();
});

test("#131 a failed job that touched other fields keeps the event index warm", async (t) => {
  const f = await fixture(t);
  if (!f) return;
  const { store, durable } = f;
  try {
    await durable.run(() => { store.pendingEventCount(); });
    const ix = () => (store as unknown as { ix: { events?: unknown } }).ix.events;
    const built = ix();
    assert.ok(built);
    await assert.rejects(durable.run(() => { store.legalHold.add("x"); throw new Error("boom"); }), /boom/);
    assert.equal(ix(), built, "only the indexes over touched fields are dropped");
    await assert.rejects(durable.run(() => { store.events.push({ sessionId: "s", seq: 1, batchId: "b", hash: "h", payload: {}, orgId: "o" } as never); throw new Error("boom"); }), /boom/);
    assert.equal(ix(), undefined, "a job that touched the event log drops its index");
  } finally {
    await durable.close();
  }
  await f.done();
});
