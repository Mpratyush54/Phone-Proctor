/**
 * Size of the control-plane state by store field, as the incremental checkpoint (#91) holds it.
 *
 *   cd server && DATABASE_URL=postgres://... [SESSION_SECRET=...] npx tsx ../loadtest/checkpoint_breakdown.ts [--json]
 *
 * Opens every sealed `control_state` row with the same keyring the server uses (development
 * defaults unless SESSION_SECRET / CHECKPOINT_KEY are set) and prints, per collection, the rows,
 * the sealed (stored) characters and the plaintext JSON bytes, largest first, plus the table's
 * on-disk size and dead rows (autovacuum, migration 023). On 09ac805 (before #91) the whole state
 * was one sealed body in control_checkpoint; this script then measured that body.
 */
import pg from "pg";
import { loadConfig } from "../server/src/config.js";
import { Keyring } from "../server/src/keyring.js";
import { openRow } from "../server/src/db/incremental.js";

const cfg = loadConfig({ ...process.env, NODE_ENV: "development" });
const keys = Keyring.fromEnv(cfg as unknown as Parameters<typeof Keyring.fromEnv>[0]);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const rows = (await client.query("SELECT collection, key, body FROM control_state")).rows as Array<{ collection: string; key: string; body: string }>;
  const table = (await client.query(`SELECT pg_total_relation_size('control_state') AS total, n_live_tup AS live, n_dead_tup AS dead
    FROM pg_stat_user_tables WHERE relname = 'control_state'`)).rows[0] ?? {};
  const by = new Map<string, { rows: number; sealed: number; json: number }>();
  for (const row of rows) {
    const json = openRow(keys, row.collection, row.key, row.body).json;
    const slot = by.get(row.collection) ?? { rows: 0, sealed: 0, json: 0 };
    slot.rows++; slot.sealed += row.body.length; slot.json += Buffer.byteLength(json);
    by.set(row.collection, slot);
  }
  const fields = [...by].map(([field, v]) => ({ field, ...v })).sort((a, b) => b.json - a.json);
  const total = fields.reduce((sum, f) => ({ rows: sum.rows + f.rows, sealed: sum.sealed + f.sealed, json: sum.json + f.json }), { rows: 0, sealed: 0, json: 0 });
  console.log(JSON.stringify({ at: Date.now(), rows: total.rows, sealed_chars: total.sealed, json_bytes: total.json,
    table_bytes: Number(table.total ?? 0), live_tuples: Number(table.live ?? 0), dead_tuples: Number(table.dead ?? 0),
    fields: process.argv.includes("--all") ? fields : fields.slice(0, 16) }, null, process.argv.includes("--json") ? 0 : 1));
} finally {
  await client.end();
}
