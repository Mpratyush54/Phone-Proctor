import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { captureStore, restoreStore, sealState, openState, DurableStore } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { enqueuePersist } from "../src/db/persist.js";

test("checkpoint restores nested mutations and keeps protected state encrypted", () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const before = captureStore(store);
  const sealed = sealState(before, "a test encryption secret");
  assert.ok(!sealed.includes("staff@example.com"));
  assert.throws(() => openState(sealed, "wrong secret"));
  const changed = sealed.slice(0, -4) + "AAAA";
  assert.throws(() => openState(changed, "a test encryption secret"));
  store.orgs.get(seeded.orgId)!.name = "changed";
  store.orgs.clear();
  restoreStore(store, openState(sealed, "a test encryption secret"));
  assert.equal(store.orgs.get(seeded.orgId)?.name, "Demo Org");
  assert.equal(store.pepper, "pepper");
  assert.throws(() => restoreStore(store, {}));
});

test("PostgreSQL checkpoint rolls back failures, excludes second writer and survives restart", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  // Deliberately separate from DATABASE_URL to prevent tests altering a running app.
  await runMigrations(url);
  const store = new Store("test-pepper");
  const durable = new DurableStore(store, url, "test-encryption-key");
  await durable.initialize();
  const initial = store.orgs.size;
  await assert.rejects(durable.run(() => { store.createOrg("rolled back", "rollback"); throw new Error("failure"); }));
  assert.equal(store.orgs.size, initial);
  await assert.rejects(durable.run(() => {
    store.createOrg("SQL failure", "sql-failure");
    enqueuePersist(async () => { throw new Error("simulated database write failure"); });
  }), /simulated database/);
  assert.equal(store.orgs.size, initial, "failed queued persistence must roll back memory and reject acknowledgment");
  const org = await durable.run(() => store.createOrg("Recovery test", `recovery-${Date.now()}`));
  const second = new DurableStore(new Store("test-pepper"), url, "test-encryption-key");
  await assert.rejects(second.initialize(), /Another control-plane/);
  await durable.close();
  const recovered = new Store("test-pepper");
  const reopened = new DurableStore(recovered, url, "test-encryption-key");
  try {
    await reopened.initialize();
    assert.deepEqual(recovered.orgs.get(org.id), org);
  } finally { await reopened.close(); }
});

test("an upgrade starts on a checkpoint written before new state existed (maps and sets default empty, config is not state)", () => {
  // Found on a real upgrade: the network-lock work added a config field to Store and every
  // existing deployment failed to start with "checkpoint missing state: networkDevelopment".
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const old = captureStore(store) as Record<string, unknown>;
  assert.equal("networkDevelopment" in old, false, "configuration is never checkpointed");
  const added = Object.keys(old).filter((key) => {
    const value = (store as unknown as Record<string, unknown>)[key];
    return value instanceof Map || value instanceof Set;
  });
  assert.ok(added.length > 5);
  for (const key of added.filter((key) => key !== "orgs")) delete old[key];
  const fresh = new Store("pepper");
  fresh.networkDevelopment = true;
  restoreStore(fresh, old);
  assert.equal(fresh.orgs.get(seeded.orgId)?.name, "Demo Org");
  assert.equal(fresh.networkDevelopment, true, "restore leaves configuration alone");
  const scalar = Object.keys(old).find((key) => typeof old[key] !== "object" || Array.isArray(old[key]));
  if (scalar) {
    const broken = { ...old };
    delete broken[scalar];
    assert.throws(() => restoreStore(new Store("pepper"), broken), /checkpoint missing state/);
  }
});
