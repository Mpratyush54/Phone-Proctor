import assert from "node:assert/strict";
import http from "node:http";
import type net from "node:net";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { DurableStore, isCheckpointedRequest } from "../src/db/checkpoint.js";
import { admitMutation } from "../src/admission.js";
import { OidcLogin } from "../src/oidc.js";

/**
 * #135: POST /auth/logout ran inside the checkpointed write and awaited oidc.logoutUrl() there (an
 * identity provider discovery fetch with a 10 s timeout). A slow or unanswering provider held the
 * single write queue: an unrelated write waited 9.9 s. The route is now self-managed: the session is
 * revoked in a short mutate(), the logout URL is worked out outside the write from cached discovery
 * (stale on error, with a short negative cache), and its wait is bounded.
 */

function stubDurable(store: Store) {
  const client = { connect: async () => undefined, end: async () => undefined, on: () => client, query: async () => ({ rows: [] }) };
  const durable = new DurableStore(store, "postgres://unused@127.0.0.1:1/none", "secret", { client: () => client as never, groupCommitMs: 0 });
  (durable as unknown as { owned: boolean }).owned = true;
  return durable;
}

async function listen(server: http.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

test("#135 logout is not checkpointed: it enters the write queue only for the revocation", () => {
  assert.equal(isCheckpointedRequest("POST", "/api/v1/auth/logout"), false);
  assert.equal(isCheckpointedRequest("POST", "/api/v1/auth/logout/"), false, "aliases are classified like Express routes them");
});

test("#135 an unanswering identity provider does not hold the write queue during logout", async () => {
  const hang = http.createServer(() => { /* never answers */ });
  const issuer = await listen(hang);
  const store = new Store("r5");
  const durable = stubDurable(store);
  const staff = await durable.run(() => { const { orgId, userId } = store.seedDev(); return store.createStaffSession(orgId, userId); });
  const live = new LiveDesk(store);
  const app = express();
  app.use(express.json());
  app.use(durable.middleware(admitMutation(store)));
  app.use(createApp(loadConfig({ NODE_ENV: "test", OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s".repeat(32),
    OIDC_REDIRECT_URL: "http://127.0.0.1/cb" } as NodeJS.ProcessEnv), store, live, { mutate: (w) => durable.run(w), inspect: (w) => durable.read(w) }));
  const server = http.createServer(app);
  const base = await listen(server);
  try {
    const t0 = Date.now();
    const logout = fetch(base + "/api/v1/auth/logout", { method: "POST",
      headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" }, body: "{}" });
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    await durable.run(() => { store.audit.push({ orgId: "x", action: "probe", payload: {} }); });
    const waited = Date.now() - started;
    assert.ok(waited < 1_000, `an unrelated write waited ${waited} ms behind a logout`);
    const response = await logout;
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { ok: boolean; logout_url?: string };
    assert.equal(body.ok, true);
    assert.equal(body.logout_url, undefined, "no provider logout URL while the provider does not answer");
    assert.ok(Date.now() - t0 < 5_000, "the logout answer waits only briefly for the provider");
    assert.match(response.headers.get("set-cookie") ?? "", /pp_session=;/);
    assert.equal(store.lookupStaff(staff.raw), null, "the session is revoked");
    // Committed by its own write: the revocation is durable state changed inside a write.
    const again = await fetch(base + "/api/v1/permissions", { headers: { cookie: `pp_session=${staff.raw}` } });
    assert.equal(again.status, 401);
  } finally {
    live.close(); server.closeAllConnections(); server.close(); hang.closeAllConnections(); hang.close(); await durable.close();
  }
});

test("#135 logout still checks the session and the CSRF token", async () => {
  const store = new Store("r5b");
  const durable = stubDurable(store);
  const staff = await durable.run(() => { const { orgId, userId } = store.seedDev(); return store.createStaffSession(orgId, userId); });
  const live = new LiveDesk(store);
  const app = express();
  app.use(express.json());
  app.use(durable.middleware(admitMutation(store)));
  app.use(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, live, { mutate: (w) => durable.run(w), inspect: (w) => durable.read(w) }));
  const server = http.createServer(app);
  const base = await listen(server);
  try {
    const noCsrf = await fetch(base + "/api/v1/auth/logout", { method: "POST", headers: { cookie: `pp_session=${staff.raw}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(noCsrf.status, 403);
    const noSession = await fetch(base + "/api/v1/auth/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(noSession.status, 401);
    assert.ok(store.lookupStaff(staff.raw), "a refused logout leaves the session alone");
    const ok = await fetch(base + "/api/v1/auth/logout", { method: "POST",
      headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" }, body: "{}" });
    assert.equal(ok.status, 200);
    assert.equal(store.lookupStaff(staff.raw), null);
  } finally {
    live.close(); server.closeAllConnections(); server.close(); await durable.close();
  }
});

/** A discovery endpoint whose behaviour the test switches: answer, fail with 500, or never answer. */
async function discoveryServer() {
  const state = { mode: "ok" as "ok" | "fail" | "hang", hits: 0, issuer: "" };
  const server = http.createServer((req, res) => {
    state.hits++;
    if (state.mode === "hang") return;
    if (state.mode === "fail") { res.statusCode = 500; res.end("{}"); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ issuer: state.issuer, authorization_endpoint: state.issuer + "/authorize", token_endpoint: state.issuer + "/token",
      jwks_uri: state.issuer + "/jwks", end_session_endpoint: state.issuer + "/logout" }));
  });
  state.issuer = await listen(server);
  return { state, close: () => { server.closeAllConnections(); server.close(); } };
}

test("#135 discovery: logout uses cached discovery, serves it stale when the provider fails, and does not retry a failure at once", async () => {
  const idp = await discoveryServer();
  let clock = Date.now();
  const cfg = loadConfig({ NODE_ENV: "test", OIDC_ISSUER: idp.state.issuer, OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s".repeat(32),
    OIDC_REDIRECT_URL: "http://127.0.0.1/cb" } as NodeJS.ProcessEnv);
  const login = new OidcLogin(cfg, new Store("d"), { now: () => clock, discoveryTtlMs: 60_000, discoveryRetryMs: 30_000 });
  try {
    assert.match((await login.logoutUrl())!, /\/logout\?client_id=c/);
    assert.equal(idp.state.hits, 1);
    // Fresh cache: no request.
    assert.match((await login.logoutUrl())!, /\/logout/);
    assert.equal(idp.state.hits, 1);
    // Expired and the provider now fails: the stale document is served, for logout and for sign-in.
    clock += 61_000;
    idp.state.mode = "fail";
    assert.equal((await login.config()).end_session_endpoint, idp.state.issuer + "/logout", "sign-in gets the stale document when the provider fails");
    assert.match((await login.logoutUrl())!, /\/logout/, "logout too");
    const afterFailure = idp.state.hits;
    assert.equal(afterFailure, 2);
    // Within the negative cache the provider is not asked again.
    await login.config();
    await login.logoutUrl();
    assert.equal(idp.state.hits, afterFailure, "a failure is not retried within the negative cache");
    // After it, the provider is asked again and a fresh document replaces the stale one.
    clock += 31_000;
    idp.state.mode = "ok";
    await login.config();
    assert.equal(idp.state.hits, afterFailure + 1);
    // Expired again and the provider hangs: logout answers from the cached document at once.
    clock += 61_000;
    idp.state.mode = "hang";
    const t0 = Date.now();
    assert.match((await login.logoutUrl())!, /\/logout/);
    assert.ok(Date.now() - t0 < 200, "logout does not wait for a refresh when a document is cached");
  } finally { idp.close(); }
});

test("#135 discovery: with nothing cached, a failure is remembered briefly and logout's wait is bounded", async () => {
  const idp = await discoveryServer();
  idp.state.mode = "hang";
  let clock = Date.now();
  const cfg = loadConfig({ NODE_ENV: "test", OIDC_ISSUER: idp.state.issuer, OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s".repeat(32),
    OIDC_REDIRECT_URL: "http://127.0.0.1/cb" } as NodeJS.ProcessEnv);
  const login = new OidcLogin(cfg, new Store("e"), { now: () => clock, discoveryRetryMs: 30_000, logoutWaitMs: 300, fetchTimeoutMs: 600 });
  try {
    const t0 = Date.now();
    assert.equal(await login.logoutUrl(), undefined);
    assert.ok(Date.now() - t0 < 550, "logout waits at most logoutWaitMs for discovery");
    await assert.rejects(login.config(), "the shared discovery request times out");
    const hits = idp.state.hits;
    const t1 = Date.now();
    assert.equal(await login.logoutUrl(), undefined);
    await assert.rejects(login.config());
    assert.ok(Date.now() - t1 < 100, "a remembered failure answers at once");
    assert.equal(idp.state.hits, hits, "and asks the provider nothing");
    clock += 31_000;
    idp.state.mode = "ok";
    assert.match((await login.logoutUrl())!, /\/logout/);
  } finally { idp.close(); }
});
