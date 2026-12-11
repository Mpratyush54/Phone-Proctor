// #154 item 3: in an end-of-exam burst a candidate's submit waits longer in the write queue than
// other writes before it is shed, and a repeated submit (the page retries after 503 OVERLOADED or
// a lost response) is idempotent: the same receipt, nothing changed.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { checkpointMiddleware, QUEUE_MAX_WAIT_MS, SUBMIT_QUEUE_MAX_WAIT_MS, type RunOptions } from "../src/db/checkpoint.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { startedCandidate } from "./helpers/candidate.js";

delete process.env.DATABASE_URL;

async function waits(paths: Array<[string, string]>) {
  const seen: Array<number | undefined> = [];
  const gate = {
    run: (operation: () => unknown, _lane: string, options: RunOptions) => { seen.push(options.maxWaitMs); return Promise.resolve(operation()); },
    read: (w: () => unknown) => Promise.resolve(w()),
  };
  const app = express();
  app.use(checkpointMiddleware(gate as never));
  app.use((_req, res) => { res.json({ ok: true }); });
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    for (const [method, path] of paths) await (await fetch(`http://127.0.0.1:${port}${path}`, { method })).text();
  } finally { server.close(); }
  return seen;
}

test("#154: a candidate submit may wait SUBMIT_QUEUE_MAX_WAIT_MS in the write queue; every other write keeps QUEUE_MAX_WAIT_MS", async () => {
  assert.ok(SUBMIT_QUEUE_MAX_WAIT_MS > QUEUE_MAX_WAIT_MS);
  assert.ok(SUBMIT_QUEUE_MAX_WAIT_MS <= 20_000, "under the page's 30 s submit timeout, with room for the transaction");
  const seen = await waits([
    ["POST", "/api/v1/candidate/submit"],
    ["POST", "/API/v1/candidate/submit/"],
    ["PATCH", "/api/v1/candidate/answer"],
    ["POST", "/api/v1/candidate/open"],
    ["POST", "/api/v1/candidate/signal"],
  ]);
  assert.deepEqual(seen, [SUBMIT_QUEUE_MAX_WAIT_MS, SUBMIT_QUEUE_MAX_WAIT_MS, QUEUE_MAX_WAIT_MS, QUEUE_MAX_WAIT_MS, QUEUE_MAX_WAIT_MS]);
});

async function serve(store: Store) {
  const live = new LiveDesk(store);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, live));
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address() as { port: number };
  return { base: `http://127.0.0.1:${address.port}/api/v1`,
    close: async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

test("#154: a repeated submit (the page retrying) returns the same receipt and changes nothing; also after the session ended", async () => {
  const store = new Store("pepper");
  const { base, close } = await serve(store);
  try {
    const { candidate, answer, attempt, session } = await startedCandidate(store, base);
    await answer(0, "my answer");
    const version = store.examAttempts.get(attempt.enrollmentId)!.version;
    const first = await candidate("submit", "POST", { version });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const receipt = first.json.receipt;
    assert.ok(receipt?.id);
    const after = structuredClone(store.examAttempts.get(attempt.enrollmentId));
    const events = session.timeline?.length ?? 0;
    // The first response was lost or the page retried: the same request again, and a stale version too.
    for (const body of [{ version }, { version: version - 1 }]) {
      const again = await candidate("submit", "POST", body);
      assert.equal(again.status, 200, JSON.stringify(again.json));
      assert.deepEqual(again.json.receipt, receipt, "the stored receipt, not a new one");
    }
    assert.deepEqual(store.examAttempts.get(attempt.enrollmentId), after, "the attempt is unchanged");
    assert.equal(session.timeline?.length ?? 0, events, "nothing more on the timeline");
    assert.equal(store.sessions.get(session.id)?.desired, "ENDED");
  } finally { await close(); }
});
