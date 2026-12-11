import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createApp, mediaConnectSources } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store, type StaffContext } from "../src/store.js";
import { isCheckpointedRequest } from "../src/db/checkpoint.js";
import { SCREEN_CODE_ALPHABET, verifyScreenCode } from "../src/media.js";

/** Phase 1 media follow-ups: laptop beacon and screen-code routes, microphone readiness, LiveKit desk leases (#94/#95/#97/#98). */

const MEDIA_ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "test-livekit-secret-that-is-long-enough-000" };

function fixture(policy: Record<string, unknown>) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "MEDIA", "Media exam", policy);
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "m1", display_name: "Candidate" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  return { store, ctx, exam, session, laptop, staffHeaders: { cookie: `pp_session=${admin.raw}`, "x-csrf-token": admin.csrf } };
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig(MEDIA_ENV), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const device = (cred: { refresh_token: string; device_credential_id: string }) =>
  ({ authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id });

test("laptop beacon schedule: device credential, audio_beacon policy and an active exam only", async () => {
  const f = fixture({ camera: true, audio_beacon: true });
  const { base, close } = await serve(f.store);
  const url = `${base}/desktop/${f.session.id}/beacon-schedule`;
  try {
    assert.equal(isCheckpointedRequest("GET", `/api/v1/desktop/${f.session.id}/beacon-schedule`), true, "issued chirps are stored durably");
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { ...device(f.laptop), authorization: "Bearer forged" } })).status, 401);
    assert.equal((await fetch(url, { headers: device(f.laptop) })).status, 409, "not in the exam yet");
    f.session.desired = f.session.observed = "IN_EXAM";
    const response = await fetch(`${url}?count=3`, { headers: device(f.laptop) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.chirps.length, 3);
    assert.equal(typeof body.signature, "string");
    assert.equal(typeof body.server_time, "number");
    assert.deepEqual(f.session.beacon!.chirps.slice(0, 3), body.chirps, "the same store the candidate route uses");
    assert.equal((await fetch(`${url}?count=99`, { headers: device(f.laptop) })).status, 400);
    // #111: the laptop path is under /desktop/ (managed-desktop ingress); the old path is gone.
    assert.ok([401, 404].includes((await fetch(`${base}/sessions/${f.session.id}/beacon-schedule`, { headers: device(f.laptop) })).status));
    // Audible fallback is server policy only: a device asking for it changes nothing.
    assert.equal((await (await fetch(`${url}?count=1&fallback=audible`, { headers: device(f.laptop) })).json()).audible_fallback, false);
    const policy = f.store.policies.get(f.store.exams.get(f.exam.id)!.policyId!)!;
    policy.body = { camera: true, audio_beacon: true, audio_beacon_audible: true };
    assert.equal((await (await fetch(`${url}?count=1`, { headers: device(f.laptop) })).json()).audible_fallback, true, "policy turns it on");
    policy.body = { camera: true };
    assert.equal((await fetch(url, { headers: device(f.laptop) })).status, 409, "policy without the beacon");
  } finally { await close(); }
});

test("laptop screen code: same rotating code as the exam page, device credential required", async () => {
  const f = fixture({ camera: true, screen: true });
  const { base, close } = await serve(f.store);
  const url = `${base}/desktop/${f.session.id}/screen-code`;
  try {
    assert.equal((await fetch(url)).status, 401);
    f.session.desired = f.session.observed = "PAUSED";
    assert.equal((await fetch(url, { headers: device(f.laptop) })).status, 409, "paused: no code");
    f.session.desired = f.session.observed = "IN_EXAM";
    const body = await (await fetch(url, { headers: device(f.laptop) })).json();
    assert.match(body.code, new RegExp(`^[${SCREEN_CODE_ALPHABET}]{6}$`));
    assert.equal(verifyScreenCode(f.store, f.session.id, body.code, body.server_time), true);
    assert.ok(body.valid_until > body.server_time);
  } finally { await close(); }
});

test("laptop screen code during the pre-exam checks: the placement step's code is served before the exam window opens", async () => {
  // Real run: placement failed 3/3 (screen_code_not_seen) because the laptop drew no code before the
  // exam window. The desktop app's checks screen now draws this one; it must be served in READY.
  const f = fixture({ camera: true, screen: true });
  const { base, close } = await serve(f.store);
  const url = `${base}/desktop/${f.session.id}/screen-code`;
  try {
    f.session.desired = f.session.observed = "READY";
    const response = await fetch(url, { headers: device(f.laptop) });
    assert.equal(response.status, 200, "pre-exam checks: the code is shown");
    const body = await response.json();
    assert.equal(verifyScreenCode(f.store, f.session.id, body.code, body.server_time), true);
    assert.equal(verifyScreenCode(f.store, f.session.id, body.code, body.valid_until + 1_000), true, "a phone frame a moment after the turnover still counts");
    assert.equal(body.window_ms, 6_000);
    assert.ok(body.valid_until - body.server_time <= body.window_ms, "the app refreshes it within one window");
  } finally { await close(); }
});

test("microphone readiness: a LiveKit policy with microphone needs the candidate's microphone consent", () => {
  const f = fixture({ camera: true, microphone: true, media_transport: "livekit" });
  f.store.assessments.set(f.exam.id, {} as never);
  f.session.connectivity = "online";
  f.store.candidateAccess.set(f.session.enrollmentId, { deviceId: f.laptop.device_credential_id, browserHash: "h", browserExpires: Date.now() + 60_000 } as never);
  f.store.agentCapabilities.set(f.session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: f.laptop.device_credential_id });
  assert.equal(f.store.assessmentReady(f.session.id), false, "microphone requested but not consented");
  f.store.agentCapabilities.set(f.session.id, { allowed: ["camera", "microphone"], observationMode: "desktop-v1", deviceId: f.laptop.device_credential_id });
  assert.equal(f.store.assessmentReady(f.session.id), true);
  const policy = f.store.policies.get(f.store.exams.get(f.exam.id)!.policyId!)!;
  policy.body = { camera: true, microphone: true };
  f.store.agentCapabilities.set(f.session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: f.laptop.device_credential_id });
  assert.equal(f.store.assessmentReady(f.session.id), true, "no live audio path without LiveKit: not required");
});

test("exam detail reports the media transport; LiveKit desk leases prove coverage without JPEG demand", async () => {
  const f = fixture({ camera: true, screen: true, media_transport: "livekit" });
  const { base, close } = await serve(f.store);
  try {
    const detail = await (await fetch(`${base}/exams/${f.exam.id}`, { headers: f.staffHeaders })).json();
    assert.equal(detail.media_transport, "livekit");
    assert.equal(detail.media_available, true);
  } finally { await close(); }
  const desk = new LiveDesk(f.store);
  try {
    f.session.desired = f.session.observed = "IN_EXAM";
    f.session.connectivity = "online";
    f.store.agentCapabilities.set(f.session.id, { allowed: ["camera", "screen"], observationMode: "desktop-v1" });
    const ctx: StaffContext = f.ctx;
    const lease = desk.start(ctx, f.exam.id, [f.session.id], "room", undefined, false);
    // #111: a LiveKit lease is not supervision until media is actually connected and received.
    assert.equal(desk.hasCoverage(f.session.id), false, "no coverage before media connects");
    desk.report(ctx, f.exam.id, lease.id, { connected: true, receiving: [f.session.id] });
    assert.equal(desk.hasCoverage(f.session.id), false, "the console's word alone is not enough");
    const identity = `staff:${ctx.userId}:${ctx.staffSessionId ?? "local"}`;
    desk.staffMedia(identity, f.exam.id, true);
    assert.equal(desk.hasCoverage(f.session.id), true, "connected, receiving, and the media server saw the join");
    desk.report(ctx, f.exam.id, lease.id, { connected: true, receiving: [] });
    assert.equal(desk.hasCoverage(f.session.id), false, "video for this candidate lost");
    desk.report(ctx, f.exam.id, lease.id, { connected: true, receiving: [f.session.id] });
    desk.staffMedia(identity, f.exam.id, false);
    assert.equal(desk.hasCoverage(f.session.id), false, "the media server saw the staff participant leave");
    desk.staffMedia(identity, f.exam.id, true);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 8_000;
      assert.equal(desk.hasCoverage(f.session.id), false, "a media report older than the lease window expires");
    } finally { Date.now = realNow; }
    assert.deepEqual(desk.demand(f.session.id).kinds, [], "the laptop publishes over LiveKit; no JPEG previews");
    assert.equal(desk.read(ctx, f.exam.id, lease.id, 0).items[0].phone.state, "disabled", "phone snapshots still served");
    desk.start(ctx, f.exam.id, [f.session.id], "room");
    assert.deepEqual(desk.demand(f.session.id).kinds, ["screen", "camera"], "fallback lease asks for previews again");
    assert.throws(() => desk.start(ctx, f.exam.id, [f.session.id], "room", undefined, "no"), /Select up to/);
  } finally { desk.close(); }
});

test("console CSP lets the live desk reach the configured LiveKit server and nothing else", async () => {
  assert.equal(mediaConnectSources(loadConfig({ NODE_ENV: "test" })), "'self'");
  assert.equal(mediaConnectSources(loadConfig(MEDIA_ENV)), "'self' ws://127.0.0.1:17880 http://127.0.0.1:17880");
  assert.equal(mediaConnectSources({ LIVEKIT_URL: "wss://media.example.edu", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s" }),
    "'self' wss://media.example.edu https://media.example.edu");
  const f = fixture({ camera: true });
  const { base, close } = await serve(f.store);
  try {
    const csp = (await fetch(`${base}/exams`, { headers: f.staffHeaders })).headers.get("content-security-policy")!;
    assert.match(csp, /connect-src 'self' ws:\/\/127\.0\.0\.1:17880 http:\/\/127\.0\.0\.1:17880;/);
    assert.match(csp, /script-src 'self';/, "scripts stay same-origin");
  } finally { await close(); }
});
