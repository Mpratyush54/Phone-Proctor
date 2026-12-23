import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import { startGateway } from "../src/gateway.js";
import { Store } from "../src/store.js";

async function fixture() {
  const store = new Store();
  const seeded = store.seedDev();
  const staff = store.createStaffSession(seeded.orgId, seeded.userId);
  const context = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(context, "AUTH", "Gateway authentication", {});
  store.importRoster(context, exam.id, [{ student_external_id: "1", display_name: "A" }, { student_external_id: "2", display_name: "B" }]);
  store.openExam(context, exam.id); // enrollment can only be redeemed while the exam is OPEN
  const credentials = [...store.enrollments.values()].map((enrollment) => store.redeemEnrollment(store.issueToken(context, enrollment.id).token, "fingerprint"));
  const server = startGateway(store, { listen: false });
  const url = await new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`ws://127.0.0.1:${(server.address() as { port: number }).port}`)));
  return { store, staff, context, exam, credentials, url, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function waitClose(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { ws.terminate(); reject(new Error("connection was not closed after denied authorization")); }, 2000);
    ws.once("close", (code) => { clearTimeout(timeout); resolve(code); });
    ws.once("error", (error) => { clearTimeout(timeout); reject(error); });
  });
}

/** HTTP status of a refused upgrade; fails if the WebSocket opens. */
function upgradeStatus(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => { ws.terminate(); reject(new Error("upgrade was accepted")); });
    ws.once("unexpected-response", (_req, res) => { resolve(res.statusCode || 0); res.resume(); ws.terminate(); });
    ws.on("error", () => undefined);
  });
}

async function connect(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  return ws;
}

async function resume(url: string, credential: Record<string, unknown>) {
  const ws = await connect(url);
  const messages: Array<{ type: string; payload?: { code?: string } }> = [];
  ws.on("message", (data) => messages.push(JSON.parse(String(data))));
  const closed = waitClose(ws);
  ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
  ws.send(JSON.stringify({ v: 1, type: "resume", payload: credential }));
  return { code: await closed, messages };
}

test("agent resume denies guessed IDs, wrong secrets, mismatched session and phone credentials", async () => {
  const f = await fixture();
  try {
    const [laptop, otherLaptop] = f.credentials;
    const paired = f.store.redeemPhonePairing(laptop.session_id, f.store.issuePairingToken(f.context, laptop.session_id).token);
    const invalid = [
      { ...laptop, refresh_token: undefined },
      { ...laptop, refresh_token: "wrong-secret" },
      { ...laptop, device_credential_id: "00000000-0000-0000-0000-000000000099" },
      { ...laptop, session_id: otherLaptop.session_id },
      paired,
    ];
    for (const payload of invalid) {
      const result = await resume(f.url, payload);
      assert.equal(result.code, 4401);
      assert.ok(result.messages.some((message) => message.type === "nack" && message.payload?.code === "AUTH_DENIED"));
      assert.equal(result.messages.some((message) => message.type === "resumed"), false);
    }
    assert.equal(f.store.sessions.get(laptop.session_id)?.connectivity, "offline");
    assert.equal(f.store.sessions.get(laptop.session_id)?.connGen, 0);
  } finally { await f.close(); }
});

test("console stream rejects unauthenticated, cross-tenant, revoked and disallowed-origin viewers", async () => {
  const f = await fixture();
  try {
    const other = f.store.createOrg("Other", "other-gateway");
    const user = f.store.upsertUser("other@example.com", "issuer", "other", "Other");
    f.store.memberships.set(`${other.id}:${user.id}`, { orgId: other.id, userId: user.id });
    f.store.roles.push({ orgId: other.id, userId: user.id, role: "exam_admin" });
    const outsider = f.store.createStaffSession(other.id, user.id);
    const revoked = f.store.createStaffSession(f.context.orgId, f.context.userId);
    f.store.logout(revoked.raw);
    // Denied at the HTTP upgrade (#79): no WebSocket is opened, so nothing can be streamed.
    for (const [headers, status] of [[undefined, 401], [{ cookie: `pp_session=${outsider.raw}` }, 403], [{ cookie: `pp_session=${revoked.raw}` }, 401],
      [{ cookie: `pp_session=${f.staff.raw}`, origin: "https://untrusted.example" }, 403]] as const) {
      assert.equal(await upgradeStatus(`${f.url}/console?exam_id=${f.exam.id}`, headers), status);
    }
  } finally { await f.close(); }
});

test("revoking an authenticated laptop closes its existing connection before more commands", async () => {
  const f = await fixture();
  try {
    const credential = f.credentials[0];
    const ws = await connect(f.url);
    const resumed = new Promise<void>((resolve) => ws.on("message", (data) => { if (JSON.parse(String(data)).type === "resumed") resolve(); }));
    ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: credential }));
    await resumed;
    const closed = waitClose(ws);
    f.store.devices.get(credential.device_credential_id)!.revoked = true;
    assert.equal(await closed, 4401);
  } finally { await f.close(); }
});
