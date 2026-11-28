// #133: POST /auth/logout is checkpointed but called mutate() inside, a nested write refused with 503
// (the staff session stayed live). These tests use the production wiring of runtime.ts: a DurableStore,
// durable.middleware() in front of createApp, mutate: durable.run and inspect: durable.read. With
// TEST_DATABASE_URL they run against PostgreSQL; without it, against the same DurableStore class
// over a stub client (the write queue and nested-write refusal are the same code).
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { DurableStore } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { admitMutation } from "../src/admission.js";

const NESTED = /nested control-plane write/;

async function durableFor(store: Store) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const client = { connect: async () => undefined, end: async () => undefined, on: () => client, query: async () => ({ rows: [] }) };
    const durable = new DurableStore(store, "postgres://unused@127.0.0.1:1/none", "secret", { client: () => client as never, groupCommitMs: 0 });
    (durable as unknown as { owned: boolean }).owned = true;
    return durable;
  }
  await runMigrations(url);
  // Other DB-backed test files may briefly hold the single-writer lock.
  for (let attempt = 0; ; attempt++) {
    const durable = new DurableStore(store, url, "test-encryption-key", { watchdogMs: 0 });
    try { await durable.initialize(); return durable; } catch (error) {
      if (attempt > 150 || !/Another control-plane/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** The runtime.ts wiring, with every mutate() that a handler issues watched for nested refusals. */
async function serve(store: Store, durable: DurableStore, env: Record<string, string> = {}) {
  const nested: string[] = [];
  let current = "";
  const live = new LiveDesk(store);
  const app = express();
  app.use(express.json());
  app.use(durable.middleware(admitMutation(store)));
  const api = createApp(loadConfig({ NODE_ENV: "test", ...env } as NodeJS.ProcessEnv), store, live, {
    mutate: (work) => durable.run(work).catch((error: Error) => { if (NESTED.test(String(error?.message))) nested.push(current); throw error; }),
    inspect: (work) => durable.read(work),
  });
  app.use(api);
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  return {
    base, nested, app: api, setCurrent: (name: string) => { current = name; },
    close: async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

test("#133 staff logout works behind the durable middleware and revokes the session", async () => {
  const store = new Store("j4");
  const durable = await durableFor(store);
  const staff = await durable.run(() => { const { orgId, userId } = store.seedDev(); return store.createStaffSession(orgId, userId); });
  const server = await serve(store, durable);
  try {
    const r = await fetch(server.base + "/api/v1/auth/logout", { method: "POST",
      headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" }, body: "{}" });
    const text = await r.text();
    assert.equal(r.status, 200, text);
    assert.match(r.headers.get("set-cookie") ?? "", /pp_session=;/, "the cookie is cleared");
    assert.equal(store.lookupStaff(staff.raw), null, "session revoked");
    assert.deepEqual(server.nested, []);
    // The revocation was committed with the request (not rolled back): the session stays revoked.
    const again = await fetch(server.base + "/api/v1/permissions", { headers: { cookie: `pp_session=${staff.raw}` } });
    assert.equal(again.status, 401);
  } finally {
    await server.close();
    await durable.close();
  }
});

test("#133 sweep: no API route issues a nested write behind the durable middleware", async () => {
  const store = new Store("sweep");
  const durable = await durableFor(store);
  const ids = await durable.run(() => {
    const { orgId, userId } = store.seedDev();
    const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
    const exam = store.createExam(ctx, "SWEEP" + Date.now(), "Sweep", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
    store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Sweep" }]);
    store.openExam(ctx, exam.id);
    const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-sweep");
    return { orgId, userId, examId: exam.id, enrollmentId: enrollment.id, sessionId: laptop.session_id };
  });
  const server = await serve(store, durable, { LIVEKIT_URL: "ws://127.0.0.1:1", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "s".repeat(40),
    WORKER_SERVICE_TOKEN: "w".repeat(40) });
  const stack = (server.app as unknown as { _router: { stack: Array<{ route?: { path: string | string[]; methods: Record<string, boolean> } }> } })._router.stack;
  const routes = stack.flatMap((layer) => layer.route ? [layer.route.path].flat().flatMap((p) => Object.keys(layer.route!.methods).filter((m) => m !== "_all")
    .map((method) => ({ path: p, method }))) : []).filter((r) => r.path.startsWith("/api/"));
  const param = (route: string, name: string) => {
    if (name === "id") {
      if (/^\/api\/v1\/(exams)\//.test(route)) return ids.examId;
      if (/^\/api\/v1\/(sessions|desktop)\//.test(route)) return ids.sessionId;
      if (/^\/api\/v1\/enrollments\//.test(route)) return ids.enrollmentId;
      return "00000000-0000-4000-8000-000000000001";
    }
    return ({ step: "id_face", questionIndex: "0", alias: "default", userId: ids.userId, enrollmentId: ids.enrollmentId } as Record<string, string>)[name]
      ?? "00000000-0000-4000-8000-000000000002";
  };
  const masked: string[] = [];
  try {
    assert.ok(routes.length > 80, `found ${routes.length} routes`);
    // Every request signs in afresh (exam_admin, recent step-up), so logout or a revocation affects only itself.
    for (const { path, method } of routes) {
      const staff = await durable.run(() => { const s = store.createStaffSession(ids.orgId, ids.userId); store.markStepUp(s.raw); return s; });
      const url = path.replace(/:(\w+)/g, (_m, name: string) => param(path, name));
      server.setCurrent(`${method.toUpperCase()} ${path}`);
      const res = await fetch(server.base + url, { method: method.toUpperCase(), signal: AbortSignal.timeout(10_000),
        headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" },
        ...(method === "get" ? {} : { body: "{}" }) }).catch((error: Error) => ({ status: 0, text: async () => error.name }));
      const text = await res.text();
      // A handler that failed inside its write is masked as this 503 by the middleware.
      if (res.status === 503 && /Changes could not be saved/.test(text)) masked.push(`${method.toUpperCase()} ${path}`);
    }
  } finally {
    await server.close();
    await durable.close();
  }
  assert.deepEqual(server.nested, [], "handlers that issued a nested write");
  assert.deepEqual(masked, [], "checkpointed requests that failed inside their write");
});
