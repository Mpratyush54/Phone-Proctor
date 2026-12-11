import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { runMigrations } from "../src/db/migrate.js";

async function reloptions(url: string, table: string) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query(`SELECT c.reloptions AS heap, t.reloptions AS toast FROM pg_class c
      LEFT JOIN pg_class t ON t.oid = c.reltoastrelid WHERE c.relname = $1`, [table]);
    assert.equal(rows.length, 1, table);
    return { heap: new Set<string>(rows[0].heap ?? []), toast: new Set<string>(rows[0].toast ?? []) };
  } finally {
    await client.end();
  }
}

// Load-test finding F2 (docs/capacity-and-cost.md): the checkpoint row is rewritten on every group
// commit and, with default autovacuum settings, its dead TOAST chunks filled the disk in minutes.
test("the checkpoint table and its TOAST table are vacuumed after every rewrite", async (t) => {
  const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) return t.skip("set TEST_DATABASE_URL");
  await runMigrations(url);
  const { heap, toast } = await reloptions(url, "control_checkpoint");
  for (const option of ["autovacuum_vacuum_threshold=1", "autovacuum_vacuum_scale_factor=0", "autovacuum_vacuum_cost_delay=0"]) {
    assert.ok(heap.has(option), `control_checkpoint ${option}`);
  }
  for (const option of ["autovacuum_vacuum_threshold=1000", "autovacuum_vacuum_scale_factor=0", "autovacuum_vacuum_cost_delay=0"]) {
    assert.ok(toast.has(option), `control_checkpoint TOAST ${option}`);
  }
});

// #91 rewrites control_state rows in place: vacuum on a fixed dead-row count, unthrottled, with
// page room for HOT updates, so the table does not bloat as it grows over an exam.
test("control_state rows rewritten in place are vacuumed on a fixed dead-row count", async (t) => {
  const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) return t.skip("set TEST_DATABASE_URL");
  await runMigrations(url);
  const { heap, toast } = await reloptions(url, "control_state");
  for (const option of ["fillfactor=70", "autovacuum_vacuum_threshold=200", "autovacuum_vacuum_scale_factor=0", "autovacuum_vacuum_cost_delay=0"]) {
    assert.ok(heap.has(option), `control_state ${option}`);
  }
  for (const option of ["autovacuum_vacuum_threshold=1000", "autovacuum_vacuum_scale_factor=0", "autovacuum_vacuum_cost_delay=0"]) {
    assert.ok(toast.has(option), `control_state TOAST ${option}`);
  }
});
