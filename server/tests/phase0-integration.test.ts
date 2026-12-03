// Regressions for the seams between the Phase 0 security, durability and flow changes.
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import { startGateway, EVENT_BYTES_BURST } from "../src/gateway.js";
import type { Request } from "express";
import { admitMutation } from "../src/admission.js";
import { tickDue } from "../src/worker.js";
import { Store, type StaffContext } from "../src/store.js";

function fakeRequest(path: string, headers: Record<string, string> = {}, remoteAddress = "127.0.0.1"): Request {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { path, body: {}, headers: lower, socket: { remoteAddress }, get: (name: string) => lower[name.toLowerCase()] } as unknown as Request;
}

function pairedPhone() {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)! as StaffContext;
  const exam = store.createExam(ctx, "INT1", "Exam", { camera: true, phone_evidence: true });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Ada Lovelace" }]);
  const enrollment = [...store.enrollments.values()].at(-1)!;
  const cred = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(cred.session_id)!;
  const phone = store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
  return { store, session, phone, cred };
}

test("phone-unpair passes the write admission gate with a valid phone credential only", () => {
  const { store, session, phone } = pairedPhone();
  const admit = admitMutation(store);
  const path = `/api/v1/sessions/${session.id}/phone-unpair`;
  const ok = admit(fakeRequest(path, { authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id }));
  assert.ok("lane" in ok, "valid phone credential must be admitted");
  const bad = admit(fakeRequest(path, { authorization: "Bearer wrong", "x-device-credential-id": phone.device_credential_id }));
  assert.ok("status" in bad && bad.status === 401);
});

test("dev-login admission does not trust loopback when the request came through a proxy", () => {
  const admit = admitMutation(new Store("pepper"));
  const proxied = admit(fakeRequest("/api/v1/auth/dev-login", { "x-forwarded-for": "203.0.113.9" }));
  assert.ok("status" in proxied && proxied.status === 401);
  const direct = admit(fakeRequest("/api/v1/auth/dev-login"));
  assert.ok("lane" in direct);
  const withSecret = admit(fakeRequest("/api/v1/auth/dev-login", { "x-forwarded-for": "203.0.113.9", "x-dev-login-secret": "s".repeat(20) }));
  assert.ok("lane" in withSecret, "the route itself verifies the secret value");
});

test("the worker wakes up for a paired phone that stopped polling", () => {
  const { store, session } = pairedPhone();
  Object.assign(session, { desired: "IN_EXAM", observed: "IN_EXAM", phoneSeenAt: 1_000_000 });
  assert.equal(tickDue(store, 1_000_000 + 5_000), false);
  assert.equal(tickDue(store, 1_000_000 + 25_000), true);
  store.sweepPhones(1_000_000 + 25_000);
  assert.equal(tickDue(store, 1_000_000 + 30_000), false, "already flagged sessions are not due again");
});

test("per-capability review counters survive event compaction", () => {
  const { store, session } = pairedPhone();
  const total = 3_000;
  for (let i = 1; i <= total; i++) {
    store.ingestEvent(session.id, i, "batch" + i, "a".repeat(64), { event_type: "OBSERVATION_UNAVAILABLE", capability: i % 2 ? "screen" : "workspace" });
  }
  store.ingestEvent(session.id, total + 1, "face", "a".repeat(64), { event_type: "FACE_ABSENT" });
  store.compactEvents();
  assert.ok(store.recentEvents(session.id, Number.MAX_SAFE_INTEGER).length < total, "memory keeps only a window");
  const summary = store.cameraSummary(session.id);
  assert.equal(summary.screenUnavailable, total / 2);
  assert.equal(summary.workspaceUnavailable, total / 2);
  assert.equal(summary.absence, 1);
  assert.equal(summary.unavailable, 0, "screen and workspace loss are not filed under camera");
});

test("gateway throttling tells the agent when to retry, and a reconnect does not refill the budget", async () => {
  const { store, cred } = pairedPhone();
  const server = startGateway(store, { listen: false });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((r) => ws.once("open", r));
    const inbox: Array<Record<string, any>> = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (d) => { inbox.push(JSON.parse(String(d))); waiters.splice(0).forEach((w) => w()); });
    const next = async (...types: string[]) => {
      for (;;) {
        const i = inbox.findIndex((m) => types.includes(m.type));
        if (i >= 0) return inbox.splice(i, 1)[0];
        await new Promise<void>((r) => waiters.push(r));
      }
    };
    ws.send(JSON.stringify({ v: 1, type: "hello" }));
    await next("hello-ok");
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: { session_id: cred.session_id, device_credential_id: cred.device_credential_id, refresh_token: cred.refresh_token } }));
    await next("resumed");
    return { ws, next };
  };
  const blob = "x".repeat(15_000);
  let seq = 0;
  const send = (ws: WebSocket) => { seq += 1; ws.send(JSON.stringify({ v: 1, type: "event", seq_no: seq, batch_id: "rl" + seq, payload_hash: "a".repeat(64), payload: { event_type: "METRICS", blob } })); };
  const first = await connect();
  try {
    let nack: Record<string, any> | undefined;
    for (let i = 0; i < Math.ceil(EVENT_BYTES_BURST / 15_000) + 5 && !nack; i++) {
      send(first.ws);
      const reply = await first.next("ack", "nack");
      if (reply.type === "nack") nack = reply;
    }
    assert.ok(nack, "the burst budget is enforced");
    assert.equal(nack!.payload.code, "RATE_LIMITED");
    assert.equal(nack!.payload.terminal, false);
    assert.ok(nack!.payload.retry_after_s >= 1 && nack!.payload.retry_after_s <= 60, "a retry delay is provided");
    first.ws.close();
    await new Promise((r) => first.ws.once("close", r));
    const second = await connect();
    try {
      // The budget keeps refilling at its normal rate during the reconnect, so a few events may be
      // accepted under load; a refilled budget would accept about a full burst (~35 events of 15 KB).
      const freshBurst = Math.floor(EVENT_BYTES_BURST / 15_000);
      let accepted = 0;
      let reply: Record<string, any> = {};
      for (; accepted < freshBurst; accepted++) {
        send(second.ws);
        reply = await second.next("ack", "nack");
        if (reply.type === "nack") break;
      }
      assert.equal(reply.type, "nack", "reconnecting does not refill the byte budget");
      assert.equal(reply.payload.code, "RATE_LIMITED");
      assert.ok(accepted <= 5, `${accepted} events were accepted after reconnecting; a refilled budget would accept ~${freshBurst}`);
    } finally { second.ws.close(); }
  } finally {
    await new Promise<void>((r) => (server as http.Server).close(() => r()));
  }
});
