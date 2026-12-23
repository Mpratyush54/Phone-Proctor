import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import express from "express";
import { createApp, createAttemptGuard } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { DurableStore } from "../src/db/checkpoint.js";
import { admitMutation } from "../src/admission.js";

/**
 * Round-6 correctness judge F3 (comment on #137): POST /auth/logout is self-managed (no queue
 * admission) and checked who was asking only inside its write, so anonymous logouts each took a
 * write-queue slot and ran a transaction. Now the caller is checked before the write (and again
 * inside it), and the write uses the staff lane with the usual queue wait.
 */
test("#137 F3 anonymous logouts do not enter the write queue", async () => {
  const store = new Store("f3");
  // The DurableStore over a stub client whose statements take 20 ms (a loaded database).
  const client = { connect: async () => undefined, end: async () => undefined, on: () => client,
    query: async () => { await new Promise((r) => setTimeout(r, 20)); return { rows: [] }; } };
  const durable = new DurableStore(store, "postgres://unused@127.0.0.1:1/none", "secret", { client: () => client as never, groupCommitMs: 0 } as never);
  (durable as unknown as { owned: boolean }).owned = true;
  const app = express();
  app.use(express.json());
  app.use(createAttemptGuard(store));
  app.use(durable.middleware(admitMutation(store)));
  app.use(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, new LiveDesk(store), {
    mutate: (work, lane, options) => durable.run(work, lane, options), inspect: (work) => durable.read(work) }));
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  try {
    const stats = (durable as unknown as { stats: { batches: number } }).stats;
    const before = stats.batches;
    const anon = Array.from({ length: 120 }, () => fetch(base + "/auth/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      .then((r) => r.status).catch(() => -1));
    await new Promise((r) => setTimeout(r, 100));
    const write = await durable.run(() => "ok", "normal", { maxWaitMs: 7_000 }).then(() => 200, () => 503);
    const statuses = await Promise.all(anon);
    assert.equal(write, 200, "another write is not refused while anonymous logouts arrive");
    assert.ok(statuses.every((status) => status === 401 || status === 429), `every anonymous logout is refused: ${[...new Set(statuses)]}`);
    assert.ok(stats.batches - before <= 1, `anonymous logouts ran ${stats.batches - before} write transactions`);
  } finally { server.closeAllConnections(); server.close(); }
});

test("#137 F3 the logout write names its lane and queue wait, and the runtime passes them on", () => {
  const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
  const route = app.slice(app.indexOf('app.post("/api/v1/auth/logout"'), app.indexOf('app.post("/api/v1/auth/step-up"'));
  assert.ok(route.indexOf("staffFrom(req)") < route.indexOf("await mutate("), "the caller is checked before the write");
  assert.match(route, /"normal", \{ maxWaitMs: QUEUE_MAX_WAIT_MS \}/);
  assert.match(readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8"), /durable\.run\(work, lane, options\)/);
});
