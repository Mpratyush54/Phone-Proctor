// #129 (finding 3): erased or expired array elements must not survive in control_state chunk rows.
import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { CHECKPOINT_EXCLUDED, serializeStore } from "../src/db/checkpoint.js";
import { Dirty, StoreTracker } from "../src/db/tracking.js";
import { assemble, CHUNK, IncrementalModel, openRow, type Plan } from "../src/db/incremental.js";
import { Keyring } from "../src/keyring.js";

const keys = Keyring.fromSecret("security-129-chunks");
const SECRET = "ERASED-PERSONAL-DATA";

function harness() {
  const store = new Store("pepper");
  const tracker = new StoreTracker(store, CHECKPOINT_EXCLUDED).install();
  const model = new IncrementalModel(tracker, keys);
  const table = new Map<string, { collection: string; key: string; seq: number; body: string }>();
  let manifest: Plan["manifest"] | undefined;
  let dirty = new Dirty();
  const write = (plan: Plan) => {
    if (plan.clear === "all") table.clear();
    else for (const collection of plan.clear) for (const [id, row] of table) if (row.collection === collection) table.delete(id);
    for (const [c, k] of plan.deletes) table.delete(c + "\0" + k);
    for (const r of plan.upserts) table.set(r.collection + "\0" + r.key, r);
    manifest = plan.manifest;
    plan.apply();
  };
  return {
    store,
    job(work: () => void) { const r = tracker.begin(); try { work(); } finally { tracker.end(); } tracker.absorb(r, dirty); },
    async commit() {
      dirty.absorb(tracker.pending); tracker.pending = new Dirty();
      write(model.full ? await model.planFull(async () => undefined) : model.plan(dirty));
      dirty = new Dirty();
    },
    /** Every control_state row, opened, as JSON text. */
    rows: () => [...table.values()].map((r) => openRow(keys, r.collection, r.key, r.body).json),
    /** The rows still reassemble into the store. */
    check() {
      const rows = [...table.values()].map((row) => ({ ...row, json: openRow(keys, row.collection, row.key, row.body).json }));
      const actual = assemble(manifest!, rows).state;
      const expected = JSON.parse(serializeStore(store)) as Record<string, unknown>;
      for (const field of Object.keys(expected)) assert.deepEqual(actual[field], expected[field], field);
    },
  };
}

const event = (sessionId: string, seq: number, payload: unknown) => ({ sessionId, seq, batchId: "b", hash: "h", payload, orgId: "o" });

test("judge3 repro: an erased event at the front of the array is gone from every control_state row", async () => {
  const h = harness();
  h.job(() => {
    h.store.events.push(event("erased", 1, { secret: SECRET }));
    for (let i = 0; i < 5; i++) h.store.events.push(event("other", i, { n: i }));
  });
  await h.commit();
  assert.ok(h.rows().some((json) => json.includes(SECRET)), "precondition: the event was written");
  // Erasure / retention: the same code as retention.ts dropSessionData.
  h.job(() => { h.store.events = h.store.events.filter((e) => e.sessionId !== "erased"); });
  await h.commit();
  assert.ok(!h.rows().some((json) => json.includes(SECRET)), "erased event payload still in control_state");
  h.check();
});

test("erased elements leave no trace in any row: front, middle, end, across chunks, in place and reassigned", async () => {
  const cases: Array<[string, (events: ReturnType<typeof event>[]) => ReturnType<typeof event>[] | void]> = [
    ["filter at the front", (events) => events.filter((e) => e.sessionId !== "erased")],
    ["in-place front splice", (events) => { events.splice(0, events.findIndex((e) => e.sessionId !== "erased")); }],
    ["tail trim", (events) => { events.length = events.findIndex((e) => e.sessionId === "erased"); }],
    ["filter in the middle", (events) => events.filter((e) => e.sessionId !== "erased")],
  ];
  for (const [name, erase] of cases) {
    const h = harness();
    const layout = name === "tail trim" ? ["other", "erased"] : name === "filter in the middle" ? ["other", "erased", "other"] : ["erased", "other"];
    h.job(() => {
      let seq = 0;
      // Erased elements span a chunk boundary, with kept elements on both sides of it.
      for (const part of layout) {
        const count = part === "erased" ? CHUNK + 7 : CHUNK + 3;
        for (let i = 0; i < count; i++) h.store.events.push(event(part, seq++, part === "erased" ? { secret: SECRET } : { n: seq }));
      }
    });
    await h.commit();
    h.job(() => { const out = erase(h.store.events); if (out) h.store.events = out; });
    await h.commit();
    assert.ok(!h.rows().some((json) => json.includes(SECRET)), `${name}: an erased payload is still in control_state`);
    h.check();
    // And after a further append (the next batch) nothing comes back.
    h.job(() => { h.store.events.push(event("other", 99_999, { n: -1 })); });
    await h.commit();
    assert.ok(!h.rows().some((json) => json.includes(SECRET)), `${name}: after the next batch`);
    h.check();
  }
});
