// #132 (round-4 security judge): room reconciliation misses rejoins and 4-part identities; the egress
// sweep could delete stored evidence; a forgotten 'departed' grant evicted a legitimate reconnect.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../src/store.js";
import { applyWebhook, roomName } from "../src/media.js";
import {
  LIVEKIT_REFRESH_TOKEN_MS, noteParticipant, processRevocations, reconcileGrants, recordGrant, staffIdentity, TOMBSTONE_LEEWAY_MS, tokenIdentity,
  type ListedParticipant, type RoomService,
} from "../src/media-revoke.js";
import { processMediaReconcile } from "../src/media-reconcile.js";
import { sweepEgressOutput } from "../src/clips.js";
import { EvidenceStorage } from "../src/evidence.js";
import { loadConfig } from "../src/config.js";
import { grantConsent } from "./helpers/consent.js";

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const signIn = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(signIn.raw)!;
  const exam = store.createExam(ctx, "S132", "S132", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "r1", display_name: "C" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, laptop.device_credential_id);
  session.desired = session.observed = "IN_EXAM"; session.connectivity = "online";
  return { store, ctx, exam, session, laptop, room: roomName(exam.id) };
}

/** A room double: who is listed, and removal takes them out. */
function roomOf(participants: ListedParticipant[]) {
  const removed: string[] = [];
  const service: RoomService = {
    removeParticipant: async (_room, identity) => { removed.push(identity); participants.splice(0, participants.length, ...participants.filter((p) => p.identity !== identity)); return { ok: true }; },
    updateParticipant: async () => ({ ok: true }),
    listParticipants: async () => ({ ok: true, participants: participants.map((p) => ({ ...p, tracks: [...p.tracks] })) }),
  };
  return { service, removed, participants };
}

test("#132-2 reconcile repairs a missed publish from a per-token (#129) 4-part identity", async () => {
  const f = fixture();
  const id = tokenIdentity(`${f.session.id}:${f.laptop.device_credential_id}:laptop`);
  recordGrant(f.store, { room: f.room, identity: id, examId: f.exam.id, orgId: f.exam.orgId, kind: "device", sessionId: f.session.id,
    deviceId: f.laptop.device_credential_id, sources: ["camera", "screen_share"], expiresAt: Date.now() + 600_000 });
  const t = Date.now() - 60_000;
  applyWebhook(f.store, { event: "track_published", id: "a", createdAt: t / 1000, room: { name: f.room }, participant: { identity: id, sid: "PA_1" }, track: { source: "CAMERA", sid: "TR_1" } }, t);
  applyWebhook(f.store, { event: "track_unpublished", id: "b", createdAt: (t + 1000) / 1000, room: { name: f.room }, participant: { identity: id, sid: "PA_1" }, track: { source: "CAMERA", sid: "TR_1" } }, t + 1000);
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, false);
  const { service } = roomOf([{ identity: id, sid: "PA_1", tracks: [{ sid: "TR_2", source: "CAMERA" }] }]);
  const pass = await processMediaReconcile(f.store, service);
  assert.equal(pass.repaired, 1, "the missed track_published is repaired for a 4-part identity");
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  assert.equal(f.store.mediaRevocations.size, 0, "a participant with a live grant is left alone");
});

test("#132-1 a revoked staff subscriber that rejoins is evicted by the listing when its participant_joined webhook is dropped", async () => {
  const f = fixture();
  const identity = tokenIdentity(staffIdentity(f.ctx.userId, f.ctx.staffSessionId));
  recordGrant(f.store, { room: f.room, identity, examId: f.exam.id, orgId: f.exam.orgId, kind: "staff", userId: f.ctx.userId, staffSessionId: f.ctx.staffSessionId,
    expiresAt: Date.now() + 600_000 });
  f.store.staffSessions.delete(f.ctx.staffSessionId!); // sign-out
  reconcileGrants(f.store);
  const room = roomOf([{ identity, sid: "PA_s", tracks: [] }]);
  assert.equal((await processRevocations(f.store, room.service)).removed, 1);
  // Rejoins with the token it still holds; the participant_joined webhook is dropped.
  room.participants.push({ identity, sid: "PA_s2", tracks: [] });
  let writes = 0;
  await processMediaReconcile(f.store, room.service, async (work) => { writes++; return work(); });
  assert.equal(writes, 1, "a needed eviction is a write even when no track differs");
  assert.equal(f.store.mediaRevocations.size, 1, "the listing queues the rejoined identity for removal");
  assert.equal([...f.store.mediaRevocations.values()][0].reason, "rejoined_after_revocation");
  assert.ok(f.store.audit.some((row) => row.action === "media.unauthorized_participant" && (row.payload as { event: string }).event === "room_listing"));
  // Listing again while the removal is pending queues nothing more (and writes nothing).
  await processMediaReconcile(f.store, room.service, async (work) => { writes++; return work(); });
  assert.equal(writes, 1);
  assert.equal(f.store.mediaRevocations.size, 1);
  assert.equal((await processRevocations(f.store, room.service)).removed, 1);
  assert.equal(room.participants.length, 0);
});

test("#132-1 a listed server-issued identity without any grant is queued for removal; foreign identities are not", async () => {
  const f = fixture();
  const stranger = `${f.session.id}:${f.laptop.device_credential_id}:laptop:0011223344aa`; // never granted
  const room = roomOf([{ identity: stranger, sid: "PA_x", tracks: [] }, { identity: "egress-recorder", sid: "PA_e", tracks: [] }]);
  await processMediaReconcile(f.store, room.service);
  const rows = [...f.store.mediaRevocations.values()];
  assert.deepEqual(rows.map((r) => [r.identity, r.reason]), [[stranger, "no_grant"]]);
});

test("#132-1 a listed participant whose grant just lost access is revoked and evicted by the listing", async () => {
  const f = fixture();
  const identity = tokenIdentity(`${f.session.id}:${f.laptop.device_credential_id}:laptop`);
  recordGrant(f.store, { room: f.room, identity, examId: f.exam.id, orgId: f.exam.orgId, kind: "device", sessionId: f.session.id,
    deviceId: f.laptop.device_credential_id, sources: ["camera"], expiresAt: Date.now() + 600_000 });
  f.store.devices.get(f.laptop.device_credential_id)!.revoked = true;
  const room = roomOf([{ identity, sid: "PA_l", tracks: [] }]);
  await processMediaReconcile(f.store, room.service);
  assert.equal(f.store.mediaGrants.size, 0);
  assert.equal(f.store.mediaTombstones.size, 1);
  assert.deepEqual([...f.store.mediaRevocations.values()].map((r) => r.reason), ["device_revoked"]);
});

test("#132-4 a participant that reconnects with a LiveKit-refreshed token after its first token expired is not evicted", () => {
  const f = fixture();
  const t0 = Date.now();
  const identity = tokenIdentity(staffIdentity(f.ctx.userId, f.ctx.staffSessionId));
  recordGrant(f.store, { room: f.room, identity, examId: f.exam.id, orgId: f.exam.orgId, kind: "staff", userId: f.ctx.userId, staffSessionId: f.ctx.staffSessionId,
    expiresAt: t0 + 600_000 }, t0);
  const at = (ms: number) => ({ room: { name: f.room }, participant: { identity }, createdAt: ms / 1000 });
  noteParticipant(f.store, { event: "participant_joined", ...at(t0 + 1000) }, t0 + 1000);
  // Connected for 40 minutes: LiveKit refreshed the token (same identity, later exp). The network drops.
  const leftAt = t0 + 40 * 60_000;
  noteParticipant(f.store, { event: "participant_left", ...at(leftAt) }, leftAt);
  // The first token's exp plus leeway is long past, but the refreshed token is still valid: the grant stays.
  reconcileGrants(f.store, leftAt + 60_000);
  assert.equal(f.store.mediaGrants.size, 1, "the grant is kept while a refreshed token could still join");
  const back = leftAt + 2 * 60_000;
  assert.equal(noteParticipant(f.store, { event: "participant_joined", ...at(back) }, back), undefined, "the reconnect is not evicted");
  assert.equal(f.store.mediaRevocations.size, 0);
  // Gone for good: forgotten once even a refreshed token can no longer join.
  const gone = back + 60_000;
  noteParticipant(f.store, { event: "participant_left", ...at(gone) }, gone);
  reconcileGrants(f.store, gone + LIVEKIT_REFRESH_TOKEN_MS + TOMBSTONE_LEEWAY_MS - 1);
  assert.equal(f.store.mediaGrants.size, 1);
  reconcileGrants(f.store, gone + LIVEKIT_REFRESH_TOKEN_MS + TOMBSTONE_LEEWAY_MS);
  assert.equal(f.store.mediaGrants.size, 0);
  assert.equal(f.store.mediaRevocations.size, 0, "forgotten, not evicted");
});

test("#132-4 a participant listed in the room keeps its grant even when its rejoin webhook was dropped", async () => {
  const f = fixture();
  const t0 = Date.now() - 60 * 60_000;
  const identity = tokenIdentity(staffIdentity(f.ctx.userId, f.ctx.staffSessionId));
  recordGrant(f.store, { room: f.room, identity, examId: f.exam.id, orgId: f.exam.orgId, kind: "staff", userId: f.ctx.userId, staffSessionId: f.ctx.staffSessionId,
    expiresAt: t0 + 600_000 }, t0);
  const grant = [...f.store.mediaGrants.values()][0];
  grant.joinedAt = t0 + 1000;
  grant.leftAt = t0 + 30 * 60_000; // left, then reconnected with its refreshed token: that join webhook was dropped
  const room = roomOf([{ identity, sid: "PA_s", tracks: [] }]);
  await processMediaReconcile(f.store, room.service);
  assert.ok((grant.joinedAt ?? 0) > grant.leftAt, "the listing records the participant as present");
  reconcileGrants(f.store);
  assert.equal(f.store.mediaGrants.size, 1, "present participants keep their grant");
  await processMediaReconcile(f.store, room.service);
  assert.equal(f.store.mediaRevocations.size, 0, "and are never evicted for lacking one");
});

test("#132-3 the config refuses an egress output directory that is, contains or is inside the evidence directory", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "s132-"));
  const env = (egress: string, evidence: string) => ({ NODE_ENV: "test", CLIPS_ENABLED: "true", EGRESS_OUTPUT_DIR: egress, EVIDENCE_DIR: evidence,
    LIVEKIT_URL: "ws://127.0.0.1:1", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s".repeat(40) }) as unknown as NodeJS.ProcessEnv;
  try {
    for (const [egress, evidence] of [[base, base], [base + path.sep, base], [base, path.join(base, "evidence")], [path.join(base, "egress"), base],
      [path.join(base, "x", "..", "y"), path.join(base, "y")]]) {
      assert.throws(() => loadConfig(env(egress, evidence)), /EGRESS_OUTPUT_DIR.*EVIDENCE_DIR/, `${egress} vs ${evidence}`);
    }
    if (process.platform === "win32") assert.throws(() => loadConfig(env(base.toUpperCase(), base.toLowerCase())), /EGRESS_OUTPUT_DIR/);
    // Siblings, including one whose name merely starts with the other's, are fine.
    assert.doesNotThrow(() => loadConfig(env(path.join(base, "egress"), path.join(base, "evidence"))));
    assert.doesNotThrow(() => loadConfig(env(path.join(base, "ev"), path.join(base, "evidence"))));
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("#132-3 the egress sweep deletes only egress-shaped files, never stored evidence or its temporaries", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "s132-"));
  try {
    const storage = new EvidenceStorage(dir, "e".repeat(64));
    const asset = randomUUID();
    await storage.put(asset, Buffer.from("stored clip"));
    const orphan = randomUUID();
    const names = [`${orphan}.ogg`, `${randomUUID()}.webm`, `${randomUUID()}.mp4`, `${randomUUID()}.ivf`, `${randomUUID()}.mkv`, `${randomUUID()}_20261128.mp4`,
      `${randomUUID()}.bin.0011223344aa.tmp`, `${randomUUID()}.tmp`, `${randomUUID()}.bin`, `${randomUUID()}.mp4.tmp`, "notes.txt", "x.mp4"];
    for (const name of names) await writeFile(path.join(dir, name), "x");
    await mkdir(path.join(dir, `${randomUUID()}.mp4`));
    const old = new Date(Date.now() - 3600_000);
    for (const name of await readdir(dir)) await utimes(path.join(dir, name), old, old);
    const deleted = await sweepEgressOutput(new Set(), dir);
    assert.equal(deleted, 6);
    const left = await readdir(dir);
    assert.ok(left.includes(`${asset}.bin`), "stored evidence is kept");
    for (const name of names.slice(6)) assert.ok(left.includes(name), `${name} kept`);
    assert.ok(!left.includes(`${orphan}.ogg`));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
