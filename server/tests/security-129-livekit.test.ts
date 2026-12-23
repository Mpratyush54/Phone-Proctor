// #129 (finding 1): an evicted LiveKit participant that rejoins with its still-valid token is evicted again.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { signJwt } from "../src/media.js";
import { grantsDue, LIVEKIT_REFRESH_TOKEN_MS, processRevocations, reconcileGrants, TOMBSTONE_LEEWAY_MS, type RoomService } from "../src/media-revoke.js";
import { mintWorkerCredential } from "../src/triage.js";
import { restoreSerialized, serializeStore } from "../src/db/checkpoint.js";
import { grantConsent } from "./helpers/consent.js";

const KEY = "devkey";
const SECRET = "test-livekit-secret-that-is-long-enough-000";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET, WORKER_SERVICE_TOKEN: "b".repeat(40) };

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "LK129-" + randomUUID().slice(0, 6), "Rejoin", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "r1", display_name: "Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, laptop.device_credential_id);
  session.connectivity = "online";
  session.desired = session.observed = "IN_EXAM";
  const user = store.upsertUser("inv129@example.edu", "https://idp.example.edu", "inv129", "Invigilator");
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  store.roles.push({ orgId, userId: user.id, role: "invigilator" });
  store.assignStaff(ctx, exam.id, user.id, "invigilator");
  const signIn = store.createStaffSession(orgId, user.id);
  const invigilator = { id: user.id, headers: { cookie: `pp_session=${signIn.raw}`, "x-csrf-token": signIn.csrf } };
  return { store, ctx, exam, session, laptop, invigilator, room: `exam-${exam.id}` };
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig(ENV), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  let n = 0;
  /** A webhook signed like LiveKit's: a JWT over the body's SHA-256. */
  const webhook = async (event: string, room: string, identity: string) => {
    const body = JSON.stringify({ event, id: `EV_${++n}_${randomUUID().slice(0, 6)}`, createdAt: Math.floor(Date.now() / 1000),
      room: { name: room }, participant: { identity, sid: `PA_${n}` } });
    const now = Math.floor(Date.now() / 1000);
    const authorization = signJwt(SECRET, { iss: KEY, nbf: now, exp: now + 300, sha256: createHash("sha256").update(body).digest("base64") });
    const response = await fetch(`${base}/media/livekit-webhook`, { method: "POST", headers: { authorization, "content-type": "application/webhook+json" }, body });
    assert.equal(response.status, 200, await response.clone().text());
  };
  return { base, webhook, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

/** RoomService double: who is in the room; removal takes them out. */
function room() {
  const present = new Set<string>();
  const removed: string[] = [];
  const service: RoomService = {
    async updateParticipant() { return { ok: true }; },
    async removeParticipant(_room, identity) { removed.push(identity); return present.delete(identity) ? { ok: true } : { ok: true, gone: true }; },
  };
  return { present, removed, service };
}

const pending = (store: Store) => [...store.mediaRevocations.values()].map((row) => [row.identity, row.reason]);

test("judge3 repro: a worker evicted after its credential was revoked rejoins with the same token and is evicted again", async () => {
  const f = fixture();
  const { base, webhook, close } = await serve(f.store);
  const lk = room();
  try {
    const credential = mintWorkerCredential(f.store, f.exam);
    const grant = await (await fetch(`${base}/exams/${f.exam.id}/media/worker-token`, { method: "POST", headers: { authorization: `Bearer ${credential.credential}` } })).json();
    await webhook("participant_joined", f.room, grant.identity);
    lk.present.add(grant.identity);
    assert.deepEqual(pending(f.store), [], "a live grant joins freely");
    // The credential leaks and is revoked: evicted, and the grant row is gone.
    f.store.workerCredentials.get(credential.claims.id)!.revokedAt = Date.now();
    reconcileGrants(f.store);
    assert.equal(f.store.mediaGrants.size, 0);
    await processRevocations(f.store, lk.service);
    assert.deepEqual(lk.removed, [grant.identity]);
    const tombstone = [...f.store.mediaTombstones.values()][0];
    assert.equal(tombstone.identity, grant.identity);
    assert.ok(tombstone.until >= Date.parse(grant.expires_at) + TOMBSTONE_LEEWAY_MS, "kept until the token's exp plus leeway");
    // It rejoins with the token it still holds (valid for up to 120 s): evicted again.
    lk.present.add(grant.identity);
    await webhook("participant_joined", f.room, grant.identity);
    assert.deepEqual(pending(f.store), [[grant.identity, "rejoined_after_revocation"]]);
    await processRevocations(f.store, lk.service);
    assert.equal(lk.present.has(grant.identity), false, "evicted again");
    assert.ok(f.store.audit.some((row) => row.action === "media.unauthorized_participant"));
    // Publishing (a track_published) under the revoked identity is caught the same way.
    await webhook("track_published", f.room, grant.identity);
    assert.deepEqual(pending(f.store), [[grant.identity, "rejoined_after_revocation"]]);
  } finally { await close(); }
});

test("device: a token from before a consent withdrawal cannot rejoin under the new grant; the new token joins", async () => {
  const f = fixture();
  const { base, webhook, close } = await serve(f.store);
  try {
    const headers = { authorization: `Bearer ${f.laptop.refresh_token}`, "x-device-credential-id": f.laptop.device_credential_id };
    const old = await (await fetch(`${base}/desktop/${f.session.id}/media/token`, { method: "POST", headers })).json();
    assert.deepEqual(old.sources, ["camera", "screen_share", "microphone"]);
    grantConsent(f.store, f.session.id, f.laptop.device_credential_id, false, ["microphone"]);
    assert.deepEqual(pending(f.store), [[old.identity, "consent_withdrawn"]]);
    f.store.mediaRevocations.clear(); // removed by the worker
    const fresh = await (await fetch(`${base}/desktop/${f.session.id}/media/token`, { method: "POST", headers })).json();
    assert.deepEqual(fresh.sources, ["camera", "screen_share"]);
    assert.notEqual(fresh.identity, old.identity, "a token per identity: the new grant does not re-authorize the old token");
    assert.ok(fresh.identity.startsWith(`${f.session.id}:${f.laptop.device_credential_id}:laptop:`), "still parseable as session:device:kind");
    await webhook("participant_joined", f.room, fresh.identity);
    assert.deepEqual(pending(f.store), []);
    await webhook("participant_joined", f.room, old.identity);
    assert.deepEqual(pending(f.store), [[old.identity, "rejoined_after_revocation"]], "the old token, which still publishes the microphone, is evicted");
  } finally { await close(); }
});

test("staff: unassigned staff rejoining with their token are evicted; issued identities without a grant are evicted; others are ignored", async () => {
  const f = fixture();
  const { base, webhook, close } = await serve(f.store);
  try {
    const grant = await (await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: f.invigilator.headers })).json();
    f.store.unassignStaff(f.ctx, f.exam.id, f.invigilator.id, "invigilator");
    // The join arrives before the next tick: the grant is revoked and its removal queued at once.
    await webhook("participant_joined", f.room, grant.identity);
    assert.deepEqual(pending(f.store), [[grant.identity, "staff_access_removed"]]);
    f.store.mediaRevocations.clear();
    await webhook("participant_joined", f.room, grant.identity);
    assert.deepEqual(pending(f.store), [[grant.identity, "rejoined_after_revocation"]]);
    f.store.mediaRevocations.clear();
    // Identities of the kinds this control plane issues, never granted (a token minted elsewhere with the key).
    for (const identity of ["ai-worker:deadbeef", `staff:${randomUUID()}:local`, `${f.session.id}:${f.laptop.device_credential_id}:laptop`]) {
      await webhook("participant_joined", f.room, identity);
    }
    assert.deepEqual(pending(f.store).map(([, reason]) => reason), ["no_grant", "no_grant", "no_grant"]);
    f.store.mediaRevocations.clear();
    // Egress recorders and rooms that are not exam rooms are none of this module's business.
    await webhook("participant_joined", f.room, "EG_abc123");
    await webhook("participant_joined", "other-room", "ai-worker:deadbeef");
    assert.deepEqual(pending(f.store), []);
  } finally { await close(); }
});

test("tombstones are durable, expire after the token's exp plus leeway, and grants of participants that left are forgotten once expired", () => {
  const f = fixture();
  const now = Date.now();
  const room = f.room;
  f.store.mediaGrants.set(`${room}|ai-worker:0123abcd`, { room, identity: "ai-worker:0123abcd", examId: f.exam.id, orgId: f.exam.orgId, kind: "worker",
    issuedAt: now, expiresAt: now + 120_000, credentialId: "gone", chain: "gone" });
  reconcileGrants(f.store, now);
  const key = `${room}|ai-worker:0123abcd`;
  assert.equal(f.store.mediaTombstones.get(key)?.until, now + 120_000 + TOMBSTONE_LEEWAY_MS);
  // Checkpointed with the store: a restarted control plane still evicts the rejoin.
  const restored = new Store();
  restoreSerialized(restored, serializeStore(f.store));
  assert.equal(restored.mediaTombstones.get(key)?.identity, "ai-worker:0123abcd");
  f.store.mediaRevocations.clear();
  assert.equal(grantsDue(f.store, now + 1000), false);
  assert.equal(grantsDue(f.store, now + 120_000 + TOMBSTONE_LEEWAY_MS), true, "an expired tombstone is due for removal");
  reconcileGrants(f.store, now + 120_000 + TOMBSTONE_LEEWAY_MS);
  assert.equal(f.store.mediaTombstones.size, 0);

  // A live device grant whose participant left, and whose token can no longer join, is forgotten.
  const identity = `${f.session.id}:${f.laptop.device_credential_id}:laptop:00112233aabb`;
  const grant = { room, identity, examId: f.exam.id, orgId: f.exam.orgId, kind: "device" as const, issuedAt: now, expiresAt: now + 600_000,
    sessionId: f.session.id, deviceId: f.laptop.device_credential_id, sources: ["camera"], joinedAt: now + 1000, leftAt: now + 2000 };
  f.store.mediaGrants.set(`${room}|${identity}`, grant);
  // Neither its token nor the last one LiveKit refreshed before it left (#132) can join any more.
  const after = now + 4000 + LIVEKIT_REFRESH_TOKEN_MS + TOMBSTONE_LEEWAY_MS;
  assert.equal(grantsDue(f.store, now + 3000), false, "its token could still join");
  assert.equal(grantsDue(f.store, after), true);
  // Still in the room (joined again after leaving): kept, so a later loss of access still removes it.
  grant.joinedAt = now + 3000;
  assert.equal(grantsDue(f.store, after), false);
  grant.leftAt = now + 4000;
  reconcileGrants(f.store, after);
  assert.equal(f.store.mediaGrants.size, 0);
  assert.equal(f.store.mediaRevocations.size, 0, "forgotten, not evicted");
});
