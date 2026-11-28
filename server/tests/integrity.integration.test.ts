import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import http from "node:http";
import test from "node:test";
import express from "express";
import pg from "pg";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { DurableStore, verifyAuditChain } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { closePool } from "../src/db/pool.js";
import { flushPersist } from "../src/db/persist.js";
import { verifySubmission } from "../src/assessment.js";
import { Keyring, legacyKey } from "../src/keyring.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { startedCandidate } from "./helpers/candidate.js";

const SECRET = "test-encryption-key";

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

test("PostgreSQL: answer revisions and the audit log are hash-chained, tamper-evident and keyed", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  await runMigrations(url);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    // Start from a legacy (v1, no key id) checkpoint sealed with the old SESSION_SECRET derivation.
    const iv = randomBytes(12);
    const legacyState = new Store("test-pepper");
    const cipher = createCipheriv("aes-256-gcm", legacyKey("checkpoint", SECRET), iv);
    const { captureStore } = await import("../src/db/checkpoint.js");
    const body = Buffer.concat([cipher.update(JSON.stringify(captureStore(legacyState)), "utf8"), cipher.final()]);
    await admin.query(`INSERT INTO control_checkpoint (id, body) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, alive_at = NULL`,
      [["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(".")]);

    const keyring = Keyring.fromSecret(SECRET, "test-pepper");
    const store = new Store("test-pepper", keyring);
    const durable = new DurableStore(store, url, keyring);
    let durableOpen = true;
    // Always release the checkpoint connection, or a failed assertion leaves the test process hanging.
    t.after(async () => { if (durableOpen) await durable.close().catch(() => undefined); });
    await durable.initialize();
    const sealed = (await admin.query("SELECT body FROM control_checkpoint WHERE id = 1")).rows[0].body as string;
    assert.equal(sealed.split(".")[0], "v2", "legacy checkpoint is re-sealed with a key id on the first write");
    assert.equal(sealed.split(".")[1], keyring.current("checkpoint").id);

    const server = await serve(store, durable);
    let attemptId: string;
    try {
      const c = await startedCandidate(store, server.base);
      // Persist the directly seeded state before candidate writes.
      await durable.run(() => undefined);
      await flushPersist();
      await c.answer(0, "first");
      await c.answer(1, "second");
      await c.answer(0, "third");
      const attempt = store.examAttempts.get(c.enrollment.id)!;
      attemptId = attempt.id!;
      const submitted = await c.candidate("submit", "POST", { version: attempt.version });
      assert.equal(submitted.status, 200);

      const rows = (await admin.query("SELECT id, version, prev_hash, entry_hash FROM answer_revision WHERE attempt_id = $1 ORDER BY version", [attemptId])).rows;
      assert.equal(rows.length, 3);
      for (let i = 1; i < rows.length; i++) assert.equal(rows[i].prev_hash, rows[i - 1].entry_hash);
      assert.equal(submitted.json.receipt.chainHead, rows[2].entry_hash);

      const reviewer = store.upsertUser("db-reviewer@example.edu", "https://idp.example.edu", "dbr", "DB Reviewer");
      store.memberships.set(`${c.orgId}:${reviewer.id}`, { orgId: c.orgId, userId: reviewer.id });
      store.roles.push({ orgId: c.orgId, userId: reviewer.id, role: "reviewer" });
      // Non-admin staff only see exams they are assigned to (per-exam scoping, #76).
      store.staffAssignments.push({ examId: c.exam.id, userId: reviewer.id, role: "reviewer" });
      const staff = store.createStaffSession(c.orgId, reviewer.id);
      const verifyUrl = `${server.base}/exams/${c.exam.id}/submissions/${c.enrollment.id}/verify`;
      const ok = await (await fetch(verifyUrl, { headers: { cookie: `pp_session=${staff.raw}` } })).json();
      assert.equal(ok.status, "ok", JSON.stringify(ok));
      assert.equal(ok.receipt, "ok");

      // Append-only: ordinary updates are refused.
      await assert.rejects(admin.query("UPDATE answer_revision SET value_sha256 = $1 WHERE id = $2", ["0".repeat(64), rows[1].id]), /append-only/);
      // A privileged tamper (retention bypass) is detected at exactly that row.
      await admin.query("BEGIN");
      await admin.query("SELECT set_config('app.retention_job', '1', true)");
      await admin.query("UPDATE answer_revision SET value_sha256 = $1 WHERE id = $2", ["0".repeat(64), rows[1].id]);
      await admin.query("COMMIT");
      const broken = await (await fetch(verifyUrl, { headers: { cookie: `pp_session=${staff.raw}` } })).json();
      assert.equal(broken.status, "broken");
      assert.equal(broken.firstBad.version, 2);
      assert.equal(broken.firstBad.id, String(rows[1].id));
      assert.equal((await verifySubmission(store, attempt, c.enrollment)).firstBad?.position, 1);
    } finally { await server.close(); }

    // Audit log: chained per organisation, deterministic order, tamper detected.
    await durable.run(() => { store.audit.push({ orgId: "00000000-0000-0000-0000-000000000001", action: "test.audit", payload: { n: 1 } }); });
    const orgId = "00000000-0000-0000-0000-000000000001";
    const chain = await verifyAuditChain(admin, orgId);
    assert.equal(chain.ok, true, JSON.stringify(chain));
    assert.ok(chain.length >= 3);
    const victim = (await admin.query("SELECT id, chain_seq FROM audit_action WHERE org_id = $1 AND chain_seq = 2", [orgId])).rows[0];
    await admin.query("BEGIN");
    await admin.query("SELECT set_config('app.retention_job', '1', true)");
    await admin.query(`UPDATE audit_action SET payload = '{"forged":true}'::jsonb WHERE id = $1`, [victim.id]);
    await admin.query("COMMIT");
    const tampered = await verifyAuditChain(admin, orgId);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.ok === false && tampered.firstBad.chainSeq, 2);

    // Read-path audit rows survive a concurrent rollback and are committed by the next transaction.
    store.auditAccess({ orgId, action: "evidence.thumbnail", payload: { asset_id: "inbox" } });
    assert.equal(store.auditInbox.length, 1);
    assert.equal(durable.auditPending, true);
    await assert.rejects(durable.run(() => { throw new Error("rolled back"); }));
    // Group commit (#117): the failed write is undone on its own savepoint; the read audit rows
    // that joined its batch are not lost with it but committed by that same batch.
    assert.equal(store.auditInbox.length, 0, "read audit rows are not returned to the inbox by an isolated failure");
    await durable.run(() => undefined);
    assert.equal(store.auditInbox.length, 0);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM audit_action WHERE payload->>'asset_id' = 'inbox'")).rows[0].n, 1);

    // A row appended while the audit INSERT is in flight is not marked flushed.
    const client = (durable as unknown as { client: pg.Client }).client;
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].startsWith("INSERT INTO audit_action")) {
        store.audit.push({ orgId, action: "late.row", payload: {} });
      }
      return query(...args);
    };
    try {
      await durable.run(() => { store.audit.push({ orgId, action: "first.row", payload: {} }); });
    } finally { (client as unknown as { query: unknown }).query = query; }
    assert.equal(durable.auditPending, true, "the late row is still pending");
    await durable.run(() => undefined);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM audit_action WHERE action IN ('first.row', 'late.row')")).rows[0].n, 2);

    // Liveness heartbeat survives a restart and bounds outage credit.
    const beatAt = Date.now() - 1_000;
    await durable.beat(beatAt);
    await durable.close();
    durableOpen = false;
    const restarted = new Store("test-pepper", keyring);
    const again = new DurableStore(restarted, url, keyring);
    try {
      await again.initialize();
      assert.ok(Math.abs((restarted.serverAliveAt ?? 0) - beatAt) <= 1, "alive_at restored");
      assert.equal(restarted.examAttempts.get([...restarted.examAttempts.keys()][0])?.id, attemptId!);
    } finally { await again.close(); }
  } finally {
    await admin.query("DELETE FROM control_checkpoint WHERE id = 1").catch(() => undefined);
    await admin.end();
    await closePool();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
});
