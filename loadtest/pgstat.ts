/**
 * PostgreSQL sampler: commit and row rates, WAL bytes, database and table sizes, checkpoint row size.
 *
 *   DATABASE_URL=postgres://... npx tsx pgstat.ts --out out/pg.jsonl [--every 10]
 */
import pg from "pg";
import { args, Jsonl, sleep } from "./lib.js";

const a = args();
const every = Number(a.every || 10) * 1000;
const out = new Jsonl(a.out || "out/pg.jsonl");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
let prev: any;
let stop = false;
process.on("SIGINT", () => { stop = true; });
process.on("SIGTERM", () => { stop = true; });
while (!stop) {
  const db = (await client.query(`SELECT xact_commit::float8 AS commits, xact_rollback::float8 AS rollbacks, tup_inserted::float8 AS ins, tup_updated::float8 AS upd,
    tup_deleted::float8 AS del, blks_read::float8 AS blks_read, pg_database_size(current_database())::float8 AS db_bytes FROM pg_stat_database WHERE datname = current_database()`)).rows[0];
  let wal = 0;
  try { wal = Number((await client.query("SELECT wal_bytes::float8 AS b FROM pg_stat_wal")).rows[0].b); } catch { /* PG < 14 */ }
  const tables = (await client.query(`SELECT relname, pg_total_relation_size(relid)::float8 AS bytes, n_live_tup::float8 AS rows FROM pg_stat_user_tables ORDER BY 2 DESC LIMIT 12`)).rows;
  let checkpoint = 0;
  try { checkpoint = Number((await client.query("SELECT length(body)::float8 AS n FROM control_checkpoint WHERE id = 1")).rows[0]?.n || 0); } catch { /* not created yet */ }
  const at = Date.now();
  const row: Record<string, unknown> = { db_mb: Math.round(db.db_bytes / 1048576 * 10) / 10, checkpoint_bytes: checkpoint,
    tables: Object.fromEntries(tables.map((t) => [t.relname, { mb: Math.round(t.bytes / 1048576 * 100) / 100, rows: t.rows }])) };
  if (prev) {
    const s = (at - prev.at) / 1000;
    const rate = (k: string) => Math.round((db[k] - prev.db[k]) / s * 10) / 10;
    Object.assign(row, { commits_per_s: rate("commits"), inserts_per_s: rate("ins"), updates_per_s: rate("upd"), deletes_per_s: rate("del"),
      wal_kb_per_s: Math.round((wal - prev.wal) / 1024 / s * 10) / 10 });
  }
  out.write(row);
  prev = { at, db, wal };
  await sleep(every);
}
await out.close();
await client.end();
