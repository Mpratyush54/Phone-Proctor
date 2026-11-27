import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { Express } from "express";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { LAPTOP_MEDIA_ROUTES, PHONE_MEDIA_ROUTES } from "../src/media.js";

/** #111: the example ingress must send every laptop route through the managed-desktop (mTLS) location, and phones around it. */

const here = path.dirname(fileURLToPath(import.meta.url));
const example = readFileSync(path.join(here, "../../infra/managed-desktop.nginx.conf.example"), "utf8");
const SAMPLE = "8b1f7d0e-3c1a-4d55-9a65-2f7c6e0d9a11";

/** The `location ~ <regex>` block that carries the desktop trust headers. */
function managedLocation() {
  const blocks = [...example.matchAll(/location\s+~\s+(\S+)\s*\{([\s\S]*?)\r?\n {4}\}/g)];
  const managed = blocks.filter(([, , body]) => /ssl_client_verify/.test(body) && /X-Desktop-Client-Fingerprint \$ssl_client_fingerprint/.test(body));
  assert.equal(managed.length, 1, "exactly one regex location forwards the client certificate");
  return new RegExp(managed[0][1]);
}

const concrete = (route: string) => route.replace(/:id/g, SAMPLE);

/** Every route path the application registers. */
function appRoutes(app: Express) {
  const out: { method: string; path: string }[] = [];
  const walk = (stack: any[]) => {
    for (const layer of stack) {
      if (layer.route?.path && typeof layer.route.path === "string") {
        for (const method of Object.keys(layer.route.methods)) out.push({ method: method.toUpperCase(), path: layer.route.path });
      } else if (layer.handle?.stack) walk(layer.handle.stack);
    }
  };
  walk((app as any)._router?.stack ?? (app as any).router?.stack ?? []);
  return out;
}

test("nginx example: laptop routes use the managed-desktop location; the phone's media token does not", () => {
  const managed = managedLocation();
  const laptop = [...LAPTOP_MEDIA_ROUTES.map(([, route]) => route), "/api/v1/desktop/:id/open", "/api/v1/enroll", "/api/v1/candidate/join", "/api/v1/candidate/beacon-schedule"];
  for (const route of laptop) assert.ok(managed.test(concrete(route)), `${route} must be routed through the managed-desktop location`);
  for (const [, route] of PHONE_MEDIA_ROUTES) assert.equal(managed.test(concrete(route)), false, `${route} must not require a desktop certificate`);
  assert.equal(managed.test(`/api/v1/sessions/${SAMPLE}/phone-snapshots`), false);

  // The server's own route table: every laptop-only route (beacon, screen code, the laptop media
  // token) is registered under a managed path, so the example and the server cannot drift apart.
  const routes = appRoutes(createApp(loadConfig({ NODE_ENV: "test" }), new Store()));
  assert.ok(routes.length > 20, "route table readable");
  for (const [method, route] of LAPTOP_MEDIA_ROUTES) {
    assert.ok(routes.some((r) => r.method === method && r.path === route), `${method} ${route} is registered`);
  }
  const laptopOnly = routes.filter((r) => !r.path.startsWith("/api/v1/exams/") && (/beacon-schedule|screen-code/.test(r.path) || r.path.startsWith("/api/v1/desktop/")));
  assert.ok(laptopOnly.length >= LAPTOP_MEDIA_ROUTES.length);
  for (const r of laptopOnly) assert.ok(managed.test(concrete(r.path)), `${r.method} ${r.path} must be in the managed-desktop location`);
  const mediaTokens = routes.filter((r) => r.path.endsWith("/media/token") && !r.path.startsWith("/api/v1/exams/"));
  assert.deepEqual(mediaTokens.map((r) => r.path).sort(), [...LAPTOP_MEDIA_ROUTES, ...PHONE_MEDIA_ROUTES].map(([, p]) => p).filter((p) => p.endsWith("/media/token")).sort());
});

test("nginx example: the console push socket upgrades, survives long idle periods and overwrites X-Forwarded-For", () => {
  const block = /location = \/console \{([\s\S]*?)\r?\n {4}\}/.exec(example)?.[1];
  assert.ok(block, "a /console location exists");
  assert.match(block, /proxy_http_version 1\.1;/);
  assert.match(block, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(block, /proxy_set_header Connection \$phone_proctor_connection;/);
  assert.match(example, /map \$http_upgrade \$phone_proctor_connection \{\s*default upgrade;/);
  // Overwritten, never appended ($proxy_add_x_forwarded_for would let a client choose its address).
  assert.match(block, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.doesNotMatch(block, /proxy_add_x_forwarded_for/);
  // Gateway heartbeats are every 15 s: both directions must outlive them by far.
  for (const name of ["proxy_read_timeout", "proxy_send_timeout"]) {
    const value = new RegExp(`${name} (\\d+)([smh]);`).exec(block);
    assert.ok(value, `${name} is set`);
    const seconds = Number(value[1]) * ({ s: 1, m: 60, h: 3600 } as Record<string, number>)[value[2]];
    assert.ok(seconds >= 60, `${name} outlives the 15 s heartbeat`);
  }
  assert.match(block, /proxy_buffering off;/);
  assert.match(block, /X-Desktop-Client-Fingerprint "";/, "no desktop trust headers reach the console socket");
  assert.match(block, /proxy_pass http:\/\/127\.0\.0\.1:8081;/);
});
