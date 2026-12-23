#!/usr/bin/env node
/**
 * Live media from the Rust publisher against a real livekit-server and the real control plane
 * (the Rust counterpart of tests/test_livekit_integration.py).
 *
 *   node e2e/livekit-media.mjs --server <repo>/server --livekit <livekit-server(.exe)> \
 *        --publish <lk_publish(.exe)> --subscribe <lk_subscribe(.exe)> --out <dir>
 *
 * server/tools/livekit-harness.ts runs the control plane (an open exam whose policy publishes
 * camera, screen and microphone over LiveKit, a consenting laptop in the exam) and issues the
 * tokens. The Rust publisher (pp-media, LiveKit SDK) asks the desktop media-token route like the
 * app does and publishes synthetic camera, screen and microphone media; a staff viewer subscribes
 * and counts frames; the media server's signed webhooks reach the control plane, which records
 * STREAM_LOST when the laptop leaves (pause) and STREAM_RESTORED when it returns.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync, openSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith("--") ? [...acc, [v.slice(2), all[i + 1]]] : acc), []));
const OUT = args.out ?? "livekit-media";
mkdirSync(OUT, { recursive: true });
const LK_PORT = Number(args.port ?? 17880);
const KEY = "devkey", SECRET = "secret-secret-secret-secret-secret-0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
  if (!ok) throw new Error(`check failed: ${name} ${detail}`);
}
async function until(what, fn, timeoutMs = 30_000, every = 500) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(every); }
  throw new Error(`timed out waiting for ${what}: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}
function lines(child, onLine) { createInterface({ input: child.stdout }).on("line", onLine); }
async function waitPort(port) {
  await until(`port ${port}`, () => new Promise((resolve) => { const s = net.connect(port, "127.0.0.1", () => { s.end(); resolve(true); }); s.on("error", () => resolve(false)); }), 20_000, 200);
}

const children = [];
async function main() {
  const env = { ...process.env, LIVEKIT_URL: `ws://127.0.0.1:${LK_PORT}`, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET, LOG_LEVEL: "warn" };
  const harness = spawn(process.execPath, ["--import", "tsx", "tools/livekit-harness.ts"], { cwd: args.server, env, stdio: ["pipe", "pipe", "inherit"] });
  children.push(harness);
  const info = await new Promise((resolve, reject) => { createInterface({ input: harness.stdout }).once("line", (l) => resolve(JSON.parse(l))); harness.once("exit", (c) => reject(new Error(`harness exited ${c}`))); });
  check("control plane up", !!info.api, info.api);
  const config = `port: ${LK_PORT}
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: ${LK_PORT + 1}
  udp_port: ${LK_PORT + 2}
  use_external_ip: false
  node_ip: 127.0.0.1
keys:
  ${KEY}: ${SECRET}
webhook:
  api_key: ${KEY}
  urls: ["${info.api}/api/v1/media/livekit-webhook"]
`;
  const lkLog = openSync(join(OUT, "livekit.log"), "w");
  const media = spawn(args.livekit, ["--dev", "--bind", "127.0.0.1", "--config-body", config], { stdio: ["ignore", lkLog, lkLog] });
  children.push(media);
  await waitPort(LK_PORT);
  check("livekit-server up", true, `ws://127.0.0.1:${LK_PORT}`);

  const serverEvents = async () => {
    const r = await fetch(`${info.api}/api/v1/sessions/${info.session_id}`, { headers: { cookie: info.staff.cookie } });
    const body = await r.json();
    return { events: (body.server_events ?? []).filter((e) => e.event_type.startsWith("STREAM_")), tracks: Object.values(body.session?.media?.tracks ?? {}) };
  };

  // The Rust publisher, as the app runs it (desktop media-token route, LiveKit SDK).
  const reports = [];
  let health = {};
  const publisher = spawn(args.publish, [], { env: { ...process.env, PP_API: info.api, PP_SESSION: info.credentials.session_id, PP_DEVICE: info.credentials.device_credential_id, PP_REFRESH: info.credentials.refresh_token, RUST_LOG: "warn" }, stdio: ["pipe", "pipe", "inherit"] });
  children.push(publisher);
  lines(publisher, (l) => { try { const m = JSON.parse(l); if (m.report) reports.push(m); if (m.health) health = m.health; } catch { /* log line */ } });
  await until("publishing camera, screen and microphone", () => health.state === "publishing" && health.published?.length === 3 && health, 45_000);
  check("publisher publishes camera, screen and microphone", true, JSON.stringify(health.published));

  // A staff viewer subscribes and counts what arrives.
  const grant = await (await fetch(`${info.api}/api/v1/exams/${info.exam_id}/media/token`, { method: "POST", headers: { cookie: info.viewer.cookie, "x-csrf-token": info.viewer.csrf } })).json();
  check("staff viewer token", typeof grant.token === "string", grant.identity);
  let seen = {};
  const subscriber = spawn(args.subscribe, [grant.url, grant.token, "25"], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(subscriber);
  lines(subscriber, (l) => { try { seen = JSON.parse(l); } catch { /* log line */ } });
  await until("frames at the viewer", () => (seen.counts?.camera ?? 0) >= 40 && (seen.counts?.screen ?? 0) >= 5 && (seen.counts?.microphone ?? 0) >= 100 && seen, 40_000, 1000);
  check("viewer receives the laptop's camera, screen and microphone", true, JSON.stringify(seen.counts));
  check("camera published with simulcast layers", seen.simulcast?.camera === true, JSON.stringify(seen.simulcast));
  const identity = new RegExp(`^${info.session_id}:${info.credentials.device_credential_id}:laptop:[0-9a-f]{12}$`);
  check("one laptop identity per token (#129)", [...(seen.identities ?? [])].length >= 1 && seen.identities.every((i) => identity.test(i)), JSON.stringify(seen.identities));
  const { tracks } = await until("tracks recorded by the control plane", async () => { const s = await serverEvents(); return s.tracks.filter((t) => t.live).length >= 3 && s; }, 20_000);
  check("the control plane recorded the live tracks (signed webhooks)", true, JSON.stringify(tracks.map((t) => `${t.kind}:${t.source}:${t.live}`)));

  // The laptop leaves the active state (pause): every track goes, the control plane raises STREAM_LOST.
  publisher.stdin.write("pause\n");
  const both = ["laptop:camera", "laptop:screen_share"];
  const streams = (events, kind) => new Set(events.filter((e) => e.event_type === kind).map((e) => e.details.stream));
  await until("STREAM_LOST for camera and screen", async () => { const { events } = await serverEvents(); const s = streams(events, "STREAM_LOST"); return both.every((b) => s.has(b)); }, 30_000);
  check("leaving unpublishes: STREAM_LOST", true);
  publisher.stdin.write("resume\n");
  await until("STREAM_RESTORED for camera and screen", async () => { const { events } = await serverEvents(); const s = streams(events, "STREAM_RESTORED"); return both.every((b) => s.has(b)); }, 45_000);
  check("returning republishes: STREAM_RESTORED", true);
  const unavailable = reports.filter((r) => r.report === "OBSERVATION_UNAVAILABLE");
  check("no media outage reported", unavailable.length === 0, JSON.stringify(unavailable));
  const publishing = reports.filter((r) => r.report === "MEDIA_PUBLISHING").map((r) => r.payload.sources.join("+"));
  check("MEDIA_PUBLISHING journaled on start, pause and resume", publishing.includes("camera+screen+microphone") && publishing.includes(""), JSON.stringify(publishing));
  publisher.stdin.write("stop\n");
  const { events } = await serverEvents();
  writeFileSync(join(OUT, "result.json"), JSON.stringify({ ok: true, results, health, viewer: seen, events, reports }, null, 2));
}

main().then(() => { console.log("LIVEKIT MEDIA OK"); }).catch((e) => {
  console.error("LIVEKIT MEDIA FAILED:", e.message);
  writeFileSync(join(OUT, "result.json"), JSON.stringify({ ok: false, error: e.message, results }, null, 2));
  process.exitCode = 1;
}).finally(async () => {
  for (const child of children.reverse()) { try { child.kill(); } catch { /* gone */ } }
  await sleep(500);
  process.exit(process.exitCode ?? 0);
});
