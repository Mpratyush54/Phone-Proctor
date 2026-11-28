/**
 * Size of the control-plane checkpoint by store field (what every write transaction re-serializes).
 *
 *   cd server && DATABASE_URL=postgres://... [SESSION_SECRET=...] npx tsx ../loadtest/checkpoint_breakdown.ts
 *
 * Opens the sealed checkpoint with the same keyring the server uses (development defaults unless
 * SESSION_SECRET / CHECKPOINT_KEY are set) and prints JSON bytes per field, largest first, plus
 * the time to structuredClone, stringify and seal it once on this machine.
 */
import pg from "pg";
import { performance } from "node:perf_hooks";
import { loadConfig } from "../server/src/config.js";
import { Keyring } from "../server/src/keyring.js";
import { openState, sealState } from "../server/src/db/checkpoint.js";

const cfg = loadConfig({ ...process.env, NODE_ENV: "development" });
const keys = Keyring.fromEnv(cfg as unknown as Parameters<typeof Keyring.fromEnv>[0]);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const row = (await client.query("SELECT body, length(body) AS n, pg_column_size(body) AS stored FROM control_checkpoint WHERE id = 1")).rows[0];
await client.end();
const state = openState(row.body, keys) as Record<string, unknown>;
const fields = Object.entries(state).map(([k, v]) => {
  const items = Array.isArray(v) ? v.length : (v as { map?: unknown[] })?.map?.length ?? (v as { set?: unknown[] })?.set?.length;
  return { field: k, bytes: Buffer.byteLength(JSON.stringify(v) ?? ""), items };
}).sort((a, b) => b.bytes - a.bytes);
const t0 = performance.now(); structuredClone(state); const clone = performance.now() - t0;
const t1 = performance.now(); const text = JSON.stringify(state); const stringify = performance.now() - t1;
const t2 = performance.now(); sealState(state, keys); const seal = performance.now() - t2;
console.log(JSON.stringify({ sealed_chars: Number(row.n), stored_bytes_toast: Number(row.stored), json_bytes: text.length,
  ms: { structured_clone: Math.round(clone), stringify: Math.round(stringify), seal_including_stringify: Math.round(seal) },
  top: fields.slice(0, 14) }, null, 1));
