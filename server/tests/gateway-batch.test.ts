// #117: event messages queued on one agent socket share one write transaction.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { startGateway } from "../src/gateway.js";
import { Store } from "../src/store.js";

async function agent(slowMs: number) {
  const store = new Store();
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const exam = store.createExam(ctx, "B", "b", { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "1", display_name: "A" }]);
  store.openExam(ctx, exam.id);
  const en = [...store.enrollments.values()][0];
  const cred = store.redeemEnrollment(store.issueToken(ctx, en.id).token, "fp");
  const transactions: number[] = [];
  const server = startGateway(store, { listen: false, mutate: async (work) => {
    transactions.push(Date.now());
    await delay(slowMs);
    return work();
  } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`);
  await new Promise((r) => ws.once("open", r));
  const received: Array<Record<string, any>> = [];
  ws.on("message", (d) => received.push(JSON.parse(String(d))));
  const next = async (count: number) => { while (received.length < count) await delay(5); };
  ws.send(JSON.stringify({ v: 1, type: "hello", payload: {} }));
  await next(1);
  ws.send(JSON.stringify({ v: 1, type: "resume", payload: { device_credential_id: cred.device_credential_id, refresh_token: cred.refresh_token, session_id: cred.session_id } }));
  await next(2);
  received.length = 0;
  transactions.length = 0;
  const close = async () => { ws.close(); await new Promise<void>((r) => server.close(() => r())); };
  return { ws, received, next, transactions, close, store, sessionId: cred.session_id };
}
const event = (seq: number, hash = "a") => JSON.stringify({ v: 1, type: "event", seq_no: seq, batch_id: `b${seq}${hash}`, payload_hash: hash.repeat(64), payload: { event_type: "METRICS" } });

test("a burst of events from one agent is committed in far fewer transactions, each event acknowledged", async () => {
  const a = await agent(40);
  try {
    for (let seq = 1; seq <= 8; seq++) a.ws.send(event(seq));
    await a.next(8);
    assert.deepEqual(a.received.map((m) => m.type), Array(8).fill("ack"));
    assert.equal(a.received.at(-1)!.payload.acked_through, 8);
    assert.ok(a.transactions.length <= 3, `8 events in ${a.transactions.length} transactions`);
    assert.equal(a.store.cursors.get(a.sessionId), 8);
  } finally { await a.close(); }
});

test("a bad event inside a batch is NACKed on its own while the others are acknowledged", async () => {
  const a = await agent(40);
  try {
    a.ws.send(event(1));
    await a.next(1);
    a.received.length = 0;
    // seq 1 again with a different hash conflicts; 2 and 3 are fine.
    a.ws.send(event(2));
    a.ws.send(event(1, "b"));
    a.ws.send(event(3));
    a.ws.send(event(4));
    await a.next(4);
    const nacks = a.received.filter((m) => m.type === "nack");
    assert.equal(nacks.length, 1);
    assert.equal(nacks[0].payload.code, "HASH_MISMATCH");
    assert.equal(nacks[0].payload.seq_no, 1);
    assert.equal(a.received.filter((m) => m.type === "ack").length, 3);
    assert.equal(a.store.cursors.get(a.sessionId), 4);
  } finally { await a.close(); }
});
