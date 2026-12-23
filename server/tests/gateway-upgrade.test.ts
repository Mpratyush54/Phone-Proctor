import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import { clientAddress, FIRST_MESSAGE_AUTH_MS, PENDING_PER_ADDRESS, startGateway } from "../src/gateway.js";
import { Store } from "../src/store.js";

async function fixture(env: Record<string, string> = {}) {
  const store = new Store("upgrade-pepper");
  const seeded = store.seedDev();
  const staff = store.createStaffSession(seeded.orgId, seeded.userId);
  const context = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(context, "UPG", "Upgrade authentication", {});
  store.importRoster(context, exam.id, [{ student_external_id: "1", display_name: "A" }]);
  store.openExam(context, exam.id);
  const [credential] = [...store.enrollments.values()].map((enrollment) => store.redeemEnrollment(store.issueToken(context, enrollment.id).token, "fingerprint"));
  let mutations = 0;
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) { previous[key] = process.env[key]; process.env[key] = value; }
  const server = startGateway(store, { listen: false, mutate: async (work) => { mutations += 1; return work(); } });
  for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  const url = await new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`ws://127.0.0.1:${(server.address() as { port: number }).port}`)));
  return { store, seeded, staff, context, exam, credential, url, mutations: () => mutations,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function upgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => { ws.terminate(); reject(new Error("upgrade was accepted")); });
    ws.once("unexpected-response", (_req, res) => { resolve(res.statusCode || 0); res.resume(); ws.terminate(); });
    ws.on("error", () => undefined);
  });
}

function open(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  const messages: Array<{ type: string; payload?: { code?: string } }> = [];
  ws.on("message", (data) => messages.push(JSON.parse(String(data))));
  const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
  ws.on("error", () => undefined);
  return new Promise<{ ws: WebSocket; messages: typeof messages; closed: Promise<number> }>((resolve, reject) => {
    ws.once("open", () => resolve({ ws, messages, closed }));
    ws.once("unexpected-response", (_req, res) => reject(new Error("upgrade refused: " + res.statusCode)));
  });
}

function until(messages: Array<{ type: string }>, type: string, ms = 2000) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const check = () => messages.some((m) => m.type === type) ? resolve() : Date.now() - started > ms ? reject(new Error("timeout waiting for " + type)) : setTimeout(check, 10);
    check();
  });
}

function deviceHeaders(credential: { session_id: string; device_credential_id: string; refresh_token: string }) {
  return { "x-session-id": credential.session_id, "x-device-credential-id": credential.device_credential_id, authorization: `Bearer ${credential.refresh_token}` };
}

test("agents can authenticate at the upgrade with device credential headers", async () => {
  const f = await fixture();
  try {
    const { ws, messages, closed } = await open(f.url + "/agent", deviceHeaders(f.credential));
    ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: f.credential }));
    await until(messages, "resumed");
    ws.close();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50)); // let the disconnect write settle
    // Wrong, partial or revoked credentials are refused before a WebSocket exists, and cost no write.
    const before = f.mutations();
    assert.equal(await upgradeStatus(f.url + "/agent", { ...deviceHeaders(f.credential), authorization: "Bearer wrong" }), 401);
    assert.equal(await upgradeStatus(f.url + "/agent", { "x-device-credential-id": f.credential.device_credential_id }), 401);
    assert.equal(await upgradeStatus(f.url + "/agent", { ...deviceHeaders(f.credential), "x-session-id": "00000000-0000-0000-0000-000000000000" }), 401);
    assert.equal(f.mutations(), before);
  } finally { await f.close(); }
});

test("a resume that does not match the upgrade credentials is refused", async () => {
  const f = await fixture();
  try {
    const { ws, messages, closed } = await open(f.url + "/agent", deviceHeaders(f.credential));
    const before = f.mutations();
    ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: { ...f.credential, session_id: "00000000-0000-0000-0000-000000000001" } }));
    assert.equal(await closed, 4401);
    assert.ok(messages.some((m) => m.type === "nack" && m.payload?.code === "AUTH_DENIED"));
    assert.equal(f.mutations(), before);
  } finally { await f.close(); }
});

test("first-message resume stays supported; failed resumes and unauthenticated messages never enter the write queue", async () => {
  const f = await fixture();
  try {
    for (const payload of [{ ...f.credential, refresh_token: "guess" }, { session_id: 1 }, {}]) {
      const { ws, messages, closed } = await open(f.url + "/agent");
      ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
      ws.send(JSON.stringify({ v: 1, type: "resume", payload }));
      assert.equal(await closed, 4401);
      assert.ok(messages.some((m) => m.type === "nack" && m.payload?.code === "AUTH_DENIED"));
    }
    const status = await open(f.url + "/agent");
    status.ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
    status.ws.send(JSON.stringify({ v: 1, type: "agent-status", payload: { observed_lifecycle_state: "READY", allowed_capabilities: [], observation_mode: "x" } }));
    assert.equal(await status.closed, 4401);
    assert.equal(f.mutations(), 0, "no failed or unauthenticated message was serialized as a write");
    assert.equal(f.store.sessions.get(f.credential.session_id)?.connGen, 0);
    // The Python agent's flow: hello, then resume in the first message.
    const agent = await open(f.url + "/agent");
    agent.ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
    agent.ws.send(JSON.stringify({ v: 1, type: "resume", payload: f.credential }));
    await until(agent.messages, "resumed");
    assert.equal(f.mutations(), 1);
    agent.ws.close();
  } finally { await f.close(); }
});

test("unauthenticated agent sockets time out after 3 seconds and are capped per client address", async () => {
  const f = await fixture();
  try {
    const started = Date.now();
    const idle = await open(f.url + "/agent");
    assert.equal(await idle.closed, 4408);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= FIRST_MESSAGE_AUTH_MS - 100 && elapsed < FIRST_MESSAGE_AUTH_MS + 1500, `closed after ${elapsed} ms`);
    const held = [];
    for (let i = 0; i < PENDING_PER_ADDRESS; i += 1) held.push(await open(f.url + "/agent"));
    assert.equal(await upgradeStatus(f.url + "/agent"), 429);
    // Authenticated upgrades are not limited by the unauthenticated cap.
    const authenticated = await open(f.url + "/agent", deviceHeaders(f.credential));
    authenticated.ws.close();
    // A socket that proves its credential frees its pending slot.
    held[0].ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
    held[0].ws.send(JSON.stringify({ v: 1, type: "resume", payload: f.credential }));
    await until(held[0].messages, "resumed");
    const next = await open(f.url + "/agent");
    for (const socket of [...held, next]) socket.ws.terminate();
  } finally { await f.close(); }
});

test("per-address limits follow TRUST_PROXY like Express req.ip", async () => {
  const proxied = await fixture({ TRUST_PROXY: "loopback" });
  try {
    const held = [];
    for (let i = 0; i < PENDING_PER_ADDRESS; i += 1) held.push(await open(proxied.url + "/agent", { "x-forwarded-for": "203.0.113.7" }));
    assert.equal(await upgradeStatus(proxied.url + "/agent", { "x-forwarded-for": "203.0.113.7" }), 429);
    held.push(await open(proxied.url + "/agent", { "x-forwarded-for": "203.0.113.8" }));
    for (const socket of held) socket.ws.terminate();
  } finally { await proxied.close(); }
  const direct = await fixture({ TRUST_PROXY: "false" });
  try {
    const held = [];
    for (let i = 0; i < PENDING_PER_ADDRESS; i += 1) held.push(await open(direct.url + "/agent", { "x-forwarded-for": `198.51.100.${i}` }));
    assert.equal(await upgradeStatus(direct.url + "/agent", { "x-forwarded-for": "198.51.100.99" }), 429, "spoofed X-Forwarded-For is ignored without TRUST_PROXY");
    for (const socket of held) socket.ws.terminate();
  } finally { await direct.close(); }
  const fake = (xff: string, remote: string) => ({ headers: { "x-forwarded-for": xff }, socket: { remoteAddress: remote } }) as unknown as http.IncomingMessage;
  assert.equal(clientAddress("loopback")(fake("203.0.113.7", "127.0.0.1")), "203.0.113.7");
  assert.equal(clientAddress("loopback")(fake("203.0.113.7", "192.0.2.1")), "192.0.2.1");
  assert.equal(clientAddress(false)(fake("203.0.113.7", "127.0.0.1")), "127.0.0.1");
  assert.equal(clientAddress(1)(fake("198.51.100.1, 203.0.113.7", "127.0.0.1")), "203.0.113.7");
});

test("console upgrades require a staff session with the exam in scope; unknown paths are refused", async () => {
  const f = await fixture();
  try {
    const user = f.store.upsertUser("inv@example.edu", "https://idp", "inv", "Invigilator");
    f.store.memberships.set(`${f.seeded.orgId}:${user.id}`, { orgId: f.seeded.orgId, userId: user.id });
    f.store.roles.push({ orgId: f.seeded.orgId, userId: user.id, role: "invigilator" });
    const invigilator = f.store.createStaffSession(f.seeded.orgId, user.id);
    const url = `${f.url}/console?exam_id=${f.exam.id}`;
    assert.equal(await upgradeStatus(url, { cookie: `pp_session=${invigilator.raw}` }), 403);
    f.store.assignStaff(f.context, f.exam.id, user.id, "invigilator");
    const consoleSocket = await open(url, { cookie: `pp_session=${invigilator.raw}` });
    consoleSocket.ws.close();
    assert.equal(await upgradeStatus(`${url}&after_seq=-1`, { cookie: `pp_session=${f.staff.raw}` }), 400);
    assert.equal(await upgradeStatus(f.url + "/elsewhere"), 404);
  } finally { await f.close(); }
});

test("#127 a classroom behind one NAT address: authenticated laptops are never limited per address", async () => {
  const f = await fixture();
  try {
    // 40 more candidates (5x the unauthenticated per-address cap), all from 127.0.0.1, connecting at once.
    const rows = Array.from({ length: 40 }, (_, i) => ({ student_external_id: `nat-${i}`, display_name: `NAT ${i}` }));
    f.store.importRoster(f.context, f.exam.id, rows);
    const creds = [...f.store.enrollments.values()].filter((e) => e.examId === f.exam.id && e.studentExternalId?.startsWith("nat-"))
      .map((e) => f.store.redeemEnrollment(f.store.issueToken(f.context, e.id).token, "fp-" + e.id));
    assert.equal(creds.length, 40);
    const sockets = await Promise.all(creds.map((c) => open(f.url + "/agent", deviceHeaders(c))));
    await Promise.all(sockets.map(async (s, i) => {
      s.ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
      s.ws.send(JSON.stringify({ v: 1, type: "resume", payload: creds[i] }));
      await until(s.messages, "resumed");
    }));
    for (const s of sockets) s.ws.terminate();
  } finally { await f.close(); }
});

test("#127 the unauthenticated per-address and total pending caps are configurable", async () => {
  const f = await fixture({ GATEWAY_PENDING_PER_ADDRESS: "2", GATEWAY_PENDING_TOTAL: "300" });
  try {
    const held = [await open(f.url + "/agent"), await open(f.url + "/agent")];
    assert.equal(await upgradeStatus(f.url + "/agent"), 429);
    for (const socket of held) socket.ws.terminate();
  } finally { await f.close(); }
  const wide = await fixture({ GATEWAY_PENDING_PER_ADDRESS: String(PENDING_PER_ADDRESS + 4) });
  try {
    const held = [];
    for (let i = 0; i < PENDING_PER_ADDRESS + 4; i += 1) held.push(await open(wide.url + "/agent"));
    assert.equal(await upgradeStatus(wide.url + "/agent"), 429);
    for (const socket of held) socket.ws.terminate();
  } finally { await wide.close(); }
});
