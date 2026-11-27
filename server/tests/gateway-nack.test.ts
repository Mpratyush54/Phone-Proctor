import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import { startGateway } from "../src/gateway.js";
import { Store } from "../src/store.js";

test("conflicting events get a terminal, batch-scoped NACK naming the event; the socket stays usable", async () => {
  const store = new Store();
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const exam = store.createExam(ctx, "N", "n", { camera: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "1", display_name: "A" }]);
  store.openExam(ctx, exam.id);
  const en = [...store.enrollments.values()][0];
  const cred = store.redeemEnrollment(store.issueToken(ctx, en.id).token, "fp");
  const server = startGateway(store, { listen: false });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `ws://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  try {
    const ws = new WebSocket(url);
    await new Promise((r) => ws.once("open", r));
    const recv = () => new Promise<Record<string, any>>((resolve) => ws.once("message", (d) => resolve(JSON.parse(String(d)))));
    ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
    await recv();
    ws.send(JSON.stringify({ v: 1, type: "resume", payload: { device_credential_id: cred.device_credential_id, refresh_token: cred.refresh_token, session_id: cred.session_id } }));
    const resumed = await recv();
    assert.equal(resumed.payload.media_transport, "livekit", "the agent learns the media transport from the policy");
    assert.equal(resumed.payload.microphone_enabled, false);
    const payload = { event_type: "METRICS" };
    ws.send(JSON.stringify({ v: 1, type: "event", seq_no: 1, batch_id: "b1", payload_hash: "a".repeat(64), payload }));
    assert.equal((await recv()).type, "ack");
    ws.send(JSON.stringify({ v: 1, type: "event", seq_no: 1, batch_id: "b1-other", payload_hash: "b".repeat(64), payload }));
    const nack = await recv();
    assert.deepEqual(nack, { v: 1, type: "nack", payload: { code: "HASH_MISMATCH", terminal: true, scope: "batch", seq_no: 1, batch_id: "b1-other" } });
    ws.send(JSON.stringify({ v: 1, type: "event", seq_no: 2, batch_id: "b2", payload_hash: "c".repeat(64), payload }));
    assert.deepEqual((await recv()).payload.acked_through, 2, "later events are still accepted");
    ws.close();
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
