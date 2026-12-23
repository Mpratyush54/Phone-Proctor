import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { LiveDesk, LIVE_ROOM_SIZE } from "../src/live-desk.js";
import { Store, type StaffContext } from "../src/store.js";

test("a room of 100 active sessions returns ordered display and camera previews with focused detail priority", async () => {
  const store = new Store("room-test");
  const examId = "room", orgId = "org";
  const ctx: StaffContext = { userId: "invigilator", orgId, permissions: new Set(["session.live_view"]), roles: ["invigilator"] };
  store.exams.set(examId, { id: examId, orgId, title: "Room", code: "ROOM", status: "OPEN", version: 1, policyId: "policy" });
  store.policies.set("policy", { id: "policy", examId, body: { screen: true, camera: true }, immutable: true, version: 1 });
  const ids = Array.from({ length: LIVE_ROOM_SIZE }, (_, index) => `session-${index}`);
  for (const id of ids) {
    store.sessions.set(id, { id, orgId, examId, enrollmentId: id, desired: "IN_EXAM", observed: "IN_EXAM", controlGen: 1, connGen: 1, connectivity: "online", attention: "normal" });
    store.agentCapabilities.set(id, { allowed: ["screen", "camera"], observationMode: "desktop-v1" });
  }
  const desk = new LiveDesk(store);
  const focus = ids[47];
  const inspect = async <T>(work: () => T) => work();
  try {
    const lease = desk.start(ctx, examId, ids, "room", focus);
    const jpeg = (await sharp({ create: { width: 12, height: 12, channels: 3, background: "blue" } }).jpeg().toBuffer()).toString("base64");
    await Promise.all(ids.map((id) => desk.ingest(id, "screen", jpeg, inspect)));
    await Promise.all(ids.map((id) => desk.ingest(id, "camera", jpeg, inspect)));
    const { items } = desk.read(ctx, examId, lease.id, 0);
    assert.deepEqual(items.map((row) => row.sessionId), ids);
    assert.ok(items.every((row) => row.screen.state === "live" && row.screen.data));
    assert.deepEqual(items.filter((row) => row.camera.state === "live").map((row) => row.sessionId), ids);
    assert.deepEqual(desk.demand(ids[0]), { mode: "room", kinds: ["screen", "camera"] });
    assert.deepEqual(desk.demand(focus), { mode: "detail", kinds: ["screen", "camera"] });
    store.sessions.get(focus)!.desired = "PAUSED";
    assert.equal(desk.read(ctx, examId, lease.id, 0).items[47].screen.state, "unavailable");
    desk.stop(ctx, examId, lease.id);
    assert.deepEqual(desk.demand(ids[0]).kinds, []);
    assert.throws(() => desk.read(ctx, examId, lease.id, 0), /Live viewing stopped/);
  } finally { desk.close(); }
});

test("viewing a room again requires fresh frames and logout ends capture demand", async () => {
  const store = new Store("room-test");
  const { userId, orgId } = store.seedDev();
  const { raw } = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(raw)!;
  const exam = store.createExam(ctx, "LIVE", "View leases", { camera: true });
  store.openExam(ctx, exam.id);
  store.sessions.set("candidate", { id: "candidate", examId: exam.id, orgId, enrollmentId: "candidate",
    desired: "IN_EXAM", observed: "IN_EXAM", controlGen: 1, connGen: 1, connectivity: "online", attention: "normal" });
  store.agentCapabilities.set("candidate", { allowed: ["camera"], observationMode: "desktop-v1" });
  const desk = new LiveDesk(store);
  const inspect = async <T>(work: () => T) => work();
  try {
    const first = desk.start(ctx, exam.id, ["candidate"]);
    const jpeg = (await sharp({ create: { width: 12, height: 12, channels: 3, background: "blue" } }).jpeg().toBuffer()).toString("base64");
    await desk.ingest("candidate", "camera", jpeg, inspect);
    assert.equal(desk.read(ctx, exam.id, first.id, 0).items[0].camera.state, "live");
    const second = desk.start(ctx, exam.id, ["candidate"]);
    assert.equal(desk.read(ctx, exam.id, second.id, 0).items[0].camera.state, "waiting");
    store.logout(raw);
    assert.deepEqual(desk.demand("candidate").kinds, []);
    assert.throws(() => desk.read(ctx, exam.id, second.id, 0), /Live viewing stopped/);
  } finally { desk.close(); }
});

test("phone snapshots are scoped to active leased candidates and expose pairing, waiting and stale states", () => {
  const store = new Store("phone-wall");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "PHONE", "Phone evidence wall", { camera: true, screen: true, phone_evidence: true });
  store.openExam(ctx, exam.id);
  const candidate = "leased-candidate";
  const other = "outside-lease";
  for (const id of [candidate, other]) {
    store.sessions.set(id, { id, examId: exam.id, orgId, enrollmentId: `enrollment-${id}`,
      desired: "IN_EXAM", observed: "IN_EXAM", controlGen: 1, connGen: 1, connectivity: "online", attention: "normal" });
    store.agentCapabilities.set(id, { allowed: ["screen", "camera"], observationMode: "desktop-v1" });
  }
  const desk = new LiveDesk(store);
  try {
    const lease = desk.start(ctx, exam.id, [candidate], "room");
    const read = () => desk.read(ctx, exam.id, lease.id, 0).items[0].phone;
    assert.equal(read().state, "not_paired");
    assert.equal(read().url, undefined);
    const device = { id: "phone", kind: "phone" as const, enrollmentId: `enrollment-${candidate}`, familyId: "phone-family", revoked: false };
    store.devices.set(device.id, device);
    assert.equal(read().state, "waiting");
    assert.equal(read().reason, "awaiting_phone_consent_or_snapshot");
    assert.equal(read().cadence_s, 5);
    const unrelated = store.presignUpload(other, "image/jpeg", 100, "a".repeat(64), "snapshot");
    Object.assign(store.verifyMedia(unrelated.asset_id, true, "a".repeat(64), true), { receivedAt: new Date(Date.now() - 100).toISOString() });
    assert.equal(read().state, "waiting", "another candidate's image must not satisfy this phone feed");
    const uploaded = store.presignUpload(candidate, "image/jpeg", 100, "b".repeat(64), "snapshot");
    const asset = store.verifyMedia(uploaded.asset_id, true, "b".repeat(64), true);
    Object.assign(asset, { receivedAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal(read().state, "snapshot");
    assert.equal(read().url, `/api/v1/media/${asset.id}/thumbnail`);
    Object.assign(asset, { receivedAt: new Date(Date.now() - 21_000).toISOString() });
    assert.equal(read().state, "stale");
    assert.equal(read().stale_after_s, 20);
    store.sessions.get(candidate)!.desired = "PAUSED";
    assert.equal(read().state, "unavailable");
    assert.equal(read().url, undefined);
    store.sessions.get(candidate)!.desired = "IN_EXAM";
    store.agentCapabilities.get(candidate)!.allowed = ["screen"];
    assert.equal(read().state, "unavailable");
    assert.equal(read().url, undefined);
    store.agentCapabilities.get(candidate)!.allowed = ["screen", "camera"];
    Object.assign(store.policies.get(exam.policyId!)!.body as object, { phone_evidence: false });
    assert.equal(read().state, "disabled");
    assert.equal(read().url, undefined);
    Object.assign(store.policies.get(exam.policyId!)!.body as object, { phone_evidence: true });
    device.revoked = true;
    assert.equal(read().state, "not_paired");
    assert.equal(read().url, undefined);
    device.revoked = false;
    asset.orgId = "different-organization";
    assert.equal(read().state, "waiting");
    assert.equal(read().url, undefined);
    asset.orgId = orgId;
    ctx.permissions.delete("session.read");
    assert.equal(read().state, "unavailable");
    assert.equal(read().url, undefined);
    desk.stop(ctx, exam.id, lease.id);
    assert.throws(read, /Live viewing stopped/);
  } finally { desk.close(); }
});
