// Candidate sign-in through the production wiring of runtime.ts: the attempt guard (which checks the
// password) ahead of durable.middleware(admitMutation()), then createApp with mutate: durable.run.
// With TEST_DATABASE_URL it runs against PostgreSQL and also restarts from the checkpoint; without
// it, the same DurableStore over a stub client.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { createApp, createAttemptGuard } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { DurableStore } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { admitMutation } from "../src/admission.js";

async function durableFor(store: Store) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const client = { connect: async () => undefined, end: async () => undefined, on: () => client, query: async () => ({ rows: [] }) };
    const durable = new DurableStore(store, "postgres://unused@127.0.0.1:1/none", "secret", { client: () => client as never, groupCommitMs: 0 });
    (durable as unknown as { owned: boolean }).owned = true;
    return durable;
  }
  await runMigrations(url);
  for (let attempt = 0; ; attempt++) {
    const durable = new DurableStore(store, url, "test-encryption-key", { watchdogMs: 0 });
    try { await durable.initialize(); return durable; } catch (error) {
      if (attempt > 150 || !/Another control-plane/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function serve(store: Store, durable: DurableStore) {
  const live = new LiveDesk(store);
  const attemptGuard = createAttemptGuard(store);
  const app = express();
  app.use(express.json());
  app.use(attemptGuard);
  app.use(durable.middleware(admitMutation(store)));
  app.use(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, live, {
    mutate: (work, lane, options) => durable.run(work, lane, options), inspect: (work) => durable.read(work), attemptGuard }));
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

test("sign-in, handoff and reset work through the write queue and the credential survives a restart", async () => {
  const store = new Store("durable-login");
  const durable = await durableFor(store);
  let running = await serve(store, durable);
  let restarted: { durable: DurableStore; close: () => Promise<void> } | undefined;
  try {
    const { orgId, userId, exam, ctx } = await durable.run(() => {
      const seeded = store.seedDev();
      const context = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
      const created = store.createExam(context, "DUR" + Date.now(), "Durable sign-in", { camera: true });
      store.assessments.set(created.id, { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false, questions: [{ type: "written", prompt: "Explain." }] });
      store.importRoster(context, created.id, [{ student_external_id: "D1", display_name: "Durable candidate" }]);
      store.openExam(context, created.id);
      return { ...seeded, exam: created, ctx: context };
    });
    const staff = await durable.run(() => store.createStaffSession(orgId, userId));
    void ctx;
    const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
    const post = async (path: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) => {
      const response = await fetch(running.base + path, { method: "POST", headers, body: JSON.stringify(body) });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
    };
    const generated = await post(`/exams/${exam.id}/candidate-credentials`, {}, staffHeaders);
    assert.equal(generated.status, 201, JSON.stringify(generated.body));
    const password = generated.body.items[0].password as string;
    // A wrong password is refused before the queue; the right one is admitted and enrolls the laptop.
    assert.equal((await post("/candidate/sign-in", { user_id: "D1", password: "0000-0000" === password ? "1111-1111" : "0000-0000" })).status, 401);
    const signed = await post("/candidate/sign-in", { user_id: "d1", password });
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    const device = { authorization: `Bearer ${signed.body.refresh_token}`, "x-device-credential-id": signed.body.device_credential_id, "content-type": "application/json" };
    const proof = (await post(`/desktop/${signed.body.session_id}/open`, {}, device)).body.desktop_proof;
    const handoff = await post(`/desktop/${signed.body.session_id}/candidate-handoff`, {}, device);
    assert.equal(handoff.status, 201, JSON.stringify(handoff.body));
    const joined = await post("/candidate/join", { handoff: handoff.body.handoff }, { "x-exam-desktop": proof, "content-type": "application/json" });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    // A reset (passwords hashed before the queue) replaces the password.
    const enrollmentId = generated.body.items[0].enrollment_id;
    const reset = await post(`/exams/${exam.id}/candidate-credentials/${enrollmentId}/reset`, {}, staffHeaders);
    assert.equal(reset.status, 201, JSON.stringify(reset.body));
    if (reset.body.password !== password) assert.equal((await post("/candidate/sign-in", { user_id: "D1", password })).status, 401);
    if (!process.env.TEST_DATABASE_URL) return;
    // Restart from the checkpoint: the credential (hash only) is durable.
    await running.close();
    await durable.close();
    const fresh = new Store("durable-login");
    const next = await durableFor(fresh);
    running = await serve(fresh, next);
    restarted = { durable: next, close: running.close };
    assert.equal([...fresh.candidateCredentials.values()].filter((c) => c.orgId === orgId).length, 1);
    const again = await post("/candidate/sign-in", { user_id: "D1", password: reset.body.password, devices: [{ session_id: signed.body.session_id,
      device_credential_id: signed.body.device_credential_id, refresh_token: signed.body.refresh_token }] });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.reused, true, "the laptop's saved credential survives the restart too");
  } finally {
    await running.close();
    if (restarted) await restarted.durable.close(); else await durable.close();
  }
});
