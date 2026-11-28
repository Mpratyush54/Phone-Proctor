import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { runMigrations } from "../src/db/migrate.js";

// Load-test finding F2 (docs/capacity-and-cost.md): the checkpoint row is rewritten on every group
// commit and, with default autovacuum settings, its dead TOAST chunks filled the disk in minutes.
test("the checkpoint table and its TOAST table are vacuumed after every rewrite", async (t) => {
  const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) return t.skip("set TEST_DATABASE_URL");
  await runMigrations(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query(`SELECT c.reloptions AS heap, t.reloptions AS toast FROM pg_class c
      LEFT JOIN pg_class t ON t.oid = c.reltoastrelid WHERE c.relname = 'control_checkpoint'`);
    assert.equal(rows.length, 1);
    const heap = new Set(rows[0].heap ?? []), toast = new Set(rows[0].toast ?? []);
    for (const option of ["autovacuum_vacuum_threshold=1", "autovacuum_vacuum_scale_factor=0", "autovacuum_vacuum_cost_delay=0"]) {
      assert.ok(heap.has(option), `control_checkpoint ${option}`);
    }
    for (const option of ["autovacuum_vacuum_threshold=1000", "autovacuum_vacuum_scale_factor=0", "autovacuum_vacuum_cost_delay=0"]) {
      assert.ok(toast.has(option), `control_checkpoint TOAST ${option}`);
    }
  } finally {
    await client.end();
  }
});
