import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { applyWebhook, roomName } from "../src/media.js";
import { liveKitRoomService, recordGrant, type RoomService } from "../src/media-revoke.js";
import { processMediaReconcile, reconcileRoom, reconcileTargets, settledBefore } from "../src/media-reconcile.js";
import { grantConsent } from "./helpers/consent.js";
import { startWorker } from "../src/worker.js";

/**
 * #127 item 4: LiveKit drops webhooks when the control plane is saturated (capacity report F7:
 * 1 470 in six minutes at 500 candidates). The only reconcile on the branch (media-revoke.ts
 * reconcileGrants) is about revoking grants; nothing compared the server's track state with the
 * room. A periodic pass now lists each open exam's room (RoomService ListParticipants) and
 * repairs what the webhooks missed, as of the listing's time.
 */

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "RECON", "Reconcile", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "r1", display_name: "Candidate" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, laptop.device_credential_id);
  grantConsent(store, session.id, phone.device_credential_id);
  session.desired = session.observed = "IN_EXAM";
  session.connectivity = "online";
  const laptopId = `${session.id}:${laptop.device_credential_id}:laptop`;
  const phoneId = `${session.id}:${phone.device_credential_id}:phone`;
  return { store, exam, session, laptopId, phoneId, room: roomName(exam.id) };
}

const timeline = (f: ReturnType<typeof fixture>, type: string) => (f.session.timeline ?? []).filter((e) => e.event_type === type);

test("#127 a dropped track_published is repaired from the room listing (stream restored)", () => {
  const f = fixture();
  const t = Date.now() - 60_000;
  applyWebhook(f.store, { event: "track_published", id: "e1", createdAt: t / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l1" }, track: { source: "CAMERA", sid: "TR_c1" } }, t);
  applyWebhook(f.store, { event: "track_unpublished", id: "e2", createdAt: (t + 1000) / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l1" }, track: { source: "CAMERA", sid: "TR_c1" } }, t + 1000);
  assert.equal(timeline(f, "STREAM_LOST").length, 1);
  // The camera came back as a new track, but its webhook was dropped. The room says it is there.
  const result = reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [{ sid: "TR_c2", source: "CAMERA" }] }], t + 30_000);
  assert.equal(result.published, 1);
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  const restored = timeline(f, "STREAM_RESTORED");
  assert.equal(restored.length, 1, "the timeline gets the restore the webhook would have recorded");
  // Dated at the listing's settled time (#133): a real webhook from the same second still wins.
  assert.equal(restored[0].at, settledBefore(t + 30_000), "dated at the listing, less the clock allowance");
  // Listing again changes nothing.
  assert.deepEqual(reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [{ sid: "TR_c2", source: "CAMERA" }] }], t + 60_000),
    { published: 0, unpublished: 0, left: 0 });
});

test("#127 a dropped track_unpublished or participant_left is repaired: the stream is reported lost", () => {
  const f = fixture();
  const t = Date.now() - 60_000;
  for (const [identity, participant, track, source, name] of [[f.laptopId, "PA_l", "TR_cam", "CAMERA", undefined], [f.laptopId, "PA_l", "TR_scr", "SCREEN_SHARE", undefined],
    [f.phoneId, "PA_p", "TR_back", "CAMERA", "phone-back"]] as const) {
    applyWebhook(f.store, { event: "track_published", id: `${track}-pub`, createdAt: t / 1000, room: { name: f.room },
      participant: { identity, sid: participant }, track: { source, sid: track, ...(name ? { name } : {}) } }, t);
  }
  // The laptop unpublished its screen share and the phone left; both webhooks were dropped.
  const result = reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l", tracks: [{ sid: "TR_cam", source: "CAMERA" }] }], t + 20_000);
  assert.deepEqual(result, { published: 0, unpublished: 1, left: 1 });
  const lost = timeline(f, "STREAM_LOST").map((e) => (e.details as { stream: string }).stream).sort();
  assert.deepEqual(lost, ["laptop:screen_share", "phone:camera"]);
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true, "the listed camera stays live");
});

test("#127 a webhook newer than the listing is never undone by it", () => {
  const f = fixture();
  const t = Date.now() - 60_000;
  const listedAt = t + 10_000;
  // Published after the listing was taken (so the listing does not show it), webhook delivered.
  applyWebhook(f.store, { event: "track_published", id: "late", createdAt: (listedAt + 500) / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l" }, track: { source: "CAMERA", sid: "TR_new" } }, listedAt + 500);
  const result = reconcileRoom(f.store, f.exam.id, [], listedAt);
  assert.deepEqual(result, { published: 0, unpublished: 0, left: 0 });
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  assert.equal(timeline(f, "STREAM_LOST").length, 0);
  // The same participant also had an older track the listing no longer shows: only that track is
  // closed. A participant_left would mark the (still connected) participant gone and refuse its
  // next publish.
  applyWebhook(f.store, { event: "track_published", id: "old", createdAt: (t + 1_000) / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l" }, track: { source: "SCREEN_SHARE", sid: "TR_old" } }, t + 1_000);
  assert.deepEqual(reconcileRoom(f.store, f.exam.id, [], listedAt), { published: 0, unpublished: 1, left: 0 });
  const next = applyWebhook(f.store, { event: "track_published", id: "next", createdAt: (listedAt + 1_000) / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l" }, track: { source: "SCREEN_SHARE", sid: "TR_next" } }, listedAt + 1_000);
  assert.equal(next.applied, true, "the participant's next publish is accepted");
});

test("#127 only open live-media exams with candidates are listed; the worker pass applies the listing durably", async () => {
  const f = fixture();
  assert.deepEqual(reconcileTargets(f.store), [f.exam.id]);
  const calls: string[] = [];
  const service: RoomService = {
    removeParticipant: async () => ({ ok: true }),
    updateParticipant: async () => ({ ok: true }),
    listParticipants: async (room) => {
      calls.push(room);
      return { ok: true, participants: [{ identity: f.laptopId, sid: "PA_l", tracks: [{ sid: "TR_cam", source: "CAMERA" }] },
        { identity: "ai-worker:abcd", sid: "PA_w", tracks: [] }] };
    },
  };
  let mutations = 0;
  const pass = await processMediaReconcile(f.store, service, async (work) => { mutations++; return work(); });
  assert.deepEqual(calls, [f.room]);
  assert.equal(mutations, 1);
  assert.equal(pass.repaired, 1);
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  assert.ok(f.store.audit.some((row) => row.action === "media.reconciled" && (row.payload as { published: number }).published === 1));
  // A failed listing changes nothing (no write).
  const down: RoomService = { ...service, listParticipants: async () => ({ ok: false, error: "unreachable" }) };
  const again = await processMediaReconcile(f.store, down, async (work) => { mutations++; return work(); });
  assert.equal(again.failed, 1);
  assert.equal(mutations, 1);
  // Closed or ended: nothing to list.
  f.session.desired = f.session.observed = "ENDED";
  assert.deepEqual(reconcileTargets(f.store), []);
});

test("#127 RoomService ListParticipants: Twirp call with a room-admin token, participants parsed", async () => {
  const seen: Array<{ url: string; body: unknown; auth: string }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)), auth: String((init.headers as Record<string, string>).authorization) });
    return new Response(JSON.stringify({ participants: [{ sid: "PA_1", identity: "x:y:laptop", tracks: [{ sid: "TR_1", source: "CAMERA", name: "", type: "VIDEO" }] }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const service = liveKitRoomService({ LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s".repeat(40) }, fetcher);
  const listed = await service.listParticipants!("exam-1");
  assert.equal(seen[0].url, "http://127.0.0.1:7880/twirp/livekit.RoomService/ListParticipants");
  assert.deepEqual(seen[0].body, { room: "exam-1" });
  assert.match(seen[0].auth, /^Bearer /);
  assert.ok(listed.ok);
  assert.deepEqual(listed.ok && listed.participants, [{ identity: "x:y:laptop", sid: "PA_1", tracks: [{ sid: "TR_1", source: "CAMERA", name: "" }] }]);
});

test("#127 the worker runs the reconcile pass every MEDIA_RECONCILE_SECONDS", async () => {
  const f = fixture();
  const listed: string[] = [];
  const service: RoomService = { removeParticipant: async () => ({ ok: true }), updateParticipant: async () => ({ ok: true }),
    listParticipants: async (room) => { listed.push(room); return { ok: true, participants: [{ identity: f.laptopId, sid: "PA_l", tracks: [{ sid: "TR_cam", source: "CAMERA" }] }] }; } };
  const previous = process.env.MEDIA_RECONCILE_SECONDS;
  process.env.MEDIA_RECONCILE_SECONDS = "1";
  const worker = startWorker(f.store, { listen: false, roomService: service });
  try {
    for (let i = 0; i < 40 && f.session.media?.streams["laptop:camera"]?.live !== true; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(listed.includes(f.room), "the room was listed");
    assert.equal(f.session.media?.streams["laptop:camera"]?.live, true, "and the missed publish repaired");
  } finally {
    worker.close();
    if (previous === undefined) delete process.env.MEDIA_RECONCILE_SECONDS; else process.env.MEDIA_RECONCILE_SECONDS = previous;
  }
});

test("#132 per-token (#129) 4-part identities are reconciled like 3-part ones: missed publish, unpublish and leave", async () => {
  const f = fixture();
  const laptop4 = `${f.laptopId}:00112233aabbccdd`;
  const phone4 = `${f.phoneId}:a1b2c3d4`;
  // Both hold live grants, so only the track state can make a pass due.
  for (const identity of [laptop4, phone4]) {
    const [sessionId, deviceId] = identity.split(":");
    recordGrant(f.store, { room: f.room, identity, examId: f.exam.id, orgId: f.exam.orgId, kind: "device", sessionId, deviceId, sources: ["camera"],
      expiresAt: Date.now() + 600_000 });
  }
  const t = Date.now() - 60_000;
  for (const [identity, participant, track, source, name] of [[laptop4, "PA_l", "TR_cam", "CAMERA", undefined], [laptop4, "PA_l", "TR_scr", "SCREEN_SHARE", undefined],
    [phone4, "PA_p", "TR_back", "CAMERA", "phone-back"]] as const) {
    applyWebhook(f.store, { event: "track_published", id: `${track}-pub`, createdAt: t / 1000, room: { name: f.room },
      participant: { identity, sid: participant }, track: { source, sid: track, ...(name ? { name } : {}) } }, t);
  }
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  // The camera was unpublished (delivered) and came back as a new track (dropped); the screen share was
  // unpublished and the phone left (both dropped).
  applyWebhook(f.store, { event: "track_unpublished", id: "cam-unpub", createdAt: (t + 1000) / 1000, room: { name: f.room },
    participant: { identity: laptop4, sid: "PA_l" }, track: { source: "CAMERA", sid: "TR_cam" } }, t + 1000);
  const listing = [{ identity: laptop4, sid: "PA_l", tracks: [{ sid: "TR_cam2", source: "CAMERA" }] }];
  const service: RoomService = { removeParticipant: async () => ({ ok: true }), updateParticipant: async () => ({ ok: true }),
    listParticipants: async () => ({ ok: true, participants: listing }) };
  const pass = await processMediaReconcile(f.store, service);
  assert.equal(pass.repaired, 3, "one publish, one unpublish, one leave");
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  assert.equal(f.session.media?.streams["laptop:screen_share"]?.live, false);
  assert.equal(f.session.media?.streams["phone:camera"]?.live, false);
  // A missed publish from a 4-part identity alone makes the room due (only 3-part ones did).
  const withPhone = [...listing, { identity: phone4, sid: "PA_p2", tracks: [{ sid: "TR_back2", source: "CAMERA", name: "phone-back" }] }];
  const pass2 = await processMediaReconcile(f.store, { ...service, listParticipants: async () => ({ ok: true, participants: withPhone }) });
  assert.equal(pass2.repaired, 1);
  assert.equal(f.session.media?.streams["phone:camera"]?.live, true);
});
