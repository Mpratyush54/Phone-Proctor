/**
 * Incremental checkpoint (#91): the store's checkpointed state as one sealed row per entity in
 * `control_state` (migration 022), rewritten only where a batch changed something.
 *
 * - A Map: one row per key (`key` is the key as JSON). `seq` records insertion order, so a restore
 *   rebuilds the map in the same order (code relies on it, for example "the newest asset").
 * - An array: rows of CHUNK consecutive elements. Elements are numbered from the moment the array
 *   was first written (`base` is the logical index of element 0), so trimming the front of a log
 *   (the usual case: events, the exam stream, the audit window) only advances `base` and drops
 *   whole chunks; appends rewrite only the last chunk.
 * - A Set or any other field: a single row (`key` "=").
 *
 * The manifest (format, kinds, array bounds, the next insertion number) is sealed in the existing
 * `control_checkpoint` row, which keeps its commit stamp (`updated_at`) and liveness heartbeat.
 * Rows, manifest and the batch's own SQL commit in one transaction, so a crash at any point
 * leaves either the previous or the next complete checkpoint.
 *
 * Every row is sealed with the `checkpoint` keyring purpose; the additional data binds a row to
 * its collection and key, so rows cannot be swapped between entities.
 *
 * Erasure (#129): no row keeps an element its array no longer holds (the chunks a trim or filter
 * left partly stale are rewritten), the manifest holds only kinds and bounds, and a legacy
 * whole-store body is replaced by the manifest on the first write. Dead row versions are
 * PostgreSQL's to reclaim (autovacuum); they are sealed with the checkpoint key like live rows.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type pg from "pg";
import type { Keyring } from "../keyring.js";
import { type Dirty, isAbsent, jsonOf, type Kind, type StoreTracker } from "./tracking.js";

export const FORMAT = "pp-incremental-1";
/** Array elements per row. */
export const CHUNK = 128;
const SINGLE = "=";

export interface Manifest {
  $format: typeof FORMAT;
  /** Next map insertion number. */
  seq: number;
  kinds: Record<string, Kind>;
  arrays: Record<string, { base: number; length: number }>;
}

export type Row = { collection: string; key: string; seq: number; body: string };
type ArrayModel = { shadow: unknown[]; base: number; lo: number; hi: number };

const rowAad = (id: string, collection: string, key: string) => `checkpoint-row:${id}:${collection}\u0000${key}`;

export function sealRow(keys: Keyring, collection: string, key: string, json: string): string {
  const { id, key: secret } = keys.current("checkpoint");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  cipher.setAAD(Buffer.from(rowAad(id, collection, key)));
  const data = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  return ["r1", id, iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}

export function openRow(keys: Keyring, collection: string, key: string, sealed: string): { json: string; keyId: string } {
  const parts = sealed.split(".");
  if (parts[0] !== "r1" || parts.length !== 5) throw new Error(`unsupported checkpoint row format: ${collection}`);
  const [, id, iv, tag, data] = parts;
  const secret = keys.find("checkpoint", id);
  if (!secret) throw new Error(`checkpoint key ${id} is not configured (set CHECKPOINT_KEY_PREVIOUS)`);
  const decipher = createDecipheriv("aes-256-gcm", secret, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(rowAad(id, collection, key)));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return { json: Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"), keyId: id };
}

export const isManifest = (state: unknown): state is Manifest =>
  !!state && typeof state === "object" && (state as { $format?: unknown }).$format === FORMAT;

/**
 * Rebuild the checkpoint state (`{ field: { map } | { set } | value }`, as restoreStore takes it)
 * from the manifest and the rows. Throws when anything is missing or out of place.
 */
export function assemble(manifest: Manifest, rows: Array<{ collection: string; key: string; seq: number; json: string }>) {
  const byCollection = new Map<string, typeof rows>();
  for (const row of rows) {
    let list = byCollection.get(row.collection);
    if (!list) byCollection.set(row.collection, list = []);
    list.push(row);
  }
  const state: Record<string, unknown> = {};
  const seqs = new Map<string, Map<unknown, number>>();
  let maxSeq = 0;
  for (const [field, kind] of Object.entries(manifest.kinds)) {
    const list = byCollection.get(field) ?? [];
    if (kind === "map") {
      list.sort((a, b) => a.seq - b.seq);
      const keys = new Map<unknown, number>();
      const map: Array<[unknown, unknown]> = [];
      for (const row of list) {
        const key = JSON.parse(row.key);
        map.push([key, JSON.parse(row.json)]);
        keys.set(key, row.seq);
        if (row.seq > maxSeq) maxSeq = row.seq;
      }
      seqs.set(field, keys);
      state[field] = { map };
    } else if (kind === "array") {
      const bounds = manifest.arrays[field];
      if (!bounds) throw new Error(`checkpoint manifest has no bounds for ${field}`);
      const chunks = new Map<number, { s: number; e: unknown[] }>();
      for (const row of list) chunks.set(Number(row.key), JSON.parse(row.json));
      const items: unknown[] = new Array(bounds.length);
      for (let i = 0; i < bounds.length; i++) {
        const logical = bounds.base + i;
        const chunk = chunks.get(Math.floor(logical / CHUNK));
        const at = chunk ? logical - chunk.s : -1;
        if (!chunk || at < 0 || at >= chunk.e.length) throw new Error(`checkpoint chunk missing: ${field} element ${logical}`);
        items[i] = chunk.e[at];
      }
      state[field] = items;
    } else {
      const row = list.find((entry) => entry.key === SINGLE);
      if (!row) throw new Error(`checkpoint row missing: ${field}`);
      state[field] = kind === "set" ? { set: JSON.parse(row.json) } : JSON.parse(row.json);
    }
  }
  if (maxSeq >= manifest.seq) throw new Error("checkpoint manifest is older than its rows");
  return { state, seqs };
}

const chunkRange = (base: number, length: number) => {
  const lo = Math.floor(base / CHUNK);
  return { lo, hi: length ? Math.floor((base + length - 1) / CHUNK) + 1 : lo };
};

/** A planned checkpoint write: rows, deletions and the model to adopt once it committed. */
export interface Plan {
  upserts: Row[];
  deletes: Array<[string, string]>;
  /** Collections whose rows are all deleted first (full rewrite of that collection). */
  clear: string[] | "all";
  manifest: Manifest;
  bytes: number;
  apply(): void;
}

/** In-memory picture of what `control_state` holds, used to work out the rows a batch must rewrite. */
export class IncrementalModel {
  private seqs = new Map<string, Map<unknown, number>>();
  private arrays = new Map<string, ArrayModel>();
  private nextSeq = 1;
  /** The next write rewrites every row (fresh database, legacy checkpoint, key rotation). */
  full = true;

  constructor(private tracker: StoreTracker, private keys: Keyring) {}

  /** After a restore from rows: adopt what the database holds. */
  adopt(manifest: Manifest, seqs: Map<string, Map<unknown, number>>) {
    this.seqs = seqs;
    this.nextSeq = manifest.seq;
    this.arrays.clear();
    this.full = false;
    for (const field of this.tracker.fields()) {
      if (this.tracker.kind(field) !== "array") continue;
      const bounds = manifest.arrays[field];
      const current = this.tracker.current(field) as unknown[];
      if (!bounds || bounds.length !== current.length) { this.full = true; continue; }
      this.arrays.set(field, { shadow: current.slice(), base: bounds.base, ...chunkRange(bounds.base, bounds.length) });
    }
    // A field the checkpoint does not know yet (added in a newer release): write everything once.
    for (const field of this.tracker.fields()) if (!(field in manifest.kinds)) this.full = true;
  }

  private manifest(arrays: Map<string, ArrayModel>, nextSeq: number): Manifest {
    const kinds: Record<string, Kind> = {};
    const bounds: Manifest["arrays"] = {};
    for (const field of this.tracker.fields()) {
      kinds[field] = this.tracker.kind(field)!;
      const model = arrays.get(field);
      if (model) bounds[field] = { base: model.base, length: model.shadow.length };
    }
    return { $format: FORMAT, seq: nextSeq, kinds, arrays: bounds };
  }

  private row(collection: string, key: string, seq: number, json: string): Row {
    return { collection, key, seq, body: sealRow(this.keys, collection, key, json) };
  }

  private arrayRows(field: string, items: unknown[], base: number, chunks: Iterable<number>, out: Row[]) {
    let bytes = 0;
    for (const k of chunks) {
      const s = Math.max(k * CHUNK, base);
      const e = Math.min((k + 1) * CHUNK, base + items.length);
      if (e <= s) continue;
      const json = `{"s":${s},"e":${jsonOf(items.slice(s - base, e - base))}}`;
      bytes += json.length;
      out.push(this.row(field, String(k), k, json));
    }
    return bytes;
  }

  /**
   * Every row, from scratch. Yields to the event loop between collections so a full write (at
   * startup, after a legacy checkpoint or a key rotation) never blocks it for long.
   */
  async planFull(yieldEvery: () => Promise<void>): Promise<Plan> {
    const upserts: Row[] = [];
    const seqs = new Map<string, Map<unknown, number>>();
    const arrays = new Map<string, ArrayModel>();
    let nextSeq = 1;
    let bytes = 0;
    for (const field of this.tracker.fields()) {
      const kind = this.tracker.kind(field)!;
      const value = this.tracker.current(field);
      if (kind === "map") {
        const keys = new Map<unknown, number>();
        for (const [key, entry] of value as Map<unknown, unknown>) {
          const json = jsonOf(entry);
          bytes += json.length;
          keys.set(key, nextSeq);
          upserts.push(this.row(field, jsonOf(key), nextSeq++, json));
        }
        seqs.set(field, keys);
      } else if (kind === "array") {
        const items = value as unknown[];
        const range = chunkRange(0, items.length);
        const all = Array.from({ length: range.hi - range.lo }, (_, i) => range.lo + i);
        bytes += this.arrayRows(field, items, 0, all, upserts);
        arrays.set(field, { shadow: items.slice(), base: 0, ...range });
      } else {
        const json = jsonOf(kind === "set" ? [...(value as Set<unknown>)] : value);
        bytes += json.length;
        upserts.push(this.row(field, SINGLE, 0, json));
      }
      await yieldEvery();
    }
    const manifest = this.manifest(arrays, nextSeq);
    return {
      upserts, deletes: [], clear: "all", manifest, bytes,
      apply: () => { this.seqs = seqs; this.arrays = arrays; this.nextSeq = nextSeq; this.full = false; },
    };
  }

  /** The rows `dirty` touched, compared with what the checkpoint already holds. */
  plan(dirty: Dirty): Plan {
    const upserts: Row[] = [];
    const deletes: Array<[string, string]> = [];
    const clear: string[] = [];
    const seqUpdates = new Map<string, Map<unknown, number>>();
    const seqDeletes: Array<[string, unknown]> = [];
    const arrays = new Map(this.arrays);
    let nextSeq = this.nextSeq;
    let bytes = 0;

    for (const field of dirty.reset) {
      if (this.tracker.kind(field) !== "map") continue;
      clear.push(field);
      const keys = new Map<unknown, number>();
      for (const [key, entry] of this.tracker.current(field) as Map<unknown, unknown>) {
        const json = jsonOf(entry);
        bytes += json.length;
        keys.set(key, nextSeq);
        upserts.push(this.row(field, jsonOf(key), nextSeq++, json));
      }
      seqUpdates.set(field, keys);
    }

    for (const [field, keys] of dirty.keys) {
      if (dirty.reset.has(field) || this.tracker.kind(field) !== "map") continue;
      const map = this.tracker.current(field) as Map<unknown, unknown>;
      const persisted = this.seqs.get(field) ?? new Map<unknown, number>();
      const moved = dirty.moved.get(field);
      const fresh = new Set<unknown>();
      const writes: Array<[unknown, string]> = [];
      for (const [key, prior] of keys) {
        if (!map.has(key)) {
          if (persisted.has(key)) { deletes.push([field, jsonOf(key)]); seqDeletes.push([field, key]); }
          continue;
        }
        const json = jsonOf(map.get(key));
        const needsSeq = !persisted.has(key) || !!moved?.has(key);
        if (!needsSeq && prior !== undefined && !isAbsent(prior) && prior === json) continue;
        if (needsSeq) fresh.add(key);
        writes.push([key, json]);
      }
      const assigned = new Map<unknown, number>();
      if (fresh.size) {
        // New and re-inserted keys sit at the end of the map, in this order.
        for (const key of map.keys()) if (fresh.has(key)) assigned.set(key, nextSeq++);
      }
      const updates = new Map<unknown, number>();
      for (const [key, json] of writes) {
        const seq = assigned.get(key) ?? persisted.get(key)!;
        updates.set(key, seq);
        bytes += json.length;
        upserts.push(this.row(field, jsonOf(key), seq, json));
      }
      if (updates.size) seqUpdates.set(field, new Map([...(seqUpdates.get(field) ?? []), ...updates]));
    }

    for (const field of dirty.arrays) {
      if (this.tracker.kind(field) !== "array") continue;
      const items = this.tracker.current(field) as unknown[];
      const model = this.arrays.get(field) ?? { shadow: [], base: 0, lo: 0, hi: 0 };
      const { shadow, base } = model;
      // Where the old element 0 of the current array sits in what was written: a trimmed front.
      let offset = 0;
      if (items.length && shadow.length) { const at = shadow.indexOf(items[0]); if (at > 0) offset = at; }
      const nextBase = base + offset;
      const changed = new Set<number>();
      if (dirty.elements.size) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (item === null || typeof item !== "object" || !dirty.elements.has(item)) continue;
          const prior = dirty.elements.get(item);
          if (prior === undefined || prior !== jsonOf(item)) changed.add(i);
        }
      }
      const chunks = new Set<number>();
      for (let i = 0; i < items.length; i++) {
        if (i >= shadow.length - offset || items[i] !== shadow[offset + i] || changed.has(i)) chunks.add(Math.floor((nextBase + i) / CHUNK));
      }
      // A removed element must not stay in a row (#129: erasure and retention filter arrays). A
      // trimmed or filtered front leaves its elements in the chunk the array now starts in, and a
      // shortened end leaves them in the chunk it now ends in: rewrite those chunks too.
      if (items.length) {
        if (offset > 0) chunks.add(Math.floor(nextBase / CHUNK));
        if (nextBase + items.length < base + shadow.length) chunks.add(Math.floor((nextBase + items.length - 1) / CHUNK));
      }
      const range = chunkRange(nextBase, items.length);
      for (let k = model.lo; k < model.hi; k++) if (k < range.lo || k >= range.hi) deletes.push([field, String(k)]);
      bytes += this.arrayRows(field, items, nextBase, [...chunks].sort((a, b) => a - b), upserts);
      arrays.set(field, { shadow: items.slice(), base: nextBase, ...range });
    }

    for (const [field, prior] of dirty.others) {
      const kind = this.tracker.kind(field);
      if (kind !== "set" && kind !== "value") continue;
      const value = this.tracker.current(field);
      const json = jsonOf(kind === "set" ? [...(value as Set<unknown>)] : value);
      if (prior !== undefined && prior === json) continue;
      bytes += json.length;
      upserts.push(this.row(field, SINGLE, 0, json));
    }

    const manifest = this.manifest(arrays, nextSeq);
    return {
      upserts, deletes, clear, manifest, bytes,
      apply: () => {
        for (const field of clear) this.seqs.set(field, new Map());
        for (const [field, key] of seqDeletes) this.seqs.get(field)?.delete(key);
        for (const [field, updates] of seqUpdates) {
          let keys = this.seqs.get(field);
          if (!keys) this.seqs.set(field, keys = new Map());
          for (const [key, seq] of updates) keys.set(key, seq);
        }
        this.arrays = arrays;
        this.nextSeq = nextSeq;
      },
    };
  }
}

/** Write a plan inside the caller's open transaction. */
export async function writePlan(client: pg.Client, plan: Plan) {
  if (plan.clear === "all") await client.query("DELETE FROM control_state");
  else if (plan.clear.length) await client.query("DELETE FROM control_state WHERE collection = ANY($1::text[])", [plan.clear]);
  if (plan.deletes.length) {
    await client.query(`DELETE FROM control_state WHERE (collection, key) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
      [plan.deletes.map(([collection]) => collection), plan.deletes.map(([, key]) => key)]);
  }
  // Large rewrites go in slices so no single statement carries the whole store.
  for (let start = 0; start < plan.upserts.length; start += 2000) {
    const rows = plan.upserts.slice(start, start + 2000);
    await client.query(`INSERT INTO control_state (collection, key, seq, body)
      SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[], $4::text[])
      ON CONFLICT (collection, key) DO UPDATE SET seq = EXCLUDED.seq, body = EXCLUDED.body`,
    [rows.map((row) => row.collection), rows.map((row) => row.key), rows.map((row) => row.seq), rows.map((row) => row.body)]);
  }
}

/** Read and open every row (restore). Reports the key ids found, so a rotation can trigger a full re-seal. */
export async function readRows(client: Pick<pg.Client, "query">, keys: Keyring) {
  const { rows } = await client.query("SELECT collection, key, seq::float8 AS seq, body FROM control_state");
  const keyIds = new Set<string>();
  const opened = rows.map((row: { collection: string; key: string; seq: number; body: string }) => {
    const { json, keyId } = openRow(keys, row.collection, row.key, row.body);
    keyIds.add(keyId);
    return { collection: row.collection, key: row.key, seq: Number(row.seq), json };
  });
  return { rows: opened, keyIds };
}
