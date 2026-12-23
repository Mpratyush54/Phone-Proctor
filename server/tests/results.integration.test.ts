import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import test from "node:test";
import express from "express";
import pg from "pg";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { DurableStore } from "../src/db/checkpoint.js";
import { auditEntryHash, auditGenesis } from "../src/integrity.js";
import { runMigrations } from "../src/db/migrate.js";
import { closePool } from "../src/db/pool.js";
import { flushPersist } from "../src/db/persist.js";
import { Keyring } from "../src/keyring.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { startedCandidate } from "./helpers/candidate.js";

const SECRET = "results-test-key";

async function serve(store: Store, durable: DurableStore) {
  const live = new LiveDesk(store);
  const app = express();
  app.use(express.json());
  app.use(durable.middleware());
  app.use(createApp(loadConfig({ NODE_ENV: "test", SESSION_SECRET: SECRET } as NodeJS.ProcessEnv), store, live, { mutate: (work) => durable.run(work) }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    base: `http://127.0.0.1:${address.port}/api/v1`,
    close: async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

test("PostgreSQL: marks and released results survive a restart and keep an append-only history", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  await runMigrations(url);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query("DELETE FROM control_checkpoint WHERE id = 1");
    const keyring = Keyring.fromSecret(SECRET, "results-pepper");
    const store = new Store("results-pepper", keyring);
    const durable = new DurableStore(store, url, keyring);
    await durable.initialize();
    const server = await serve(store, durable);
    let enrollmentId: string;
    try {
      // The helper names exams INT<n> by store size; other DB-backed tests already used the low
      // numbers in this shared database (exam code is unique per organisation), so start higher.
      const padding = Array.from({ length: 900 + Math.floor(Math.random() * 9000) }, (_, i) => `results-pad-${i}`);
      for (const id of padding) store.exams.set(id, { id, orgId: "pad", code: id, title: "", status: "DRAFT", version: 0 });
      const c = await startedCandidate(store, server.base, { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
        questions: [{ type: "written", prompt: "Explain.", points: 4, rubric: "Two ideas" }] });
      for (const id of padding) store.exams.delete(id);
      enrollmentId = c.enrollment.id;
      await durable.checkpointAll();
      await flushPersist();
      await c.answer(0, "My explanation");
      assert.equal((await c.candidate("submit", "POST", { version: store.examAttempts.get(c.enrollment.id)!.version })).status, 200);

      await durable.run(() => store.markStepUp(c.staff.raw));
      const markUrl = `${server.base}/exams/${c.exam.id}/results/${c.enrollment.id}/marks/0`;
      const put = (points: number, version: number) => fetch(markUrl, { method: "PUT", headers: c.staffHeaders, body: JSON.stringify({ points, comment: "ok", version }) });
      assert.equal((await put(2, 0)).status, 200);
      assert.equal((await put(3.5, 1)).status, 200);
      assert.equal((await put(1, 1)).status, 409, "stale version refused");
      const released = await fetch(`${server.base}/exams/${c.exam.id}/results/release`, { method: "POST", headers: c.staffHeaders, body: "{}" });
      assert.equal(released.status, 200, await released.clone().text());

      const rows = (await admin.query("SELECT version, points::float8 AS points, marker_id FROM answer_mark WHERE enrollment_id = $1 ORDER BY version", [c.enrollment.id])).rows;
      assert.deepEqual(rows.map((r) => [r.version, r.points]), [[1, 2], [2, 3.5]]);
      assert.equal(rows[0].marker_id, c.userId);
      const release = (await admin.query("SELECT points::float8 AS points, total::float8 AS total FROM result_release WHERE enrollment_id = $1", [c.enrollment.id])).rows;
      assert.deepEqual(release, [{ points: 3.5, total: 4 }]);
      await assert.rejects(admin.query("UPDATE answer_mark SET points = 4 WHERE enrollment_id = $1", [c.enrollment.id]), /append-only/);
      await assert.rejects(admin.query("DELETE FROM result_release WHERE enrollment_id = $1", [c.enrollment.id]), /append-only/);

      // Reopen (#113): the withdrawal is recorded with its reason, the audit chain holds, and a re-release adds a row.
      const reopened = await fetch(`${server.base}/exams/${c.exam.id}/results/${c.enrollment.id}/reopen`, { method: "POST", headers: c.staffHeaders,
        body: JSON.stringify({ reason: "Rubric applied incorrectly" }) });
      assert.equal(reopened.status, 200, await reopened.clone().text());
      const withdrawn = (await admin.query(`SELECT points::float8 AS points, total::float8 AS total, reason, withdrawn_by
        FROM result_withdrawal WHERE enrollment_id = $1`, [c.enrollment.id])).rows;
      assert.deepEqual(withdrawn, [{ points: 3.5, total: 4, reason: "Rubric applied incorrectly", withdrawn_by: c.userId }]);
      await assert.rejects(admin.query("DELETE FROM result_withdrawal WHERE enrollment_id = $1", [c.enrollment.id]), /append-only/);
      const audit = (await admin.query(`SELECT actor_id, action, payload, chain_seq, prev_hash, entry_hash FROM audit_action
        WHERE org_id = $1 AND action = 'result.reopened' AND payload->>'enrollmentId' = $2`, [c.orgId, c.enrollment.id])).rows;
      assert.equal(audit.length, 1);
      // #142: the access log holds the reason's fingerprint and no score; the text is on result_withdrawal.
      assert.equal(audit[0].payload.reason, undefined);
      assert.equal(audit[0].payload.reason_sha256, createHash("sha256").update("Rubric applied incorrectly", "utf8").digest("hex"));
      assert.deepEqual(Object.keys(audit[0].payload.release).sort(), ["at", "by"]);
      // The reopen entry is hash-chained: its hash covers its contents and links to the previous entry.
      // (Other DB tests share this organisation and deliberately tamper with older rows, so check this link only.)
      const row = audit[0];
      assert.equal(row.entry_hash, auditEntryHash({ orgId: c.orgId, seq: Number(row.chain_seq), actorId: row.actor_id, action: row.action, payload: row.payload, prevHash: row.prev_hash }));
      const previous = (await admin.query("SELECT entry_hash FROM audit_action WHERE org_id = $1 AND chain_seq = $2", [c.orgId, Number(row.chain_seq) - 1])).rows;
      assert.equal(row.prev_hash, previous[0]?.entry_hash ?? auditGenesis(c.orgId));
      assert.equal((await put(4, 2)).status, 200, "marks change again once reopened");
      const again = await fetch(`${server.base}/exams/${c.exam.id}/results/release`, { method: "POST", headers: c.staffHeaders, body: "{}" });
      assert.equal(again.status, 200, await again.clone().text());
      const releases = (await admin.query("SELECT points::float8 AS points FROM result_release WHERE enrollment_id = $1 ORDER BY released_at, id", [c.enrollment.id])).rows;
      assert.deepEqual(releases.map((r) => r.points), [3.5, 4]);
    } finally { await server.close(); }
    await durable.close();

    const restarted = new Store("results-pepper", keyring);
    const again = new DurableStore(restarted, url, keyring);
    try {
      await again.initialize();
      const mark = restarted.resultMarks.get(enrollmentId!)?.[0];
      assert.equal(mark?.points, 4);
      assert.equal(mark?.version, 3);
      assert.deepEqual({ ...restarted.resultReleases.get(enrollmentId!), at: 0, by: "" }, { at: 0, by: "", points: 4, total: 4 });
    } finally { await again.close(); }
  } finally {
    await admin.query("DELETE FROM control_checkpoint WHERE id = 1").catch(() => undefined);
    await admin.end();
    await closePool();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
});
