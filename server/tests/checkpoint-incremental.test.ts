// Per-job undo and the incremental checkpoint (#91), without PostgreSQL: write tracking must undo a
// failed job exactly, and the rows a batch writes must always reassemble into the whole store.
import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { CHECKPOINT_EXCLUDED, serializeStore } from "../src/db/checkpoint.js";
import { Dirty, StoreTracker } from "../src/db/tracking.js";
import { assemble, CHUNK, IncrementalModel, openRow, type Plan } from "../src/db/incremental.js";
import { Keyring } from "../src/keyring.js";

const keys = Keyring.fromSecret("incremental-test-secret");
type Row = { collection: string; key: string; seq: number; body: string };

/** A store with tracking, an in-memory control_state table and the batch loop of DurableStore. */
function harness(store = new Store("pepper")) {
  const tracker = new StoreTracker(store, CHECKPOINT_EXCLUDED).install();
  const model = new IncrementalModel(tracker, keys);
  const table = new Map<string, Row>();
  let manifest: Plan["manifest"] | undefined;
  let dirty = new Dirty();
  const write = (plan: Plan) => {
    if (plan.clear === "all") table.clear();
    else for (const collection of plan.clear) for (const [id, row] of table) if (row.collection === collection) table.delete(id);
    for (const [collection, key] of plan.deletes) table.delete(collection + "\u0000" + key);
    for (const row of plan.upserts) table.set(row.collection + "\u0000" + row.key, row);
    manifest = plan.manifest;
    plan.apply();
    return plan;
  };
  const restored = () => {
    const rows = [...table.values()].map((row) => ({ ...row, json: openRow(keys, row.collection, row.key, row.body).json }));
    return assemble(manifest!, rows).state;
  };
  return {
    store, tracker, model, table,
    /** Run one job; `fail` makes it throw after its changes, which must then be undone exactly. */
    job(work: () => void, fail = false) {
      const before = fail ? serializeStore(store) : "";
      const recorder = tracker.begin();
      try { work(); } finally { tracker.end(); }
      if (fail) {
        tracker.undo(recorder);
        store.afterRestore();
        assert.equal(serializeStore(store), before, "a failed job is undone exactly");
      } else tracker.absorb(recorder, dirty);
      return recorder;
    },
    async commit() {
      dirty.absorb(tracker.pending);
      tracker.pending = new Dirty();
      const plan = model.full ? await model.planFull(async () => undefined) : model.plan(dirty);
      dirty = new Dirty();
      return write(plan);
    },
    /** The rows reassemble into exactly the current store. */
    check(what: string) {
      const expected = JSON.parse(serializeStore(store)) as Record<string, unknown>;
      const actual = restored();
      for (const field of Object.keys({ ...expected, ...actual })) {
        assert.deepEqual(actual[field], expected[field], `${what}: ${field}`);
      }
    },
  };
}

function seeded() {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  store.createOrg("Second", "second");
  store.legalHold.add("keep");
  return { store, orgId, userId, ctx };
}

test("a failed job is undone exactly: nested changes, deletes, inserts, arrays, Maps, Sets and wholesale replacement", () => {
  const { store, orgId, userId } = seeded();
  const h = harness(store);
  const org = store.orgs.get(orgId)!;
  const orgOrder = [...store.orgs.keys()];
  const audit = store.audit;
  const firstRole = store.roles[0];
  h.job(() => {
    store.orgs.get(orgId)!.name = "renamed"; // nested change through get
    for (const session of store.staffSessions.values()) session.revoked = true; // nested change through iteration
    store.users.delete(userId); // delete
    store.orgs.delete(orgId); // delete then re-insert moves the key to the end
    store.orgs.set(orgId, { id: orgId, name: "again", slug: "again" });
    store.orgs.set("new-org", { id: "new-org", name: "N", slug: "n" }); // insert
    store.memberships.clear(); // clear
    store.roles.push({ orgId, userId, role: "reviewer" }); // append
    store.roles[0].role = "platform_ops"; // nested change through an index
    store.roles.splice(1, 1); // structural change
    store.roles.reverse();
    store.legalHold.add("held"); // Set
    store.legalHold.delete("keep");
    store.privacy = { ...store.privacy, policies: { x: 1 } } as never; // plain field replaced wholesale
    store.clips.jobs["clip-1"] = { id: "clip-1" } as never; // nested change in a plain field
    store.audit.push({ orgId, action: "pushed", payload: {} });
    store.audit = []; // array replaced wholesale
    store.eventsIngested += 5; // primitive field
    store.cursors.set("s", 1);
    store.cursors = new Map([["z", 2]]); // map replaced wholesale after changing the old one
  }, true);
  assert.equal(store.orgs.get(orgId), org, "the same row object, restored in place");
  assert.equal(org.name, "Demo Org");
  assert.deepEqual([...store.orgs.keys()], orgOrder, "map order is restored");
  assert.equal(store.roles[0], firstRole, "array elements keep their identity");
  assert.equal(store.audit, audit, "a replaced array is put back (the same proxy over the same list)");
  assert.ok(store.legalHold.has("keep") && !store.legalHold.has("held"));
});

test("undo stacks: committed jobs of a failed batch are undone newest first", () => {
  const { store, orgId } = seeded();
  const h = harness(store);
  const before = serializeStore(store);
  const org = store.orgs.get(orgId)!;
  const first = h.job(() => { store.orgs.get(orgId)!.name = "one"; store.roles.push({ orgId, userId: "u", role: "reviewer" }); store.orgs.get(orgId)!.slug = "s1"; });
  const second = h.job(() => { store.orgs.get(orgId)!.name = "two"; store.roles.splice(0, 2); store.orgs.delete(orgId); });
  h.tracker.undo(second);
  h.tracker.undo(first);
  assert.equal(serializeStore(store), before);
  assert.equal(store.orgs.get(orgId), org);
});

test("a nested change through a reference taken inside the job is undone even when the row is reached twice", () => {
  const { store, orgId } = seeded();
  const h = harness(store);
  const before = serializeStore(store);
  h.job(() => {
    const row = store.orgs.get(orgId)!;
    const again = [...store.orgs.values()].find((o) => o.id === orgId)!;
    row.name = "a";
    again.slug = "b";
    store.examStream.push({ examId: "e", seq: 1, payload: { nested: { deep: [1] } } });
    (store.examStream[0].payload as { nested: { deep: number[] } }).nested.deep.push(2);
  }, true);
  assert.equal(serializeStore(store), before);
});

test("store indexes hand out rows through the tracked map (sessionCommands)", () => {
  const { store, ctx } = seeded();
  const exam = store.createExam(ctx, "IDX", "Index", { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "a", display_name: "A" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((row) => row.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  store.acceptCommand(ctx, laptop.session_id, "WARN", "warn-1", { message: "hi" });
  const h = harness(store);
  // Build the command index outside the job, as a read would.
  store.sessionCommands(laptop.session_id);
  const before = serializeStore(store);
  h.job(() => { for (const command of store.sessionCommands(laptop.session_id)) command.status = "expired"; }, true);
  assert.equal(serializeStore(store), before);
});

test("incremental rows reassemble into the store after every batch", async () => {
  const { store, orgId, userId } = seeded();
  const h = harness(store);
  await h.commit();
  h.check("full write");
  h.job(() => { store.orgs.get(orgId)!.name = "x"; });
  let plan = await h.commit();
  assert.equal(plan.upserts.length, 1, "one changed map entry is one row");
  h.check("one entry");
  h.job(() => { store.orgs.delete(orgId); store.orgs.set(orgId, { id: orgId, name: "moved", slug: "m" }); store.users.delete(userId); });
  plan = await h.commit();
  h.check("delete and re-insert keeps map order");
  assert.equal(plan.deletes.length, 1);
  h.job(() => { void store.orgs.get(orgId); for (const _ of store.users.values()) void _; });
  plan = await h.commit();
  assert.equal(plan.upserts.length, 0, "entries only read are not rewritten");
  h.job(() => { store.legalHold.add("x"); store.eventsIngested += 1; store.privacy.policies = {} as never; });
  await h.commit();
  h.check("sets and plain fields");
  h.job(() => { store.memberships.clear(); store.memberships.set("m", { orgId, userId }); });
  await h.commit();
  h.check("cleared map");
});

test("arrays: appends rewrite the last chunk, front trims drop whole chunks, filters stay exact", async () => {
  const { store, orgId } = seeded();
  for (let i = 0; i < CHUNK * 5; i++) store.rawOutbox.push({ eventId: i, offset: i, payload: { i } });
  const h = harness(store);
  await h.commit();
  h.job(() => { store.rawOutbox.push({ eventId: -1, offset: -1, payload: {} }); });
  let plan = await h.commit();
  assert.equal(plan.upserts.length, 1, "an append rewrites one chunk");
  h.check("append");
  h.job(() => { store.rawOutbox.splice(0, CHUNK * 2 + 3); });
  plan = await h.commit();
  assert.equal(plan.upserts.length, 1, "a front trim rewrites only the chunk the array now starts in (#129: no trimmed element stays in it)");
  assert.equal(plan.deletes.length, 2, "and drops the chunks it emptied");
  h.check("front trim");
  h.job(() => { store.rawOutbox = store.rawOutbox.slice(10); store.rawOutbox.push({ eventId: -2, offset: -2, payload: {} }); });
  plan = await h.commit();
  assert.equal(plan.upserts.length, 2, "slice from the front plus an append: the chunk it now starts in and the last one");
  h.check("slice");
  h.job(() => { (store.rawOutbox[5].payload as { i: number }).i = -5; });
  plan = await h.commit();
  assert.equal(plan.upserts.length, 1, "a changed element rewrites its chunk");
  h.check("element change");
  h.job(() => { store.rawOutbox = store.rawOutbox.filter((_, i) => i % 3 === 0); });
  await h.commit();
  h.check("filter");
  h.job(() => { store.rawOutbox.length = 0; store.audit.push({ orgId, action: "a", payload: {} }); });
  await h.commit();
  h.check("emptied");
});

test("changes made through the collections outside a job are written with the next batch", async () => {
  const { store, orgId } = seeded();
  const h = harness(store);
  await h.commit();
  store.orgs.set("outside", { id: "outside", name: "o", slug: "o" });
  store.audit.push({ orgId, action: "outside", payload: {} });
  store.legalHold.add("outside");
  store.eventsIngested = 99;
  store.cursors = new Map([["c", 1]]);
  await h.commit();
  h.check("outside writes");
});

test("rows are sealed and bound to their entity", async () => {
  const { store, orgId } = seeded();
  const h = harness(store);
  await h.commit();
  const rows = [...h.table.values()];
  assert.ok(rows.every((row) => !row.body.includes("staff@example.com") && !row.body.includes("Demo")));
  const org = rows.find((row) => row.collection === "orgs" && row.key === JSON.stringify(orgId))!;
  const user = rows.find((row) => row.collection === "users")!;
  assert.throws(() => openRow(keys, org.collection, org.key, user.body), "a row moved to another entity does not open");
  assert.throws(() => openRow(Keyring.fromSecret("another"), org.collection, org.key, org.body));
  const tampered = org.body.slice(0, -4) + (org.body.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.throws(() => openRow(keys, org.collection, org.key, tampered));
});

test("randomized batches: undo is exact and rows always reassemble into the store", async () => {
  let seed = 91;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
  const { store, orgId } = seeded();
  for (let i = 0; i < 400; i++) store.examStream.push({ examId: "e" + (i % 3), seq: i, payload: { i } });
  const h = harness(store);
  await h.commit();
  let n = 0;
  const ops: Array<() => void> = [
    () => store.orgs.set("k" + Math.floor(random() * 20), { id: "x", name: String(n++), slug: "s" }),
    () => store.orgs.delete("k" + Math.floor(random() * 20)),
    () => { const key = pick([...store.orgs.keys()]); if (key) store.orgs.get(key)!.name = "n" + n++; },
    () => { for (const org of store.orgs.values()) if (random() < 0.2) org.slug = "s" + n++; },
    () => { if (random() < 0.1) store.orgs.clear(); },
    () => store.examStream.push({ examId: "e", seq: n++, payload: { n } }),
    () => store.examStream.splice(0, Math.floor(random() * 150)),
    () => { if (store.examStream.length) (store.examStream[Math.floor(random() * store.examStream.length)].payload as Record<string, number>).v = n++; },
    () => { store.examStream = store.examStream.filter(() => random() < 0.9); },
    () => { store.examStream = store.examStream.slice(Math.floor(random() * 40)); },
    () => store.examStream.shift(),
    () => store.examStream.unshift({ examId: "u", seq: n++, payload: {} }),
    () => { if (store.examStream.length) store.examStream[Math.floor(random() * store.examStream.length)] = { examId: "r", seq: n++, payload: {} }; },
    () => store.legalHold.add("h" + Math.floor(random() * 5)),
    () => store.legalHold.delete("h" + Math.floor(random() * 5)),
    () => { store.eventsIngested += 1; },
    () => { store.clips.planned["p" + Math.floor(random() * 4)] = n++ as never; },
    () => store.audit.push({ orgId, action: "a" + n++, payload: { n } }),
    () => { store.audit = store.audit.slice(Math.floor(random() * 3)); },
  ];
  for (let batch = 0; batch < 150; batch++) {
    const jobs = 1 + Math.floor(random() * 4);
    for (let j = 0; j < jobs; j++) {
      const steps = 1 + Math.floor(random() * 6);
      h.job(() => { for (let s = 0; s < steps; s++) pick(ops)(); }, random() < 0.3);
    }
    await h.commit();
    h.check(`batch ${batch}`);
  }
});
