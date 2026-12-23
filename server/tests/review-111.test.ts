import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import { applyWebhook, verifyJwt, type WebhookEvent } from "../src/media.js";
import { grantsDue, liveKitRoomService, processRevocations, reconcileGrants, revocationsDue } from "../src/media-revoke.js";
import { tickDue } from "../src/worker.js";
import { FINDING_LATE_MS, ingestFinding, mintWorkerCredential, WORKER_CREDENTIAL_TTL_S, type FindingInput } from "../src/triage.js";
import { LiveDesk } from "../src/live-desk.js";
import { startedCandidate } from "./helpers/candidate.js";
import { grantConsent } from "./helpers/consent.js";

/** Second independent review (#111) and worker credential scope (#108). */

const KEY = "devkey";
const SECRET = "test-livekit-secret-that-is-long-enough-000";
const BOOTSTRAP = "b".repeat(24) + "-worker-bootstrap-token-0001";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET, WORKER_SERVICE_TOKEN: BOOTSTRAP };

async function serve(store: Store, env: Record<string, string> = ENV, live?: LiveDesk) {
  const server = http.createServer(createApp(loadConfig(env), store, live));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, raw: session.raw, staffSessionId: session.id, ctx: store.lookupStaff(session.raw)!,
    headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" } };
}

function fixture(policy: Record<string, unknown> = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" }) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "R111-" + randomUUID().slice(0, 6), "Review exam", policy);
  store.importRoster(ctx, exam.id, [{ student_external_id: "r1", display_name: "Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, laptop.device_credential_id); // #123: media tokens need the notices
  grantConsent(store, session.id, phone.device_credential_id);
  session.connectivity = "online";
  session.desired = session.observed = "IN_EXAM";
  const adminHeaders = { cookie: `pp_session=${admin.raw}`, "x-csrf-token": admin.csrf, "content-type": "application/json" };
  const invigilator = addStaff(store, orgId, "inv-" + randomUUID().slice(0, 6), ["invigilator"]);
  store.assignStaff(ctx, exam.id, invigilator.id, "invigilator");
  return { store, orgId, userId, admin, ctx, exam, enrollment, laptop, phone, session, adminHeaders, invigilator };
}

const device = (cred: { refresh_token: string; device_credential_id: string }) =>
  ({ authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id });

/** A stand-in LiveKit RoomService (Twirp over HTTP) that checks the admin token and records calls. */
async function fakeRoomService() {
  const calls: { method: string; body: { room: string; identity: string }; claims: Record<string, any> | undefined }[] = [];
  const state = { fail: 0, gone: new Set<string>() };
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const method = String(req.url).replace("/twirp/livekit.RoomService/", "");
    const claims = verifyJwt(SECRET, String(req.headers.authorization || "").replace(/^Bearer /, ""));
    const body = JSON.parse(raw || "{}");
    calls.push({ method, body, claims });
    res.setHeader("content-type", "application/json");
    if (!claims || claims.iss !== KEY || claims.video?.roomAdmin !== true || claims.video?.room !== body.room) {
      res.statusCode = 401; res.end(JSON.stringify({ code: "unauthenticated", msg: "bad token" })); return;
    }
    if (state.fail > 0) { state.fail--; res.statusCode = 503; res.end(JSON.stringify({ code: "unavailable" })); return; }
    if (state.gone.has(body.identity)) { res.statusCode = 404; res.end(JSON.stringify({ code: "not_found", msg: "participant not found" })); return; }
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as import("node:net").AddressInfo).port;
  const service = liveKitRoomService({ LIVEKIT_URL: `ws://127.0.0.1:${port}`, LIVEKIT_API_URL: undefined, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET });
  return { calls, state, service, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

// ---------------------------------------------------------------- #1 LiveKit revocation

test("#111-1 LiveKit access ends with control-plane access: unassign, logout, re-pair, session end and exam close evict participants", async () => {
  const f = fixture();
  const fake = await fakeRoomService();
  const { base, close } = await serve(f.store);
  const later = () => Date.now() + 120_000;
  try {
    // Grants: staff (the sign-in's identity plus a per-token suffix, #129), laptop, phone, worker.
    const staffGrant = await (await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: f.invigilator.headers })).json();
    assert.match(staffGrant.identity, new RegExp(`^staff:${f.invigilator.id}:${f.invigilator.staffSessionId}:[0-9a-f]{12}$`), "staff identity names the sign-in");
    const laptopGrant = await (await fetch(`${base}/desktop/${f.session.id}/media/token`, { method: "POST", headers: device(f.laptop) })).json();
    const phoneGrant = await (await fetch(`${base}/sessions/${f.session.id}/media/token`, { method: "POST", headers: device(f.phone) })).json();
    const worker = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}` };
    const workerGrant = await (await fetch(`${base}/exams/${f.exam.id}/media/worker-token`, { method: "POST", headers: worker })).json();
    assert.equal(f.store.mediaGrants.size, 4);
    assert.equal(grantsDue(f.store), false, "everyone still has access");
    assert.equal(tickDue(f.store), false);

    // Unassigning the invigilator queues their removal; the worker tick picks it up.
    f.store.unassignStaff(f.ctx, f.exam.id, f.invigilator.id, "invigilator");
    assert.equal(grantsDue(f.store), true);
    assert.equal(tickDue(f.store), true, "the worker tick is due");
    const queued = reconcileGrants(f.store);
    assert.deepEqual(queued.map((row) => [row.identity, row.reason]), [[staffGrant.identity, "staff_access_removed"]]);
    assert.ok(f.store.audit.some((row) => row.action === "media.revocation_queued"));

    // LiveKit unavailable: nothing is lost, the revocation is retried with backoff.
    fake.state.fail = 2;
    assert.deepEqual(await processRevocations(f.store, fake.service), { removed: 0, failed: 1 });
    const pending = [...f.store.mediaRevocations.values()][0];
    assert.equal(pending.attempts, 1);
    assert.ok(pending.nextAt > Date.now(), "backoff");
    assert.equal(revocationsDue(f.store), false);
    assert.deepEqual(await processRevocations(f.store, fake.service, undefined, later), { removed: 1, failed: 0 });
    assert.equal(f.store.mediaRevocations.size, 0);
    const removal = fake.calls.filter((c) => c.method === "RemoveParticipant").at(-1)!;
    assert.deepEqual(removal.body, { room: `exam-${f.exam.id}`, identity: staffGrant.identity });
    assert.ok(removal.claims && removal.claims.exp - removal.claims.iat <= 120, "short-lived admin token for that room");
    assert.ok(fake.calls.some((c) => c.method === "UpdateParticipant" && c.body.identity === staffGrant.identity), "permissions stripped too");
    assert.ok(f.store.audit.some((row) => row.action === "media.participant_removed" && (row.payload as any).identity === staffGrant.identity));

    // Phone replaced: the old phone's identity is removed; a participant already gone counts as removed.
    f.store.redeemPhonePairing(f.session.id, f.store.issuePairingToken(f.ctx, f.session.id).token);
    fake.state.gone.add(phoneGrant.identity);
    assert.deepEqual(reconcileGrants(f.store).map((row) => [row.identity, row.reason]), [[phoneGrant.identity, "device_revoked"]]);
    assert.deepEqual(await processRevocations(f.store, fake.service), { removed: 1, failed: 0 });

    // Staff logout and session end.
    const admin = await (await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: f.adminHeaders })).json();
    f.store.logout(f.admin.raw);
    f.session.desired = "ENDED";
    assert.deepEqual(reconcileGrants(f.store).map((row) => [row.identity, row.reason]).sort(),
      [[admin.identity, "staff_session_ended"], [laptopGrant.identity, "session_ended"]].sort());
    await processRevocations(f.store, fake.service);

    // Exam close: the worker (and anyone left) is removed; no new tokens for a closed exam.
    const other = addStaff(f.store, f.orgId, "admin2", ["exam_admin"]);
    const otherGrant = await (await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: other.headers })).json();
    other.ctx.stepUpUntil = Date.now() + 60_000;
    f.store.staffSessions.get(other.staffSessionId)!.stepUpUntil = Date.now() + 60_000;
    f.store.closeExam(f.store.lookupStaff(other.raw)!, f.exam.id, true);
    assert.deepEqual(reconcileGrants(f.store).map((row) => row.identity).sort(), [otherGrant.identity, workerGrant.identity].sort());
    assert.ok([...f.store.mediaRevocations.values()].every((row) => row.reason === "exam_closed"));
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: other.headers })).status, 409, "no staff token for a closed exam");
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/media/worker-token`, { method: "POST", headers: worker })).status, 409, "no worker token");
    f.session.desired = f.session.observed = "READY";
    assert.equal((await fetch(`${base}/desktop/${f.session.id}/media/token`, { method: "POST", headers: device(f.laptop) })).status, 409, "no device token");
    assert.deepEqual(await processRevocations(f.store, fake.service), { removed: 2, failed: 0 });
    assert.equal(f.store.mediaGrants.size, 0);
  } finally { await close(); await fake.close(); }
});

test("#111-1 re-authorized staff get a new identity (the old token's removal stands); a failing media server is audited and retried", async () => {
  const f = fixture();
  const fake = await fakeRoomService();
  const { base, close } = await serve(f.store);
  try {
    const grant = await (await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: f.invigilator.headers })).json();
    f.store.unassignStaff(f.ctx, f.exam.id, f.invigilator.id, "invigilator");
    reconcileGrants(f.store);
    assert.equal(f.store.mediaRevocations.size, 1);
    f.store.assignStaff(f.ctx, f.exam.id, f.invigilator.id, "invigilator");
    const renewed = await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: f.invigilator.headers });
    assert.equal(renewed.status, 200);
    const fresh = (await renewed.json()).identity;
    assert.notEqual(fresh, grant.identity, "#129: the new token is a new participant, so removing the old one never kicks it");
    assert.deepEqual([...f.store.mediaRevocations.values()].map((row) => row.identity), [grant.identity], "the revoked token's removal stands");
    f.store.unassignStaff(f.ctx, f.exam.id, f.invigilator.id, "invigilator");
    reconcileGrants(f.store);
    fake.state.fail = 100;
    let clock = Date.now();
    for (let i = 0; i < 6; i++) { await processRevocations(f.store, fake.service, undefined, () => clock); clock += 61_000; }
    const row = [...f.store.mediaRevocations.values()].find((r) => r.identity === grant.identity)!;
    assert.equal(row.attempts, 6);
    assert.equal(row.lastError, "503 unavailable");
    assert.equal(f.store.audit.filter((a) => a.action === "media.revocation_failing" && (a.payload as { identity: string }).identity === grant.identity).length, 1,
      "audited once when it keeps failing");
  } finally { await close(); await fake.close(); }
});

// ---------------------------------------------------------------- #2 worker credentials (#108)

test("#111-2 worker credentials are short-lived and exam-scoped; bootstrap only mints; cross-exam and cross-tenant denied", async () => {
  const f = fixture();
  const g = fixture();
  const otherOrg = "00000000-0000-0000-0000-0000000000aa";
  f.store.orgs.set(otherOrg, { id: otherOrg, name: "Other", slug: "other" });
  const foreignExam = { id: randomUUID(), orgId: otherOrg };
  f.store.exams.set(foreignExam.id, { ...foreignExam, code: "F", title: "Foreign", status: "OPEN", version: 1 });
  const secondExam = f.store.createExam(f.ctx, "SECOND", "Second", { camera: true });
  f.store.openExam(f.ctx, secondExam.id);
  const { base, close } = await serve(f.store);
  const mint = (exam: string, headers: Record<string, string>) => fetch(`${base}/exams/${exam}/worker/credential`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
  const state = (exam: string, credential: string) => fetch(`${base}/exams/${exam}/worker/state`, { headers: { authorization: `Bearer ${credential}` } });
  try {
    // Bootstrap secret: mints, and nothing else.
    assert.equal((await state(f.exam.id, BOOTSTRAP)).status, 401);
    const minted = await mint(f.exam.id, { authorization: `Bearer ${BOOTSTRAP}` });
    assert.equal(minted.status, 201);
    const body = await minted.json();
    assert.ok(body.expires_in_s <= 1800 && body.expires_in_s === WORKER_CREDENTIAL_TTL_S);
    assert.ok(Date.parse(body.expires_at) - Date.now() <= 1800_000 + 1000);
    assert.equal(body.exam_id, f.exam.id);
    assert.ok(f.store.audit.some((row) => row.action === "worker.credential_issued" && (row.payload as any).via === "bootstrap"));
    assert.equal((await state(f.exam.id, body.credential)).status, 200);

    // Scope: another exam of the same organisation, another organisation, another store's key.
    assert.equal((await state(secondExam.id, body.credential)).status, 401, "cross-exam");
    assert.equal((await state(foreignExam.id, body.credential)).status, 401, "cross-tenant");
    assert.equal((await fetch(`${base}/exams/${secondExam.id}/worker/findings`, { method: "POST", headers: { authorization: `Bearer ${body.credential}`, "content-type": "application/json" }, body: JSON.stringify({ findings: [] }) })).status, 401);
    const forged = mintWorkerCredential(g.store, { id: f.exam.id, orgId: f.orgId }).credential;
    assert.notEqual(forged, body.credential);
    const tampered = body.credential.replace(/\.([^.]+)\.(k[0-9a-f]{12})\./, (_m: string, claims: string, key: string) =>
      `.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(claims, "base64url").toString()), exam: secondExam.id })).toString("base64url")}.${key}.`);
    assert.equal((await state(secondExam.id, tampered)).status, 401, "claims cannot be edited");

    // Refresh with the current credential; expired credentials are refused.
    const refreshed = await mint(f.exam.id, { authorization: `Bearer ${body.credential}` });
    assert.equal(refreshed.status, 201);
    assert.ok(f.store.audit.some((row) => row.action === "worker.credential_issued" && (row.payload as any).via === "refresh"));
    assert.equal((await mint(secondExam.id, { authorization: `Bearer ${body.credential}` })).status, 401, "a credential cannot mint for another exam");
    const expired = mintWorkerCredential(f.store, f.exam, Date.now() - 31 * 60_000).credential;
    assert.equal((await state(f.exam.id, expired)).status, 401);

    // An exam admin mints after step-up; an invigilator cannot.
    assert.equal((await mint(f.exam.id, f.adminHeaders)).status, 403, "step-up required");
    f.store.markStepUp(f.admin.raw);
    const staffMinted = await mint(f.exam.id, f.adminHeaders);
    assert.equal(staffMinted.status, 201);
    assert.ok(f.store.audit.some((row) => row.action === "worker.credential_issued" && (row.payload as any).via === "staff" && row.actorId === f.userId));
    assert.equal((await mint(f.exam.id, f.invigilator.headers)).status, 403);
    assert.equal((await mint(foreignExam.id, f.adminHeaders)).status, 404, "another organisation's exam");

    // A closed exam: no new credentials, and the worker is told to stop.
    f.store.closeExam(f.store.lookupStaff(f.admin.raw)!, f.exam.id, true);
    const closed = await mint(f.exam.id, { authorization: `Bearer ${BOOTSTRAP}` });
    assert.equal(closed.status, 409);
    assert.equal((await closed.json()).code, "EXAM_CLOSED");
    const view = await (await state(f.exam.id, body.credential)).json();
    assert.equal(view.status, "CLOSED");
    assert.deepEqual(view.sessions, []);
  } finally { await close(); }
});

// ---------------------------------------------------------------- #3 coverage (see media-phase1 and desktop tests) via the routes

test("#111-3 the LiveKit desk covers a candidate only after the console reports media and the signed webhook shows the join", async () => {
  const f = fixture({ camera: true, media_transport: "livekit" });
  const live = new LiveDesk(f.store);
  const { base, close } = await serve(f.store, ENV, live);
  const path = `${base}/exams/${f.exam.id}/live-desk`;
  try {
    const opened = await fetch(path, { method: "POST", headers: f.invigilator.headers, body: JSON.stringify({ sessionIds: [f.session.id], frames: false }) });
    assert.equal(opened.status, 201);
    const lease = (await opened.json()).lease;
    const heartbeat = (report?: unknown) => fetch(path, { headers: { ...f.invigilator.headers, "x-live-desk": lease,
      ...(report === undefined ? {} : { "x-live-desk-media": typeof report === "string" ? report : JSON.stringify(report) }) } });
    assert.equal((await (await heartbeat()).json()).items[0].covered, false);
    assert.equal((await heartbeat({ connected: true, receiving: [f.session.id] })).status, 200);
    assert.equal(live.hasCoverage(f.session.id), false, "no staff join seen by the media server yet");
    // #129: each token has its own identity, `<sign-in>:<suffix>`; a reconnect's new token joins before the old one leaves.
    const signIn = `staff:${f.invigilator.id}:${f.invigilator.staffSessionId}`;
    live.staffMedia(`${signIn}:00112233aabb`, f.exam.id, true);
    assert.equal((await (await heartbeat({ connected: true, receiving: [f.session.id] })).json()).items[0].covered, true);
    live.staffMedia(`${signIn}:44556677ccdd`, f.exam.id, true);
    live.staffMedia(`${signIn}:00112233aabb`, f.exam.id, false);
    assert.equal((await (await heartbeat({ connected: true, receiving: [f.session.id] })).json()).items[0].covered, true, "the newer token is still in");
    live.staffMedia(`staff:${f.invigilator.id}:${randomUUID()}:8899aabbccdd`, f.exam.id, false);
    assert.equal((await (await heartbeat({ connected: false, receiving: [f.session.id] })).json()).items[0].covered, false, "disconnected");
    assert.equal((await heartbeat("not json")).status, 400);
    const posted = await fetch(`${path}/media`, { method: "POST", headers: { ...f.invigilator.headers, "x-live-desk": lease }, body: JSON.stringify({ connected: true, receiving: [f.session.id] }) });
    assert.equal(posted.status, 204);
    assert.equal(live.hasCoverage(f.session.id), true);
  } finally { live.close(); await close(); }
});

// ---------------------------------------------------------------- #4 webhook ordering

test("#111-4 stream health by participant and track SID: replacement devices, late leaves and reordered events", () => {
  const f = fixture();
  const room = { name: `exam-${f.exam.id}` };
  const t0 = Math.floor(Date.now() / 1000) - 600;
  let n = 0;
  const ev = (event: string, identity: string, offset: number, extra: Partial<WebhookEvent> = {}): WebhookEvent =>
    ({ event, id: `E${++n}`, createdAt: t0 + offset, room, participant: { identity, ...(extra.participant ?? {}) }, ...extra,
      ...(extra.participant ? { participant: { identity, ...extra.participant } } : {}) });
  const lost = () => (f.store.sessions.get(f.session.id)!.timeline || []).filter((e) => e.event_type === "STREAM_LOST").map((e) => e.details?.stream);
  const phoneA = `${f.session.id}:${f.phone.device_credential_id}:phone`;
  // Phone A publishes, then the candidate re-pairs phone B, which publishes; phone A's leave arrives late.
  applyWebhook(f.store, ev("track_published", phoneA, 0, { participant: { sid: "PA_1" }, track: { sid: "TR_A", source: "CAMERA" } }));
  const b = f.store.redeemPhonePairing(f.session.id, f.store.issuePairingToken(f.ctx, f.session.id).token);
  const phoneB = `${f.session.id}:${b.device_credential_id}:phone`;
  applyWebhook(f.store, ev("track_published", phoneB, 10, { participant: { sid: "PB_1" }, track: { sid: "TR_B", source: "CAMERA" } }));
  assert.equal(applyWebhook(f.store, ev("participant_left", phoneA, 12, { participant: { sid: "PA_1" } })).applied, true);
  assert.deepEqual(lost(), [], "the old phone leaving does not mark the new phone's stream lost");
  assert.equal(f.store.sessions.get(f.session.id)!.media!.streams["phone:camera"].live, true);
  // A revoked device's late publish is ignored.
  assert.equal(applyWebhook(f.store, ev("track_published", phoneA, 11, { participant: { sid: "PA_2" }, track: { sid: "TR_A2", source: "CAMERA" } })).applied, false);

  // Laptop: an unpublish delivered before its publish leaves the track removed (tombstone).
  const laptop = `${f.session.id}:${f.laptop.device_credential_id}:laptop`;
  applyWebhook(f.store, ev("track_unpublished", laptop, 21, { participant: { sid: "PL_1" }, track: { sid: "TR_S", source: "SCREEN_SHARE" } }));
  assert.equal(applyWebhook(f.store, ev("track_published", laptop, 20, { participant: { sid: "PL_1" }, track: { sid: "TR_S", source: "SCREEN_SHARE" } })).applied, false);
  assert.equal(f.store.sessions.get(f.session.id)!.media!.streams["laptop:screen_share"], undefined, "never shown live");
  // A removed SID never comes back, even with a later timestamp (SIDs are not reused).
  assert.equal(applyWebhook(f.store, ev("track_published", laptop, 30, { participant: { sid: "PL_1" }, track: { sid: "TR_S", source: "SCREEN_SHARE" } })).applied, false);
  // The laptop's camera; the participant leaves; its late camera publish (same participant SID) is ignored.
  applyWebhook(f.store, ev("track_published", laptop, 31, { participant: { sid: "PL_1" }, track: { sid: "TR_C1", source: "CAMERA" } }));
  applyWebhook(f.store, ev("participant_left", laptop, 40, { participant: { sid: "PL_1" } }));
  assert.deepEqual(lost(), ["laptop:camera"]);
  assert.equal(applyWebhook(f.store, ev("track_published", laptop, 39, { participant: { sid: "PL_1" }, track: { sid: "TR_C0", source: "CAMERA" } })).applied, false);
  // It rejoins (new participant SID) and publishes: restored. The old participant's late unpublish changes nothing.
  applyWebhook(f.store, ev("track_published", laptop, 41, { participant: { sid: "PL_2" }, track: { sid: "TR_C2", source: "CAMERA" } }));
  assert.equal(applyWebhook(f.store, ev("track_unpublished", laptop, 38, { participant: { sid: "PL_1" }, track: { sid: "TR_C1", source: "CAMERA" } })).applied, false);
  assert.equal(f.store.sessions.get(f.session.id)!.media!.streams["laptop:camera"].live, true);
  const restored = (f.store.sessions.get(f.session.id)!.timeline || []).filter((e) => e.event_type === "STREAM_RESTORED");
  assert.deepEqual(restored.map((e) => [e.details?.stream, e.details?.lost_ms]), [["laptop:camera", 1000]]);
  // Two cameras live (rejoin overlap): losing one keeps the stream live.
  applyWebhook(f.store, ev("track_published", laptop, 42, { participant: { sid: "PL_2" }, track: { sid: "TR_C3", source: "CAMERA" } }));
  applyWebhook(f.store, ev("track_unpublished", laptop, 43, { participant: { sid: "PL_2" }, track: { sid: "TR_C2", source: "CAMERA" } }));
  assert.deepEqual(lost(), ["laptop:camera"], "still one live camera track");
});

// ---------------------------------------------------------------- #9 / #10 findings lifecycle and batches

let seq = 0;
function finding(sessionId: string, patch: Partial<FindingInput> = {}): FindingInput {
  const now = Date.now();
  return { finding_id: `f-${++seq}-${randomUUID().slice(0, 8)}`, episode_id: `ep-${seq}-${randomUUID().slice(0, 8)}`, session_id: sessionId,
    type: "FACE_ABSENT", phase: "start", confidence: 0.9, started_at: now - 5_000, evidence: [],
    detector: { name: "face_count", version: "1.0.0" }, ...patch };
}

test("#111-9/10 findings: per-item batch results, nothing recorded for refused items, lifecycle and exam status enforced", async () => {
  const f = fixture();
  const other = fixture();
  const { base, close } = await serve(f.store);
  const headers = () => ({ authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}`, "content-type": "application/json" });
  const post = (body: unknown) => fetch(`${base}/exams/${f.exam.id}/worker/findings`, { method: "POST", headers: headers(), body: JSON.stringify(body) });
  try {
    const good = finding(f.session.id);
    const foreign = finding(other.session.id);
    const tooOld = finding(f.session.id, { started_at: Date.now() - 48 * 3600_000 });
    const response = await post({ findings: [good, foreign, tooOld] });
    assert.equal(response.status, 200, "a mixed batch is answered item by item");
    const { results } = await response.json();
    assert.deepEqual(results.map((r: any) => [r.status, r.code ?? null]), [["accepted", null], ["rejected", "NOT_FOUND"], ["rejected", "VALIDATION"]]);
    assert.equal(results[1].retryable, false);
    const ai = f.store.sessions.get(f.session.id)!.ai!;
    assert.deepEqual(ai.seen, [good.finding_id], "refused findings leave no dedup id");
    // A corrected retry of a refused item is accepted (not mistaken for a replay).
    const fixed = { ...tooOld, started_at: Date.now() - 1000 };
    assert.equal((await (await post({ findings: [fixed] })).json()).results[0].status, "accepted");
    assert.equal((await (await post({ findings: [good] })).json()).results[0].status, "duplicate");

    // Precheck (READY) and paused sessions: start reports are refused; an end report for an
    // episode opened in the exam is accepted.
    f.session.observed = f.session.desired = "PAUSED";
    const during = (await (await post({ findings: [finding(f.session.id)] })).json()).results[0];
    assert.equal(during.code, "SESSION_NOT_IN_EXAM");
    const end = finding(f.session.id, { episode_id: good.episode_id, phase: "end", ended_at: Date.now() - 100 });
    assert.equal((await (await post({ findings: [end] })).json()).results[0].status, "accepted");
    assert.ok(ai.episodes.find((e) => e.id === good.episode_id)!.endedAt);
    const orphanEnd = finding(f.session.id, { phase: "end", ended_at: Date.now() - 100 });
    assert.equal((await (await post({ findings: [orphanEnd] })).json()).results[0].code, "SESSION_NOT_IN_EXAM");
    f.session.desired = f.session.observed = "READY";
    assert.throws(() => ingestFinding(f.store, f.exam.id, finding(f.session.id)), /in the exam/);

    // Worker state carries the authoritative lifecycle for gating detectors.
    const state = await (await fetch(`${base}/exams/${f.exam.id}/worker/state`, { headers: headers() })).json();
    assert.deepEqual(state.sessions.map((s: any) => [s.lifecycle, s.desired, s.in_exam]), [["READY", "READY", false]]);

    // A just-closed exam takes only findings observed while the session was in it (#144 F1), one by
    // one; once FINDING_LATE_MS has passed it takes no findings at all.
    f.session.desired = f.session.observed = "IN_EXAM";
    f.store.closeExam({ ...f.ctx, stepUpUntil: Date.now() + 60_000 }, f.exam.id, true);
    const late = await post({ findings: [finding(f.session.id)] });
    assert.equal(late.status, 200);
    assert.equal((await late.json()).results[0].code, "SESSION_NOT_IN_EXAM", "this session's in-exam time was not recorded: judged on its state now (ended)");
    f.store.exams.get(f.exam.id)!.closedAt = Date.now() - FINDING_LATE_MS - 1_000;
    const closed = await post({ findings: [finding(f.session.id)] });
    assert.equal(closed.status, 409);
    assert.equal((await closed.json()).code, "EXAM_CLOSED");
  } finally { await close(); }
});

// ---------------------------------------------------------------- #13 escalation

test("#111-13 escalation releases the claim and only a lead can take the escalated item", async () => {
  const f = fixture();
  const lead = addStaff(f.store, f.orgId, "lead-" + randomUUID().slice(0, 6), ["lead_invigilator"]);
  f.store.assignStaff(f.ctx, f.exam.id, lead.id, "lead_invigilator");
  const item = ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "MULTIPLE_FACES" })).item!;
  const { base, close } = await serve(f.store);
  const queue = `${base}/exams/${f.exam.id}/queue`;
  try {
    assert.equal((await fetch(`${queue}/${item.id}/claim`, { method: "POST", headers: f.invigilator.headers })).status, 200);
    assert.equal((await fetch(`${queue}/${item.id}/resolve`, { method: "POST", headers: f.invigilator.headers, body: JSON.stringify({ action: "escalated", reason: "lead please" }) })).status, 200);
    assert.equal(f.store.triageItems.get(item.id)!.claimedBy, undefined, "escalation releases the claim");
    assert.equal((await fetch(`${queue}/${item.id}/claim`, { method: "POST", headers: f.invigilator.headers })).status, 403);
    assert.equal(f.store.triageItems.get(item.id)!.claimedBy, undefined, "the invigilator cannot hold it away from the lead");
    assert.equal((await fetch(`${queue}/${item.id}/claim`, { method: "POST", headers: lead.headers })).status, 200);
  } finally { await close(); }
});

// ---------------------------------------------------------------- #14 per-exam permissions

test("#111-14 exam-scoped routes use the roles assigned on that exam, not every organisation role", async () => {
  const f = fixture();
  const both = addStaff(f.store, f.orgId, "both-" + randomUUID().slice(0, 6), ["reviewer", "invigilator"]);
  f.store.assignStaff(f.ctx, f.exam.id, both.id, "reviewer");
  const item = ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "MULTIPLE_FACES" })).item!;
  const live = new LiveDesk(f.store);
  const { base, close } = await serve(f.store, ENV, live);
  try {
    assert.equal(f.store.examContext(both.ctx, f.exam.id).permissions.has("session.live_view"), false);
    assert.equal(f.store.examContext(both.ctx, f.exam.id).permissions.has("review.annotate"), true);
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: both.headers })).status, 403, "no live media");
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/queue`, { headers: both.headers })).status, 403, "no queue");
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/queue/${item.id}/claim`, { method: "POST", headers: both.headers })).status, 403);
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/live-desk`, { method: "POST", headers: both.headers, body: JSON.stringify({ sessionIds: [f.session.id] }) })).status, 403, "no live desk");
    // Assigned as invigilator too: now they can.
    f.store.assignStaff(f.ctx, f.exam.id, both.id, "invigilator");
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/media/token`, { method: "POST", headers: both.headers })).status, 200);
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/queue`, { headers: both.headers })).status, 200);
    // An exam admin keeps organisation-wide access without an assignment.
    assert.equal((await fetch(`${base}/exams/${f.exam.id}/queue`, { headers: f.adminHeaders })).status, 200);
  } finally { live.close(); await close(); }
});

// ---------------------------------------------------------------- #15 close and receipts

test("#111-15 force-close finalizes saved attempts in the same transaction; a retried submit after close returns the receipt", async () => {
  const store = new Store();
  const { base, close } = await serve(store, { NODE_ENV: "test" });
  try {
    const c = await startedCandidate(store, base);
    await c.answer(0, "saved answer");
    store.markStepUp(c.staff.raw);
    const closed = await fetch(`${base}/exams/${c.exam.id}/close`, { method: "POST", headers: c.staffHeaders, body: JSON.stringify({ force: true }) });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).finalized_attempts, 1);
    const attempt = store.examAttempts.get(c.enrollment.id)!;
    assert.ok(attempt.receipt, "the receipt exists when the close returns");
    assert.equal(attempt.receipt!.reason, "exam_closed");
    assert.equal(attempt.answers[attempt.order[0]], "saved answer");
    // The candidate's submit (e.g. a retry after a lost response) gets that receipt back.
    const retry = await c.candidate("submit", "POST", { version: attempt.version });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(retry.json.receipt.id, attempt.receipt!.id);
  } finally { await close(); }
});

test("#111-15 a candidate who submitted keeps getting the receipt after the exam closes", async () => {
  const store = new Store();
  const { base, close } = await serve(store, { NODE_ENV: "test" });
  try {
    const c = await startedCandidate(store, base);
    await c.answer(0, "final");
    const submitted = await c.candidate("submit", "POST", { version: store.examAttempts.get(c.enrollment.id)!.version });
    assert.equal(submitted.status, 200);
    // The session ends asynchronously; close the exam before the agent acknowledges.
    c.session.desired = c.session.observed = "IN_EXAM";
    store.exams.get(c.exam.id)!.status = "CLOSED";
    const retry = await c.candidate("submit", "POST", { version: 0 });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(retry.json.receipt.id, submitted.json.receipt.id);
  } finally { await close(); }
});
