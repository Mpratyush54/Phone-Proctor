// Incremental checkpoint on PostgreSQL (#91): kill -9 at any point leaves a complete checkpoint that
// holds every acknowledged write; restore is exact; legacy checkpoints migrate; key rotation re-seals.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { Store } from "../src/store.js";
import { captureStore, DurableStore, openState, sealState, serializeStore } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { Keyring } from "../src/keyring.js";

const url = process.env.TEST_DATABASE_URL;
const SECRET = "test-encryption-key";
const here = path.dirname(fileURLToPath(import.meta.url));

async function admin<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
}
/** Start the next suite from an empty checkpoint (the rows without a manifest are ignored and replaced). */
const reset = () => admin((client) => client.query("DELETE FROM control_checkpoint"));

/** Run the writer until it dies (it kills itself at `point`, or we kill it after `killAfterMs`). */
function crashRun(point: string, hits: number, killAfterMs?: number): Promise<{ acked: number; ready: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(here, "helpers", "checkpoint-crash-child.ts"), url!, point, String(hits)],
      { cwd: path.resolve(here, ".."), env: { ...process.env, CHECKPOINT_VERIFY: "0", DATABASE_URL: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let acked = 0, ready = -1, out = "", err = "";
    let timer: NodeJS.Timeout | undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const lines = out.split("\n");
      out = lines.pop()!;
      for (const line of lines) {
        const [word, value] = line.split(" ");
        if (word === "ack") acked = Math.max(acked, Number(value));
        if (word === "ready") {
          ready = Number(value);
          if (killAfterMs !== undefined) timer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    const guard = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("crash child did not die: " + err)); }, 60_000);
    child.on("exit", (code) => {
      clearTimeout(guard);
      if (timer) clearTimeout(timer);
      if (ready < 0) return reject(new Error(`crash child failed to start (${code}): ${err}`));
      resolve({ acked, ready });
    });
  });
}

/** The writer's invariants: one consistent write count across a map, an array window, a key window and a row. */
function invariants(store: Store) {
  const n = store.cursors.get("crash") ?? 0;
  const outbox = store.rawOutbox.map((row) => row.eventId);
  if (n) {
    assert.equal(outbox.at(-1), n, "the outbox ends at the write count");
    outbox.forEach((id, i) => assert.equal(id, n - outbox.length + 1 + i, "the outbox is contiguous"));
    assert.equal(store.orgs.get("crash-org")?.name, `n${n}`);
  }
  const keys = [...store.streamCursors.keys()].filter((key) => key.startsWith("crash-"));
  const window: string[] = [];
  for (let j = Math.max(1, n - 19); j <= n; j++) window.push(`crash-${j}`);
  assert.deepEqual(keys.sort(), window.sort(), "the key window matches the write count");
  return n;
}

test("PostgreSQL: kill -9 at any point of a commit keeps every acknowledged write and a complete checkpoint", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  await reset();
  t.after(reset);
  const previous = process.env.CHECKPOINT_VERIFY;
  process.env.CHECKPOINT_VERIFY = "1";
  t.after(() => { process.env.CHECKPOINT_VERIFY = previous; });
  // Fault points inside the commit (rows written but no manifest; everything written but no COMMIT),
  // then kills from outside at random moments (inside jobs, between statements, after COMMIT).
  const runs: Array<[string, number, number?]> = [
    ["after-rows", 1], ["before-commit", 1], ["after-rows", 4], ["before-commit", 6],
    ["none", 0, 150], ["none", 0, 400], ["none", 0, 50], ["none", 0, 700], ["after-rows", 9], ["none", 0, 250],
  ];
  let last = 0;
  for (const [point, hits, killAfter] of runs) {
    const { acked, ready } = await crashRun(point, hits, killAfter);
    assert.equal(ready, last, "the writer restarted from the last restored count");
    const store = new Store("test-pepper");
    const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 0 });
    await durable.initialize();
    try {
      const n = invariants(store);
      assert.ok(n >= acked, `${point}/${killAfter}: write ${acked} was acknowledged but the checkpoint holds ${n}`);
      assert.ok(n >= last, "nothing committed earlier was lost");
      // The restored owner writes on (and its rows must reassemble exactly: CHECKPOINT_VERIFY).
      await durable.run(() => { store.legalHold.add(`after-${point}-${n}`); });
      assert.equal(durable.stats.verifyFailures, 0);
      last = n;
    } finally { await durable.close(); }
  }
  assert.ok(last > 0, "the writer made progress");
});

test("PostgreSQL: incremental restore is exact, a legacy checkpoint migrates and a key rotation re-seals every row", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  await reset();
  t.after(reset);
  const previous = process.env.CHECKPOINT_VERIFY;
  process.env.CHECKPOINT_VERIFY = "1";
  t.after(() => { process.env.CHECKPOINT_VERIFY = previous; });
  const open = async (keys: Keyring | string = SECRET) => {
    const store = new Store("test-pepper");
    const durable = new DurableStore(store, url, keys, { groupCommitMs: 0 });
    await durable.initialize();
    return { store, durable };
  };
  const first = await open();
  const { store, durable } = first;
  assert.equal(durable.stats.fullWrites, 1, "an empty database starts with a full write");
  let org = "";
  await durable.run(() => {
    const seeded = store.seedDev();
    org = store.createOrg("Incremental", "incremental").id;
    for (let i = 0; i < 700; i++) store.examStream.push({ examId: "e", seq: i, payload: { i } });
    store.legalHold.add("hold-1");
    store.privacy.policies = { [seeded.orgId]: { days: 30 } } as never;
  });
  const rowsBefore = durable.stats.rows;
  await durable.run(() => { store.orgs.get(org)!.name = "renamed"; });
  assert.ok(durable.stats.rows - rowsBefore <= 2, "one renamed org rewrites its own row (and at most the audit tail)");
  await durable.run(() => { store.examStream.splice(0, 300); store.orgs.delete(org); store.orgs.set(org, { id: org, name: "moved", slug: "m" }); });
  assert.equal(durable.stats.verifyFailures, 0);
  await durable.close();
  const expected = serializeStore(store);

  const second = await open();
  try {
    assert.equal(serializeStore(second.store), expected, "restored exactly, map order included");
    assert.equal(second.durable.stats.fullWrites, 0, "a current checkpoint is not rewritten");
  } finally { await second.durable.close(); }

  // A legacy whole-store checkpoint (before #91) is restored, then rewritten as rows.
  const legacy = new Store("test-pepper");
  legacy.seedDev();
  legacy.createOrg("Legacy", "legacy");
  await admin(async (client) => {
    await client.query("DELETE FROM control_state");
    await client.query("UPDATE control_checkpoint SET body = $1 WHERE id = 1", [sealState(captureStore(legacy), SECRET)]);
  });
  const third = await open();
  try {
    assert.ok([...third.store.orgs.values()].some((row) => row.slug === "legacy"));
    assert.equal(third.durable.stats.fullWrites, 1);
    const header = await admin((client) => client.query("SELECT body FROM control_checkpoint WHERE id = 1"));
    assert.equal((openState(header.rows[0].body, SECRET) as { $format?: string }).$format, "pp-incremental-1");
    assert.equal(third.durable.stats.verifyFailures, 0);
  } finally { await third.durable.close(); }
  const migrated = serializeStore(third.store);

  // Rotation: a dedicated checkpoint key, the old one still accepted as previous.
  const rotated = Keyring.fromEnv({ SESSION_SECRET: SECRET, CHECKPOINT_KEY: "dedicated-checkpoint-key-for-91-0123456789", CHECKPOINT_KEY_PREVIOUS: SECRET });
  const fourth = await open(rotated);
  try {
    assert.equal(fourth.durable.stats.fullWrites, 1, "rows sealed with the previous key are re-sealed");
    assert.equal(serializeStore(fourth.store), migrated);
  } finally { await fourth.durable.close(); }
  const ids = await admin((client) => client.query("SELECT DISTINCT split_part(body, '.', 2) AS id FROM control_state"));
  assert.deepEqual(ids.rows.map((row) => row.id), [rotated.current("checkpoint").id]);
  // Without the previous key everything still opens: nothing is left under the old key.
  const fifth = await open(Keyring.fromEnv({ SESSION_SECRET: SECRET, CHECKPOINT_KEY: "dedicated-checkpoint-key-for-91-0123456789" }));
  try { assert.equal(serializeStore(fifth.store), migrated); } finally { await fifth.durable.close(); }
});

test("PostgreSQL: a batch whose checkpoint write fails undoes every job of the batch, newest first", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  await reset();
  t.after(reset);
  let failManifest = false;
  const client = () => {
    const connection = new pg.Client({ connectionString: url });
    const query = connection.query.bind(connection) as (...args: unknown[]) => Promise<unknown>;
    (connection as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => {
      if (failManifest && typeof text === "string" && text.includes("INSERT INTO control_checkpoint")) {
        failManifest = false;
        return Promise.reject(new Error("simulated checkpoint write failure"));
      }
      return query(text, ...rest);
    };
    return connection;
  };
  const store = new Store("test-pepper");
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 100, client });
  await durable.initialize();
  try {
    const org = await durable.run(() => {
      store.seedDev();
      for (let i = 0; i < 300; i++) store.rawOutbox.push({ eventId: i, offset: i, payload: { i } });
      return store.createOrg("Batch", "batch").id;
    });
    const before = serializeStore(store);
    failManifest = true;
    const results = await Promise.allSettled([
      durable.run(() => { store.orgs.get(org)!.name = "first"; store.rawOutbox.splice(0, 200); }),
      durable.run(() => { store.orgs.get(org)!.name = "second"; store.orgs.delete(org); store.legalHold.add("x"); }),
      durable.run(() => { store.rawOutbox = store.rawOutbox.filter((row) => row.eventId % 2 === 0); store.eventsIngested += 3; }),
    ]);
    assert.deepEqual(results.map((result) => result.status), ["rejected", "rejected", "rejected"]);
    assert.equal(serializeStore(store), before, "memory is back at the start of the batch");
    await durable.run(() => { store.orgs.get(org)!.slug = "after"; });
    await durable.close();
    const reopened = new Store("test-pepper");
    const again = new DurableStore(reopened, url, SECRET);
    await again.initialize();
    try {
      assert.equal(reopened.orgs.get(org)?.name, "Batch");
      assert.equal(reopened.orgs.get(org)?.slug, "after");
      assert.equal(reopened.rawOutbox.length, 300);
    } finally { await again.close(); }
  } finally { await durable.close(); }
});

test("PostgreSQL: CHECKPOINT_VERIFY reports a change made through a reference kept from outside the write", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  await reset();
  t.after(reset);
  const previous = process.env.CHECKPOINT_VERIFY;
  process.env.CHECKPOINT_VERIFY = "1";
  t.after(() => { process.env.CHECKPOINT_VERIFY = previous; });
  const store = new Store("test-pepper");
  const durable = new DurableStore(store, url, SECRET, { groupCommitMs: 0 });
  await durable.initialize();
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    const id = await durable.run(() => store.createOrg("Stale", "stale").id);
    const stale = await durable.read(() => store.orgs.get(id)!);
    await durable.run(() => { stale.name = "changed behind the tracker"; });
    assert.equal(durable.stats.verifyFailures, 1, "the untracked change is detected");
    assert.match(String(errors[0]), /CHECKPOINT-VERIFY-MISMATCH \(commit\): orgs/);
  } finally {
    console.error = original;
    await durable.close();
  }
  await delay(0);
});
