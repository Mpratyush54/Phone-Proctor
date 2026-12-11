import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";
import { createApp } from "../src/app.js";
import { loadConfig, mediaEnabled } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import { admitMutation } from "../src/admission.js";
import { isCheckpointedRequest } from "../src/db/checkpoint.js";
import {
  BEACON_MAX_GAP_MS, BEACON_MIN_GAP_MS, SCREEN_CODE_ALPHABET, SCREEN_CODE_SKEW_MS, SCREEN_CODE_WINDOW_MS, applyWebhook, beaconSchedule,
  screenCode, signJwt, verifyBeacon, verifyJwt, verifyScreenCode,
} from "../src/media.js";
import { startedCandidate } from "./helpers/candidate.js";
import { grantConsent } from "./helpers/consent.js";

const KEY = "devkey";
const SECRET = "test-livekit-secret-that-is-long-enough-000";
const MEDIA_ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET } as const;

async function serve(store: Store, env: Record<string, string> = MEDIA_ENV) {
  const server = http.createServer(createApp(loadConfig(env), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" } };
}

function fixture(policy: Record<string, unknown> = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" }) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "MEDIA", "Media exam", policy);
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "m1", display_name: "Candidate" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, laptop.device_credential_id); // #123: media tokens need the notices
  grantConsent(store, session.id, phone.device_credential_id);
  const adminHeaders = { cookie: `pp_session=${admin.raw}`, "x-csrf-token": admin.csrf, "content-type": "application/json" };
  return { store, orgId, ctx, exam, session, laptop, phone, adminHeaders };
}

const deviceHeaders = (cred: { refresh_token: string; device_credential_id: string }) =>
  ({ authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id });
const claimsOf = (token: string) => verifyJwt(SECRET, token) as Record<string, any>;

test("media config: production needs wss and a complete, strong configuration; health reports it", () => {
  const prod = { NODE_ENV: "production", DATABASE_URL: "postgres://x", SESSION_SECRET: "s".repeat(40), TOKEN_PEPPER: "p".repeat(40),
    DESKTOP_GATEWAY_KEY: "d".repeat(40), OIDC_ISSUER: "https://idp.example.edu", OIDC_CLIENT_SECRET: "c".repeat(20), OIDC_CLIENT_ID: "pp",
    OIDC_REDIRECT_URL: "https://exam.example.edu/api/v1/auth/callback", OIDC_STEP_UP_ACR: "mfa", ORIGIN_ALLOWLIST: "https://exam.example.edu" };
  assert.doesNotThrow(() => loadConfig(prod), "media stays optional");
  const lk = { LIVEKIT_URL: "wss://media.example.edu", LIVEKIT_API_KEY: "APIkey", LIVEKIT_API_SECRET: "x".repeat(40) };
  assert.equal(mediaEnabled(loadConfig({ ...prod, ...lk })), true);
  assert.throws(() => loadConfig({ ...prod, ...lk, LIVEKIT_URL: "ws://media.example.edu" }), /wss/);
  assert.throws(() => loadConfig({ ...prod, ...lk, LIVEKIT_API_SECRET: undefined }), /set together/);
  assert.throws(() => loadConfig({ ...prod, ...lk, LIVEKIT_API_SECRET: "secret" }), /LIVEKIT_API_SECRET/);
  assert.throws(() => loadConfig({ NODE_ENV: "test", LIVEKIT_URL: "https://media" }), /ws:\/\/ or wss:\/\//);
  assert.equal(mediaEnabled(loadConfig({ NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:7880" })), false, "no key/secret: media disabled");
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { LIVEKIT_URL: "ws://x", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s" });
    assert.equal(new Store().health().livekit, "configured");
    delete process.env.LIVEKIT_API_SECRET;
    assert.equal(new Store().health().livekit, "unconfigured");
  } finally {
    for (const name of ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  }
});

test("device media tokens: publish-only, policy-limited sources, only while the exam or its checks run", async () => {
  const f = fixture();
  const { base, close } = await serve(f.store);
  const url = `${base}/sessions/${f.session.id}/media/token`;
  const laptopUrl = `${base}/desktop/${f.session.id}/media/token`;
  // #111: the laptop asks on its managed-desktop path; the phone keeps the sessions path.
  const post = (headers: Record<string, string>, target?: string) => fetch(target ??
    (headers["x-device-credential-id"] === f.laptop.device_credential_id ? laptopUrl : url), { method: "POST", headers });
  try {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ ...deviceHeaders(f.laptop), authorization: "Bearer forged" })).status, 401);
    assert.equal((await post(deviceHeaders(f.laptop), `${base}/desktop/${randomUUID()}/media/token`)).status, 401);
    assert.equal((await post(deviceHeaders(f.laptop), url)).status, 401, "a laptop credential is not a phone credential");
    assert.equal((await post(deviceHeaders(f.phone), laptopUrl)).status, 401, "a phone credential is not a laptop credential");
    const issued = await post(deviceHeaders(f.laptop));
    assert.equal(issued.status, 200);
    const body = await issued.json();
    assert.equal(body.url, MEDIA_ENV.LIVEKIT_URL);
    assert.equal(body.room, `exam-${f.exam.id}`);
    assert.match(body.identity, new RegExp(`^${f.session.id}:${f.laptop.device_credential_id}:laptop:[0-9a-f]{12}$`), "session:device:kind plus a per-token suffix (#129)");
    const claims = claimsOf(body.token);
    assert.ok(claims, "signed with the API secret");
    assert.equal(claims.iss, KEY);
    assert.equal(claims.sub, body.identity);
    assert.equal(claims.exp - claims.iat, 600);
    assert.deepEqual(claims.video, { room: body.room, roomJoin: true, canPublish: true, canSubscribe: false, canPublishData: false,
      canUpdateOwnMetadata: false, canPublishSources: ["camera", "screen_share", "microphone"] });

    const phone = await (await post(deviceHeaders(f.phone))).json();
    assert.match(phone.identity, new RegExp(`^${f.session.id}:${f.phone.device_credential_id}:phone:[0-9a-f]{12}$`));
    assert.deepEqual(claimsOf(phone.token).video.canPublishSources, ["camera"]);
    assert.equal(claimsOf(phone.token).video.canSubscribe, false);

    const policy = f.store.policies.get(f.store.exams.get(f.exam.id)!.policyId!)!;
    policy.body = { camera: true, media_transport: "livekit" };
    assert.deepEqual(claimsOf((await (await post(deviceHeaders(f.laptop))).json()).token).video.canPublishSources, ["camera"]);
    assert.equal((await post(deviceHeaders(f.phone))).status, 409, "phone evidence off: no phone stream");
    policy.body = { camera: true, screen: true };
    assert.equal((await post(deviceHeaders(f.laptop))).status, 409, "legacy preview transport by default");

    policy.body = { camera: true, media_transport: "livekit" };
    f.session.desired = f.session.observed = "IN_EXAM";
    assert.equal((await post(deviceHeaders(f.laptop))).status, 200);
    f.session.desired = "PAUSED";
    assert.equal((await post(deviceHeaders(f.laptop))).status, 409, "paused sessions unpublish");
    f.session.desired = f.session.observed = "ENDED";
    assert.equal((await post(deviceHeaders(f.laptop))).status, 409);
  } finally { await close(); }

  const unconfigured = await serve(f.store, { NODE_ENV: "test" });
  try {
    f.session.desired = f.session.observed = "READY";
    assert.equal((await fetch(`${unconfigured.base}/desktop/${f.session.id}/media/token`, { method: "POST", headers: deviceHeaders(f.laptop) })).status, 503);
  } finally { await unconfigured.close(); }
});

test("staff media tokens: subscribe-only and hidden, scoped to assigned exams, CSRF-protected", async () => {
  const f = fixture();
  const other = f.store.createExam(f.ctx, "OTHER", "Other", { camera: true });
  const invigilator = addStaff(f.store, f.orgId, "inv", ["invigilator"]);
  const reviewer = addStaff(f.store, f.orgId, "rev", ["reviewer"]);
  f.store.staffAssignments.push({ examId: f.exam.id, userId: invigilator.id, role: "invigilator" });
  const { base, close } = await serve(f.store);
  const post = (exam: string, headers: Record<string, string>) => fetch(`${base}/exams/${exam}/media/token`, { method: "POST", headers });
  try {
    assert.equal((await post(f.exam.id, {})).status, 401);
    assert.equal((await post(f.exam.id, { ...invigilator.headers, "x-csrf-token": "wrong" })).status, 403);
    const issued = await post(f.exam.id, invigilator.headers);
    assert.equal(issued.status, 200);
    const body = await issued.json();
    const claims = claimsOf(body.token);
    assert.match(claims.sub, new RegExp(`^staff:${invigilator.id}:`));
    assert.deepEqual(claims.video, { room: `exam-${f.exam.id}`, roomJoin: true, canPublish: false, canSubscribe: true,
      canPublishData: false, canUpdateOwnMetadata: false, hidden: true });
    assert.ok([403, 404].includes((await post(other.id, invigilator.headers)).status), "unassigned exam is out of scope");
    assert.ok([403, 404].includes((await post(f.exam.id, reviewer.headers)).status), "reviewers have no live view");
    assert.equal((await post(other.id, f.adminHeaders)).status, 200, "exam admins see every exam in the organization");
    assert.ok(f.store.audit.some((row) => row.action === "media.subscribe_token"));
  } finally { await close(); }
});

function webhook(base: string, event: Record<string, unknown>, opts: { secret?: string; key?: string; tamper?: boolean; type?: string } = {}) {
  const body = JSON.stringify(event);
  const digest = createHash("sha256").update(body).digest("base64");
  const now = Math.floor(Date.now() / 1000);
  const token = signJwt(opts.secret ?? SECRET, { iss: opts.key ?? KEY, nbf: now, exp: now + 300, sha256: digest });
  return fetch(`${base}/media/livekit-webhook`, { method: "POST",
    headers: { authorization: token, "content-type": opts.type ?? "application/webhook+json" }, body: opts.tamper ? body.replace("}", ",\"x\":1}") : body });
}

test("LiveKit webhooks: only signed bodies count; stream loss and recovery reach the proctor wall once", async () => {
  const f = fixture();
  const { base, close } = await serve(f.store);
  const room = { name: `exam-${f.exam.id}` };
  const laptop = { identity: `${f.session.id}:${f.laptop.device_credential_id}:laptop` };
  const t0 = Math.floor(Date.now() / 1000) - 100;
  const event = (name: string, id: string, offset: number, extra: Record<string, unknown> = {}) =>
    ({ event: name, id, createdAt: String(t0 + offset), room, participant: laptop, ...extra });
  const timeline = () => (f.store.sessions.get(f.session.id)!.timeline || []).filter((e) => e.event_type.startsWith("STREAM_"));
  try {
    f.session.desired = f.session.observed = "IN_EXAM";
    const published = event("track_published", "EV1", 0, { track: { sid: "TR1", source: "CAMERA" } });
    assert.equal((await webhook(base, published, { secret: "another-secret-another-secret-0000" })).status, 401);
    assert.equal((await webhook(base, published, { key: "otherkey" })).status, 401);
    assert.equal((await webhook(base, published, { tamper: true })).status, 401, "body digest must match");
    assert.equal((await fetch(`${base}/media/livekit-webhook`, { method: "POST", headers: { "content-type": "application/webhook+json" }, body: "{}" })).status, 401);
    assert.equal((await webhook(base, published, { type: "application/json" })).status, 415);
    assert.equal(f.store.sessions.get(f.session.id)!.media, undefined, "nothing unsigned changed state");

    assert.equal((await webhook(base, published)).status, 200);
    assert.equal(timeline().length, 0, "first publish is not an alert");
    await webhook(base, event("track_published", "EV2", 1, { track: { source: 3 } }));
    const lost = event("track_unpublished", "EV3", 10, { track: { source: "SCREEN_SHARE" } });
    assert.equal((await webhook(base, lost)).status, 200);
    await webhook(base, lost);
    await webhook(base, { ...lost, id: "EV3-redelivered" });
    assert.deepEqual(timeline().map((e) => [e.event_type, e.details?.stream]), [["STREAM_LOST", "laptop:screen_share"]], "idempotent");
    const snapshot = f.store.snapshot(f.exam.id).sessions.find((s) => s.session_id === f.session.id)!;
    assert.equal(snapshot.stream_signal?.kind, "STREAM_LOST");
    assert.equal(snapshot.stream_signal?.stream, "laptop:screen_share");

    await webhook(base, event("track_published", "EV0-late", 5, { track: { source: "SCREEN_SHARE" } }));
    assert.equal(timeline().length, 1, "an older event delivered late is ignored");
    await webhook(base, event("track_published", "EV4", 25, { track: { source: "SCREEN_SHARE" } }));
    const restored = timeline().at(-1)!;
    assert.equal(restored.event_type, "STREAM_RESTORED");
    assert.equal(restored.details?.lost_ms, 15_000);

    await webhook(base, event("participant_left", "EV5", 30));
    assert.deepEqual(timeline().slice(2).map((e) => e.details?.stream).sort(), ["laptop:camera", "laptop:screen_share"]);

    // Outside the exam a stream that stops is not an alert, and coming back is not a recovery.
    f.session.desired = f.session.observed = "PAUSED";
    await webhook(base, event("track_published", "EV6", 40, { track: { source: "CAMERA" } }));
    await webhook(base, event("track_unpublished", "EV7", 41, { track: { source: "CAMERA" } }));
    f.session.desired = f.session.observed = "IN_EXAM";
    await webhook(base, event("track_published", "EV8", 42, { track: { source: "CAMERA" } }));
    assert.equal(timeline().length, 5, "restore after the participant left");
    await webhook(base, event("track_unpublished", "EV9", 43, { track: { source: "CAMERA" } }));
    await webhook(base, event("track_published", "EV10", 44, { track: { source: "CAMERA" } }));
    assert.equal(timeline().length, 7);

    // Identities that do not match a device of that session in that exam's room are ignored.
    const before = timeline().length;
    const strangers = [
      { ...event("track_unpublished", "S1", 50, { track: { source: "CAMERA" } }), room: { name: `exam-${randomUUID()}` } },
      { ...event("track_unpublished", "S2", 50, { track: { source: "CAMERA" } }), participant: { identity: `${f.session.id}:${f.phone.device_credential_id}:laptop` } },
      { ...event("track_unpublished", "S3", 50, { track: { source: "CAMERA" } }), participant: { identity: "staff:x:y" } },
    ];
    for (const stranger of strangers) assert.equal((await (await webhook(base, stranger)).json()).applied, false);
    assert.equal(timeline().length, before);
  } finally { await close(); }
  const off = await serve(f.store, { NODE_ENV: "test" });
  try { assert.equal((await webhook(off.base, { event: "room_started" })).status, 404, "no webhook without media configuration"); }
  finally { await off.close(); }
});

test("webhook and device token admission before the write queue", () => {
  const store = new Store();
  const cfg = loadConfig(MEDIA_ENV);
  const admit = admitMutation(store, { mediaWebhook: (header) => !!header && !!verifyJwt(cfg.LIVEKIT_API_SECRET!, header) });
  const req = (path: string, headers: Record<string, string> = {}) => ({ path, method: "POST", headers, body: {}, socket: {},
    get: (name: string) => headers[name.toLowerCase()] } as unknown as Request);
  const now = Math.floor(Date.now() / 1000);
  assert.deepEqual(admit(req("/api/v1/media/livekit-webhook", { authorization: signJwt(SECRET, { iss: KEY, exp: now + 60, sha256: "x" }) })), { lane: "normal" });
  assert.equal((admit(req("/api/v1/media/livekit-webhook", { authorization: "x.y.z" })) as { status: number }).status, 401);
  assert.equal((admitMutation(store)(req("/api/v1/media/livekit-webhook", { authorization: "x" })) as { status: number }).status, 401);
  assert.equal((admit(req(`/api/v1/sessions/${randomUUID()}/media/token`, { authorization: "Bearer nope", "x-device-credential-id": "d" })) as { code: string }).code, "AUTH_DENIED");
  assert.equal(isCheckpointedRequest("GET", "/api/v1/candidate/beacon-schedule"), true, "issued beacons are stored durably");
  assert.equal(isCheckpointedRequest("GET", "/api/v1/candidate/screen-code"), false);
});

test("rotating screen code: HMAC of the session and 6 s window, current window and a 2 s skew accepted", async () => {
  const store = new Store();
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  try {
    const c = await startedCandidate(store, base);
    const response = await c.candidate("screen-code");
    assert.equal(response.status, 200);
    const { code, valid_until, window_ms } = response.json;
    assert.equal(window_ms, SCREEN_CODE_WINDOW_MS);
    assert.match(code, new RegExp(`^[${SCREEN_CODE_ALPHABET}]{6}$`));
    assert.ok(!/[01OI]/.test(code));
    assert.ok(valid_until > Date.now() - 1000 && valid_until % SCREEN_CODE_WINDOW_MS === 0);
    assert.equal((await fetch(`${base}/candidate/screen-code`, { headers: { "x-exam-desktop": c.proof } })).status, 401, "needs the candidate cookie");
    assert.equal((await fetch(`${base}/candidate/screen-code`)).status, 403, "needs the desktop app");

    const at = 1_800_000_000_000 + 3_000;
    const current = screenCode(store, c.session.id, at).code;
    assert.equal(verifyScreenCode(store, c.session.id, current, at), true);
    assert.equal(verifyScreenCode(store, c.session.id, current.toLowerCase(), at), true);
    // #118: the previous window's code only within the skew after it ends, never the whole window.
    const next = Math.floor(at / SCREEN_CODE_WINDOW_MS + 1) * SCREEN_CODE_WINDOW_MS;
    assert.equal(verifyScreenCode(store, c.session.id, current, next + SCREEN_CODE_SKEW_MS - 1), true, "previous window, within the skew");
    assert.equal(verifyScreenCode(store, c.session.id, current, next + SCREEN_CODE_SKEW_MS), false, "previous window, after the skew");
    assert.equal(verifyScreenCode(store, c.session.id, current, at + 2 * SCREEN_CODE_WINDOW_MS), false, "two windows later");
    assert.equal(verifyScreenCode(store, randomUUID(), current, at), false, "another session");
    assert.equal(verifyScreenCode(store, c.session.id, "ÅÅÅ", at), false);
    assert.notEqual(screenCode(store, c.session.id, at + SCREEN_CODE_WINDOW_MS).code, current);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("beacon schedule: server-random signed chirps, stored per session, stable across polls", async () => {
  const store = new Store();
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  try {
    const c = await startedCandidate(store, base);
    // #111: the candidate route has the laptop route's policy and lifecycle checks.
    assert.equal((await c.candidate("beacon-schedule?count=8")).status, 409, "the exam policy does not use the beacon");
    store.policies.get(c.exam.policyId!)!.body = { camera: true, audio_beacon: true };
    c.session.desired = "PAUSED";
    assert.equal((await c.candidate("beacon-schedule?count=8")).status, 409, "not during a pause");
    c.session.desired = "IN_EXAM";
    const first = await c.candidate("beacon-schedule?count=8");
    assert.equal(first.status, 200);
    const schedule = first.json;
    assert.equal(schedule.chirps.length, 8);
    assert.equal(schedule.audible_fallback, false);
    let previous = schedule.server_time;
    for (const chirp of schedule.chirps) {
      assert.ok(chirp.at - previous >= BEACON_MIN_GAP_MS && chirp.at - previous <= BEACON_MAX_GAP_MS, "20 to 90 s apart");
      assert.ok(chirp.freq_hz >= 18_500 && chirp.freq_hz <= 19_500);
      assert.ok(chirp.fallback_freq_hz >= 2_000 && chirp.fallback_freq_hz <= 4_000);
      previous = chirp.at;
    }
    assert.equal(verifyBeacon(store, c.session.id, schedule.chirps, false, schedule.key_id, schedule.signature), true);
    const forged = schedule.chirps.map((chirp: { at: number }, i: number) => i === 0 ? { ...chirp, at: chirp.at + 1 } : chirp);
    assert.equal(verifyBeacon(store, c.session.id, forged, false, schedule.key_id, schedule.signature), false);
    assert.equal(verifyBeacon(store, randomUUID(), schedule.chirps, false, schedule.key_id, schedule.signature), false);
    const again = (await c.candidate("beacon-schedule?count=3")).json;
    assert.deepEqual(again.chirps, schedule.chirps.slice(0, 3), "polling does not reshuffle issued chirps");
    assert.deepEqual(store.sessions.get(c.session.id)!.beacon!.chirps.slice(0, 8), schedule.chirps, "stored for matching");
    assert.equal((await c.candidate("beacon-schedule?count=0")).status, 400);
    assert.equal((await c.candidate("beacon-schedule?count=21")).status, 400);
    assert.equal((await c.candidate("beacon-schedule?count=2&fallback=audible")).json.audible_fallback, false, "a candidate cannot ask for audible tones");
    const later = beaconSchedule(store, c.session.id, 2, false, schedule.chirps.at(-1).at + 1);
    assert.ok(later.chirps[0].seq > schedule.chirps.at(-1).seq, "past chirps are never reissued");
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("applyWebhook ignores rooms, events and identities it does not own", () => {
  const f = fixture();
  assert.equal(applyWebhook(f.store, { event: "room_started", room: { name: `exam-${f.exam.id}` } }).applied, false);
  assert.equal(applyWebhook(f.store, { event: "track_published", room: { name: "lobby" }, participant: { identity: "a" } }).applied, false);
});
