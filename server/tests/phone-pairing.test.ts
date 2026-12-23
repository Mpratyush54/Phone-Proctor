import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { Request } from "express";
import { createApp } from "../src/app.js";
import { admitMutation } from "../src/admission.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { PAIRING_CODES_PER_WINDOW, phoneReadiness } from "../src/phone-pairing.js";
import { PHONE_LOST_AFTER_MS, Store } from "../src/store.js";

/** The phone app's own parser (exam-protector-mobile src/services/pairingUri.js), reduced to the contract. */
function parsePairingUri(text: string) {
  const match = /^phoneproctor:\/\/pair\?(.*)$/.exec(text);
  assert.ok(match, text);
  const params = Object.fromEntries(match[1].split("&").map((part) => part.split("=").map(decodeURIComponent)));
  return params as { v: string; o: string; s: string; c: string };
}

type Policy = Record<string, unknown>;

/** An open exam with two candidates whose laptops are enrolled and online, served on a random port. */
async function fixture(policy: Policy = { camera: true, phone_evidence: true, prechecks: false }, env: Record<string, string> = {}) {
  const store = new Store("phone-pairing-test");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "PAIR" + store.exams.size, "Pairing exam", policy);
  store.importRoster(ctx, exam.id, [{ student_external_id: "A1", display_name: "Ada" }, { student_external_id: "B2", display_name: "Ben" }]);
  store.openExam(ctx, exam.id);
  const laptops = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((e) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, e.id).token, "test-laptop");
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    session.observed = "READY";
    store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
    return { ...laptop, session };
  });
  const live = new LiveDesk(store);
  const server = createApp(loadConfig({ NODE_ENV: "test", ...env } as NodeJS.ProcessEnv), store, live).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const device = (c: { device_credential_id: string; refresh_token: string }) => ({
    authorization: `Bearer ${c.refresh_token}`, "x-device-credential-id": c.device_credential_id, "content-type": "application/json" });
  const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + path, { method, headers, body: body === undefined ? (method === "GET" ? undefined : "{}") : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const pairing = (sessionId: string, c: { device_credential_id: string; refresh_token: string }, headers: Record<string, string> = {}) =>
    call("POST", `/desktop/${sessionId}/phone-pairing`, { ...device(c), ...headers });
  const phone = (sessionId: string, c: { device_credential_id: string; refresh_token: string }) => call("GET", `/desktop/${sessionId}/phone`, device(c));
  let key = 0;
  const start = (sessionId: string) => call("POST", `/sessions/${sessionId}/commands`, staffHeaders, { type: "EXAM_START", idempotency_key: `start-${key++}` });
  const close = async () => {
    live.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { store, ctx, exam, laptops, base, staffHeaders, device, call, pairing, phone, start, close };
}

test("the signed-in laptop gets a pairing code for its own session; the phone redeems it from the QR deep link", async () => {
  const f = await fixture();
  try {
    const [a] = f.laptops;
    const issued = await f.pairing(a.session_id, a);
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    assert.equal(issued.body.session_id, a.session_id);
    assert.equal(issued.body.expires_s, 300);
    assert.ok(Date.parse(issued.body.expires_at) > Date.now());
    // Same format as the console's QR code (admin/src/pairing.ts) and the phone's parser.
    const uri = parsePairingUri(issued.body.pairing_uri);
    assert.deepEqual(uri, { v: "1", o: issued.body.origin, s: a.session_id, c: issued.body.code });
    // No PUBLIC_API_ORIGIN: the address the laptop used, which a phone cannot reach when it is loopback.
    assert.equal(issued.body.origin, new URL(f.base).origin);
    assert.equal(issued.body.origin_reachable, false);

    const redeemed = await f.call("POST", `/sessions/${uri.s}/phone-pair`, { "content-type": "application/json" }, { token: uri.c });
    assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
    assert.equal(redeemed.body.kind, "phone");
    // A newer code replaces an unused older one (single use, like the staff code).
    const first = await f.pairing(a.session_id, a);
    const second = await f.pairing(a.session_id, a);
    assert.equal((await f.call("POST", `/sessions/${a.session_id}/phone-pair`, { "content-type": "application/json" }, { token: first.body.code })).status, 409);
    assert.equal((await f.call("POST", `/sessions/${a.session_id}/phone-pair`, { "content-type": "application/json" }, { token: second.body.code })).status, 200);
  } finally { await f.close(); }
});

test("the pairing origin is PUBLIC_API_ORIGIN when configured", async () => {
  const f = await fixture(undefined, { PUBLIC_API_ORIGIN: "https://exams.example.edu/" });
  try {
    const [a] = f.laptops;
    const issued = await f.pairing(a.session_id, a);
    assert.equal(issued.status, 201);
    assert.equal(issued.body.origin, "https://exams.example.edu");
    assert.equal(issued.body.origin_reachable, true);
    assert.match(issued.body.pairing_uri, /^phoneproctor:\/\/pair\?v=1&o=https%3A%2F%2Fexams\.example\.edu&s=/);
  } finally { await f.close(); }
  const prod = { NODE_ENV: "production", DATABASE_URL: "postgres://x", SESSION_SECRET: "s".repeat(40), TOKEN_PEPPER: "p".repeat(40),
    DESKTOP_GATEWAY_KEY: "d".repeat(40), OIDC_ISSUER: "https://idp.example.edu", OIDC_CLIENT_SECRET: "c".repeat(20), OIDC_CLIENT_ID: "pp",
    OIDC_REDIRECT_URL: "https://exam.example.edu/api/v1/auth/callback", OIDC_STEP_UP_ACR: "mfa", ORIGIN_ALLOWLIST: "https://exam.example.edu" };
  assert.doesNotThrow(() => loadConfig({ ...prod, PUBLIC_API_ORIGIN: "https://exams.example.edu" } as NodeJS.ProcessEnv));
  assert.throws(() => loadConfig({ ...prod, PUBLIC_API_ORIGIN: "http://exams.example.edu" } as NodeJS.ProcessEnv), /PUBLIC_API_ORIGIN must be an https/);
});

test("only this session's own, current laptop credential gets a code or reads the phone", async () => {
  const f = await fixture();
  try {
    const [a, b] = f.laptops;
    // Another session's laptop (valid for its own session) cannot get a code for this one.
    assert.equal((await f.pairing(a.session_id, b)).status, 401);
    assert.equal((await f.phone(a.session_id, b)).status, 401);
    // No credential, a wrong secret, a phone credential.
    assert.equal((await f.call("POST", `/desktop/${a.session_id}/phone-pairing`, { "content-type": "application/json" })).status, 401);
    assert.equal((await f.pairing(a.session_id, { ...a, refresh_token: "0".repeat(48) })).status, 401);
    const code = (await f.pairing(a.session_id, a)).body.code;
    const phone = (await f.call("POST", `/sessions/${a.session_id}/phone-pair`, { "content-type": "application/json" }, { token: code })).body;
    assert.equal((await f.pairing(a.session_id, phone)).status, 401, "a phone credential is not a laptop");
    // An expired (rotated) refresh token and a revoked laptop are refused.
    f.store.rotateRefresh(a.family_id, a.refresh_token);
    assert.equal((await f.pairing(a.session_id, a)).status, 401);
    assert.equal((await f.phone(a.session_id, a)).status, 401);
    f.store.devices.get(b.device_credential_id)!.revoked = true;
    assert.equal((await f.pairing(b.session_id, b)).status, 401);
    assert.equal((await f.phone(b.session_id, b)).status, 401);
  } finally { await f.close(); }
});

test("no code when the policy uses no phone, or the session or exam is closed", async () => {
  const f = await fixture({ camera: true, phone_evidence: false, prechecks: false });
  try {
    const [a] = f.laptops;
    const refused = await f.pairing(a.session_id, a);
    assert.equal(refused.status, 409);
    const state = await f.phone(a.session_id, a);
    assert.equal(state.status, 200);
    assert.equal(state.body.required, false);
    assert.equal(state.body.state, "not_required");
    assert.equal(state.body.ready, true);
  } finally { await f.close(); }
  const g = await fixture();
  try {
    const [a] = g.laptops;
    a.session.desired = "ENDED";
    assert.equal((await g.pairing(a.session_id, a)).status, 409);
  } finally { await g.close(); }
});

test("pairing codes are limited per session, not per address", async () => {
  const f = await fixture();
  try {
    const [a, b] = f.laptops;
    // Refused requests for this session (another laptop's credential) do not use its allowance.
    for (let i = 0; i < 20; i += 1) assert.equal((await f.pairing(a.session_id, b)).status, 401);
    for (let i = 0; i < PAIRING_CODES_PER_WINDOW; i += 1) {
      // Each from a different address: the allowance belongs to the session.
      assert.equal((await f.pairing(a.session_id, a, { "x-forwarded-for": `10.0.0.${i}` })).status, 201, `code ${i + 1}`);
    }
    const limited = await f.pairing(a.session_id, a, { "x-forwarded-for": "10.9.9.9" });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "QUOTA");
    // The rest of the room, behind the same address, is unaffected.
    assert.equal((await f.pairing(b.session_id, b)).status, 201);
  } finally { await f.close(); }
});

test("the laptop sees its phone: not paired, paired, connected, lost; the start waits for a connected phone", async () => {
  const f = await fixture();
  try {
    const [a] = f.laptops;
    const state = async () => (await f.phone(a.session_id, a)).body;
    let now = await state();
    assert.equal(now.required, true);
    assert.equal(now.state, "not_paired");
    assert.equal(now.ready, false);
    assert.equal(now.phase, "before_exam");
    const snapshot = () => f.store.snapshot(f.exam.id).sessions.find((s) => s.session_id === a.session_id)!;
    assert.equal(snapshot().phone_ready, false);

    const refused = await f.start(a.session_id);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "PHONE_NOT_PAIRED");
    assert.match(refused.body.error, /^Phone not paired/);
    // The bulk start names the reason per candidate.
    const bulk = await f.call("POST", `/exams/${f.exam.id}/commands/bulk`, f.staffHeaders, { type: "EXAM_START", session_ids: [a.session_id] });
    assert.equal(bulk.body.results[0].error, "PHONE_NOT_PAIRED");

    const code = (await f.pairing(a.session_id, a)).body.code;
    const phone = (await f.call("POST", `/sessions/${a.session_id}/phone-pair`, { "content-type": "application/json" }, { token: code })).body;
    now = await state();
    assert.equal(now.state, "paired", "paired, but the phone has not talked to the server yet");
    assert.equal(now.ready, false);
    assert.equal((await f.start(a.session_id)).body.code, "PHONE_NOT_PAIRED");

    assert.equal((await f.call("GET", `/sessions/${a.session_id}/phone-status`, f.device(phone))).status, 200);
    now = await state();
    assert.equal(now.state, "connected");
    assert.equal(now.ready, true);
    assert.equal(now.last_seen_s, 0);
    assert.equal(snapshot().phone_ready, true);

    // The live desk is told as it changes (no reload needed to see the candidate become startable).
    const stream = () => (f.store as unknown as { streamIndex(): { byExam: Map<string, { payload: unknown }[]> } }).streamIndex();
    const pushed = () => (stream().byExam.get(f.exam.id) ?? []).map((row) => row.payload as { session_id?: string; patch?: { phone_ready?: boolean } })
      .filter((p) => p.session_id === a.session_id && p.patch && "phone_ready" in p.patch).map((p) => p.patch!.phone_ready);
    // phone-status is a read: the next worker tick (a durable write) publishes it, never the read itself.
    assert.notEqual(pushed().at(-1), true);
    f.store.sweepPhones();
    assert.equal(pushed().at(-1), true);

    // Silent past the phone-lost window: lost, and the start is refused again.
    a.session.phoneSeenAt = Date.now() - PHONE_LOST_AFTER_MS - 1;
    f.store.sweepPhones();
    assert.equal(pushed().at(-1), false, "the worker tick pushes the quiet phone");
    now = await state();
    assert.equal(now.state, "lost");
    assert.equal(now.ready, false);
    assert.equal((await f.start(a.session_id)).body.code, "PHONE_NOT_PAIRED");

    assert.equal((await f.call("GET", `/sessions/${a.session_id}/phone-status`, f.device(phone))).status, 200);
    const started = await f.start(a.session_id);
    assert.equal(started.status, 200, JSON.stringify(started.body));
  } finally { await f.close(); }
});

test("on LiveKit the phone is connected only once its camera is live", () => {
  const store = new Store("phone-pairing-livekit");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "LK", "LiveKit exam", { camera: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "A1", display_name: "Ada" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "test");
  const session = store.sessions.get(laptop.session_id)!;
  store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
  session.phoneSeenAt = Date.now();
  assert.equal(phoneReadiness(store, session).state, "paired");
  session.media = { streams: { "phone:camera": { live: true, at: Date.now() } } } as typeof session.media;
  assert.deepEqual({ ...phoneReadiness(store, session), last_seen_s: 0 }, { required: true, state: "connected", ready: true, streaming: true, last_seen_s: 0 });
});

test("a policy without the phone starts without one; in the exam a lost phone is shown, the existing gate decides", async () => {
  const f = await fixture({ camera: true, phone_evidence: false, prechecks: false });
  try {
    const [a] = f.laptops;
    assert.equal((await f.start(a.session_id)).status, 200);
  } finally { await f.close(); }

  const g = await fixture();
  try {
    const [a] = g.laptops;
    const code = (await g.pairing(a.session_id, a)).body.code;
    const phone = (await g.call("POST", `/sessions/${a.session_id}/phone-pair`, { "content-type": "application/json" }, { token: code })).body;
    await g.call("GET", `/sessions/${a.session_id}/phone-status`, g.device(phone));
    assert.equal((await g.start(a.session_id)).status, 200);
    a.session.desired = a.session.observed = "IN_EXAM";
    // The phone goes quiet in the exam: the sweep flags it (existing rule) and the laptop sees it.
    g.store.sweepPhones(Date.now() + PHONE_LOST_AFTER_MS + 1);
    assert.equal(a.session.phoneLost, true);
    const state = (await g.phone(a.session_id, a)).body;
    assert.equal(state.phase, "in_exam");
    assert.equal(state.state, "lost");
    assert.equal(state.exam_paused_for_phone, false, "no attempt holds the paper in this exam");
    // The laptop may get a new code to pair again mid-exam.
    assert.equal((await g.pairing(a.session_id, a)).status, 201);
    // A resume is not a start: it keeps the existing rules (no phone start gate).
    a.session.desired = a.session.observed = "PAUSED";
    const resumed = await g.call("POST", `/sessions/${a.session_id}/commands`, g.staffHeaders, { type: "EXAM_RESUME", idempotency_key: "resume-1" });
    assert.notEqual(resumed.body?.code, "PHONE_NOT_PAIRED");
    // When the exam's phone gate holds the paper, the laptop is told.
    g.store.examAttempts.set(a.session.enrollmentId, { sessionId: a.session.id, gates: { phone_lost: Date.now() } } as never);
    assert.equal((await g.phone(a.session_id, a)).body.exam_paused_for_phone, true);
  } finally { await g.close(); }
});

test("the write queue admits a pairing-code request only with a valid device credential", () => {
  const store = new Store("phone-pairing-admission");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "ADM", "Admission exam", { camera: true, phone_evidence: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "A1", display_name: "Ada" }, { student_external_id: "B2", display_name: "Ben" }]);
  store.openExam(ctx, exam.id);
  const [a, b] = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((e) => store.redeemEnrollment(store.issueToken(ctx, e.id).token, "t"));
  const admit = admitMutation(store);
  const request = (sessionId: string, headers: Record<string, string>) => ({ path: `/api/v1/desktop/${sessionId}/phone-pairing`, method: "POST",
    headers, body: {}, socket: {}, get: () => undefined }) as unknown as Request;
  const bearer = (c: typeof a) => ({ authorization: `Bearer ${c.refresh_token}`, "x-device-credential-id": c.device_credential_id });
  assert.deepEqual(admit(request(a.session_id, bearer(a))), { lane: "normal" });
  assert.equal((admit(request(a.session_id, bearer(b))) as { status?: number }).status, 401, "another session's laptop");
  assert.equal((admit(request(a.session_id, { authorization: "Bearer x", "x-device-credential-id": "nope" })) as { status?: number }).status, 401);
  assert.equal((admit(request(a.session_id, {})) as { status?: number }).status, 401);
});
