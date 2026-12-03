import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { DESKTOP_PROOF_IDLE_MS, readDesktop } from "../src/desktop.js";
import { AttemptLimiter } from "../src/rate-limit.js";
import { ApiError, Store } from "../src/store.js";

const PRODUCTION: NodeJS.ProcessEnv = {
  NODE_ENV: "production", DATABASE_URL: "postgres://example.invalid/exams",
  SESSION_SECRET: "s".repeat(32), TOKEN_PEPPER: "t".repeat(32), DESKTOP_GATEWAY_KEY: "d".repeat(32),
  OIDC_ISSUER: "https://identity.example.edu", OIDC_CLIENT_SECRET: "provider-issued-secret", OIDC_CLIENT_ID: "proctor",
  OIDC_REDIRECT_URL: "https://exam.example.edu/api/v1/auth/callback", OIDC_STEP_UP_ACR: "institution:mfa",
  ORIGIN_ALLOWLIST: "https://exam.example.edu",
};

function fixture() {
  const store = new Store("phase0-pepper");
  const local = store.seedDev();
  const staff = store.createStaffSession(local.orgId, local.userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "P0", "Phase 0", { camera: true, phone_evidence: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "a", display_name: "A" }, { student_external_id: "b", display_name: "B" }]);
  store.openExam(ctx, exam.id);
  const [first, second] = [...store.enrollments.values()];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, first.id).token, "fp");
  const other = store.redeemEnrollment(store.issueToken(ctx, second.id).token, "fp");
  return { store, staff, ctx, exam, laptop, other };
}

async function serve(cfg: AppConfig, store: Store) {
  const server = http.createServer(createApp(cfg, store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

/** Raw request so tests control Host and forwarding headers exactly. */
function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: {
      ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}), ...headers,
    } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => { let json: any = text; try { json = JSON.parse(text); } catch { /* text body */ } resolve({ status: res.statusCode!, json }); });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("config: safe defaults and production refuses dev login, default or short secrets", () => {
  const dev = loadConfig({} as NodeJS.ProcessEnv);
  assert.equal(dev.DEV_LOGIN_ENABLED, "false");
  assert.equal(dev.oidcEnabled, false, "no client secret means institution sign-in is not configured");
  assert.equal(loadConfig({ OIDC_CLIENT_SECRET: "local-dex-secret" } as NodeJS.ProcessEnv).oidcEnabled, true);
  assert.equal(loadConfig(PRODUCTION).production, true);
  assert.throws(() => loadConfig({ ...PRODUCTION, DEV_LOGIN_ENABLED: "true" }), /DEV_LOGIN_ENABLED/);
  assert.throws(() => loadConfig({ ...PRODUCTION, OIDC_CLIENT_SECRET: "dev-secret" }), /OIDC_CLIENT_SECRET uses a known development default/);
  assert.throws(() => loadConfig({ ...PRODUCTION, SESSION_SECRET: "dev-session-secret-change-me" }), /SESSION_SECRET/);
  assert.throws(() => loadConfig({ ...PRODUCTION, TOKEN_PEPPER: "short-pepper" }), /TOKEN_PEPPER must be at least 32/);
  assert.throws(() => loadConfig({ ...PRODUCTION, METRICS_TOKEN: "short" }), /METRICS_TOKEN must be at least 32/);
  assert.throws(() => loadConfig({ ...PRODUCTION, OIDC_CLIENT_SECRET: "too-short" }), /OIDC_CLIENT_SECRET must be at least 16/);
  assert.throws(() => loadConfig({ DEV_LOGIN_SECRET: "short" } as NodeJS.ProcessEnv), /DEV_LOGIN_SECRET/);
});

test("config: non-production listeners must stay on loopback unless explicitly allowed", () => {
  assert.throws(() => loadConfig({ NODE_ENV: "development", API_HOST: "0.0.0.0" } as NodeJS.ProcessEnv), /API_HOST=0\.0\.0\.0 is not a loopback/);
  assert.throws(() => loadConfig({ NODE_ENV: "test", GATEWAY_HOST: "10.0.0.5" } as NodeJS.ProcessEnv), /GATEWAY_HOST/);
  assert.equal(loadConfig({ NODE_ENV: "development", API_HOST: "0.0.0.0", ALLOW_INSECURE_DEV: "1" } as NodeJS.ProcessEnv).API_HOST, "0.0.0.0");
  for (const host of ["127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.2"]) {
    assert.equal(loadConfig({ API_HOST: host } as NodeJS.ProcessEnv).API_HOST, host);
  }
  assert.equal(loadConfig({ ...PRODUCTION, API_HOST: "0.0.0.0" }).API_HOST, "0.0.0.0");
});

test("config: TRUST_PROXY is off by default and never trusts every hop", () => {
  assert.equal(loadConfig({} as NodeJS.ProcessEnv).trustProxy, false);
  assert.equal(loadConfig({ TRUST_PROXY: "loopback" } as NodeJS.ProcessEnv).trustProxy, "loopback");
  assert.equal(loadConfig({ TRUST_PROXY: "1" } as NodeJS.ProcessEnv).trustProxy, 1);
  assert.throws(() => loadConfig({ TRUST_PROXY: "true" } as NodeJS.ProcessEnv), /TRUST_PROXY/);
});

test("dev login needs the shared secret, or a direct unproxied loopback request in development", async () => {
  const secret = "local-dev-login-secret";
  const store = new Store("phase0-pepper");
  const testing = await serve(loadConfig({ NODE_ENV: "test", DEV_LOGIN_ENABLED: "true", DEV_LOGIN_SECRET: secret } as NodeJS.ProcessEnv), store);
  try {
    assert.equal((await call(testing.port, "POST", "/api/v1/auth/dev-login")).status, 401, "loopback alone is not enough outside development");
    assert.equal((await call(testing.port, "POST", "/api/v1/auth/dev-login", { "x-dev-login-secret": "wrong-dev-login-secret" })).status, 401);
    const ok = await call(testing.port, "POST", "/api/v1/auth/dev-login", { "x-dev-login-secret": secret });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.csrf);
    assert.equal((await call(testing.port, "GET", "/api/v1/auth/config")).json.developmentLogin, false);
  } finally { await testing.close(); }

  const development = await serve(loadConfig({ NODE_ENV: "development", DEV_LOGIN_ENABLED: "true" } as NodeJS.ProcessEnv), store);
  try {
    assert.equal((await call(development.port, "POST", "/api/v1/auth/dev-login")).status, 200, "local npm run dev keeps working");
    assert.equal((await call(development.port, "POST", "/api/v1/auth/dev-login", { origin: "http://localhost:5173" })).status, 200);
    const config = await call(development.port, "GET", "/api/v1/auth/config");
    assert.deepEqual(config.json, { developmentLogin: true, oidcEnabled: false });
    // Requests relayed by a reverse proxy are refused even though the socket peer is loopback.
    for (const headers of [{ "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-proto": "https" }, { host: "exam.example.edu" }, { forwarded: "for=203.0.113.9" }, { "x-real-ip": "203.0.113.9" }]) {
      assert.equal((await call(development.port, "POST", "/api/v1/auth/dev-login", headers)).status, 401, JSON.stringify(headers));
    }
    assert.equal((await call(development.port, "GET", "/api/v1/auth/config", { host: "exam.example.edu" })).json.developmentLogin, false);
    assert.equal((await call(development.port, "POST", "/api/v1/auth/dev-login", { "x-dev-login-secret": "anything-at-all-here" })).status, 401, "no secret configured");
  } finally { await development.close(); }

  const disabled = await serve(loadConfig({ NODE_ENV: "development", DEV_LOGIN_SECRET: secret } as NodeJS.ProcessEnv), store);
  try {
    assert.equal((await call(disabled.port, "POST", "/api/v1/auth/dev-login")).status, 401);
    assert.equal((await call(disabled.port, "POST", "/api/v1/auth/dev-login", { "x-dev-login-secret": secret })).status, 401);
    assert.equal((await call(disabled.port, "GET", "/api/v1/auth/login")).status, 503, "OIDC is not configured");
  } finally { await disabled.close(); }
});

test("CSRF tokens are compared in constant time and must match exactly", async () => {
  const f = fixture();
  const running = await serve(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), f.store);
  try {
    const base = { cookie: `pp_session=${f.staff.raw}` };
    const flipped = f.staff.csrf.slice(0, -1) + (f.staff.csrf.endsWith("a") ? "b" : "a");
    for (const csrf of [flipped, f.staff.csrf + "0", ""]) {
      assert.equal((await call(running.port, "POST", "/api/v1/exams", { ...base, "x-csrf-token": csrf }, { code: "X", title: "x" })).status, 403);
    }
    assert.equal((await call(running.port, "POST", "/api/v1/exams", { ...base, "x-csrf-token": f.staff.csrf }, { code: "X", title: "x" })).status, 201);
  } finally { await running.close(); }
});

test("rate limits count failures per client address (behind a trusted proxy) and per target", async () => {
  const f = fixture();
  const proxied = await serve(loadConfig({ NODE_ENV: "test", TRUST_PROXY: "loopback" } as NodeJS.ProcessEnv), f.store);
  try {
    const bad = (sessionId: string, ip: string) => call(proxied.port, "POST", `/api/v1/sessions/${sessionId}/phone-pair`, { "x-forwarded-for": ip }, { token: "not-a-real-pairing-code" });
    // Ten failures from ten different addresses lock only the targeted session.
    for (let i = 0; i < 10; i++) assert.equal((await bad(f.laptop.session_id, `198.51.100.${i}`)).status, 401);
    assert.equal((await bad(f.laptop.session_id, "198.51.100.200")).status, 429);
    assert.equal((await bad(f.other.session_id, "198.51.100.200")).status, 401, "other candidates in the exam are unaffected");
    // A real pairing for a locked session still succeeds once the window passes; here: a fresh session works.
    const pairing = f.store.issuePairingToken(f.ctx, f.other.session_id);
    const paired = await call(proxied.port, "POST", `/api/v1/sessions/${f.other.session_id}/phone-pair`, { "x-forwarded-for": "198.51.100.201" }, { token: pairing.token });
    assert.equal(paired.status, 200);

    // Per-address failures: one client spraying bad enrollment codes is blocked, a neighbour is not.
    const enroll = (ip: string) => call(proxied.port, "POST", "/api/v1/enroll", { "x-forwarded-for": ip }, { token: "f".repeat(48), fingerprint: "fp" });
    for (let i = 0; i < 100; i++) assert.equal((await enroll("203.0.113.7")).status, 401);
    assert.equal((await enroll("203.0.113.7")).status, 429);
    assert.equal((await enroll("203.0.113.8")).status, 401);
  } finally { await proxied.close(); }

  // Without TRUST_PROXY the forwarded address is ignored, so it cannot be used to dodge the limit.
  const direct = await serve(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), f.store);
  try {
    for (let i = 0; i < 100; i++) {
      await call(direct.port, "POST", "/api/v1/enroll", { "x-forwarded-for": `192.0.2.${i}` }, { token: "e".repeat(48), fingerprint: "fp" });
    }
    assert.equal((await call(direct.port, "POST", "/api/v1/enroll", { "x-forwarded-for": "192.0.2.250" }, { token: "e".repeat(48), fingerprint: "fp" })).status, 429);
  } finally { await direct.close(); }
});

test("successful credential requests do not consume the failure budget", async () => {
  const secret = "phase0-dev-login-secret";
  const running = await serve(loadConfig({ NODE_ENV: "test", DEV_LOGIN_ENABLED: "true", DEV_LOGIN_SECRET: secret } as NodeJS.ProcessEnv), new Store("p"));
  try {
    for (let i = 0; i < 130; i++) {
      assert.equal((await call(running.port, "POST", "/api/v1/auth/dev-login", { "x-dev-login-secret": secret })).status, 200, `attempt ${i}`);
    }
  } finally { await running.close(); }
});

test("attempt limiter memory is bounded and evicts the oldest keys instead of locking everyone out", () => {
  const limiter = new AttemptLimiter(60_000, 3);
  for (const key of ["a", "b", "c", "d", "e"]) limiter.hit(key, 1000);
  assert.equal(limiter.size, 3);
  limiter.hit("e", 1000);
  assert.equal(limiter.blocked("e", 2, 1000), true);
  assert.equal(limiter.blocked("a", 1, 1000), false, "evicted");
  assert.equal(limiter.blocked("e", 2, 62_000), false, "window expired");
  limiter.hit("z", 200_000);
  assert.equal(limiter.size, 1, "expired keys are swept");
});

test("metrics require METRICS_TOKEN when configured and are loopback-only in production without one", async () => {
  const store = new Store("p");
  const token = "m".repeat(40);
  const withToken = await serve({ ...loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), production: true, METRICS_TOKEN: token }, store);
  try {
    assert.equal((await call(withToken.port, "GET", "/metrics")).status, 401);
    assert.equal((await call(withToken.port, "GET", "/metrics", { authorization: "Bearer " + "x".repeat(40) })).status, 401);
    const ok = await call(withToken.port, "GET", "/metrics", { authorization: "Bearer " + token });
    assert.equal(ok.status, 200);
    assert.match(String(ok.json), /phoneproctor_events_ingested_total/);
  } finally { await withToken.close(); }
  const noToken = await serve({ ...loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), production: true }, store);
  try {
    assert.equal((await call(noToken.port, "GET", "/metrics")).status, 200, "direct local scraper");
    assert.equal((await call(noToken.port, "GET", "/metrics", { "x-forwarded-for": "203.0.113.1" })).status, 404);
    assert.equal((await call(noToken.port, "GET", "/metrics", { host: "exam.example.edu" })).status, 404);
  } finally { await noToken.close(); }
});

test("re-issuing an enrollment code revokes the earlier one, and redemption needs an OPEN exam", () => {
  const store = new Store("p");
  const local = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(local.orgId, local.userId).raw)!;
  const exam = store.createExam(ctx, "TOK", "Tokens", {});
  store.importRoster(ctx, exam.id, [{ student_external_id: "1", display_name: "One" }]);
  const enrollment = [...store.enrollments.values()][0];
  const draftToken = store.issueToken(ctx, enrollment.id);
  assert.throws(() => store.redeemEnrollment(draftToken.token, "fp"), (e: ApiError) => e.status === 409 && /not open/.test(e.message));
  store.openExam(ctx, exam.id);
  const first = store.issueToken(ctx, enrollment.id);
  const second = store.issueToken(ctx, enrollment.id);
  for (const stale of [draftToken, first]) {
    assert.throws(() => store.redeemEnrollment(stale.token, "fp"), (e: ApiError) => e.status === 401 && e.code === "AUTH_DENIED");
  }
  const laptop = store.redeemEnrollment(second.token, "fp");
  assert.equal(store.devices.get(laptop.device_credential_id)?.revoked, undefined);
  // A leaked earlier code can no longer revoke the real laptop.
  assert.throws(() => store.redeemEnrollment(first.token, "attacker"));
  assert.equal(store.devices.get(laptop.device_credential_id)?.revoked, undefined);
});

test("one active phone per session: a new pairing revokes the previous phone and older codes", () => {
  const f = fixture();
  const firstCode = f.store.issuePairingToken(f.ctx, f.laptop.session_id);
  const phoneA = f.store.redeemPhonePairing(f.laptop.session_id, firstCode.token);
  const unusedCode = f.store.issuePairingToken(f.ctx, f.laptop.session_id);
  const latestCode = f.store.issuePairingToken(f.ctx, f.laptop.session_id);
  assert.throws(() => f.store.redeemPhonePairing(f.laptop.session_id, unusedCode.token), "superseded code");
  const phoneB = f.store.redeemPhonePairing(f.laptop.session_id, latestCode.token);
  assert.equal(f.store.devices.get(phoneA.device_credential_id)?.revoked, true);
  assert.equal(f.store.authenticateDevice(f.laptop.session_id, phoneA.device_credential_id, phoneA.refresh_token, "phone"), false);
  assert.equal(f.store.authenticateDevice(f.laptop.session_id, phoneB.device_credential_id, phoneB.refresh_token, "phone"), true);
  assert.equal(f.store.authenticateDevice(f.laptop.session_id, f.laptop.device_credential_id, f.laptop.refresh_token, "laptop"), true, "laptop untouched");
  // Pairing codes for a different session are rejected with the same generic error as unknown codes.
  const otherCode = f.store.issuePairingToken(f.ctx, f.other.session_id);
  const messages = [otherCode.token, "0".repeat(32)].map((token) => {
    try { f.store.redeemPhonePairing(f.laptop.session_id, token); return ""; } catch (e) { return (e as ApiError).message; }
  });
  assert.equal(messages[0], messages[1]);
});

test("desktop proofs expire when idle and stop working once the session is ended or blocked", async () => {
  const f = fixture();
  const running = await serve(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), f.store);
  const open = async (credential = f.laptop) => call(running.port, "POST", `/api/v1/desktop/${credential.session_id}/open`, {
    authorization: `Bearer ${credential.refresh_token}`, "x-device-credential-id": credential.device_credential_id,
  });
  try {
    const issued = await open();
    assert.equal(issued.status, 200);
    const proof = issued.json.desktop_proof as string;
    const now = Date.now();
    assert.ok(readDesktop(f.store, proof, now + DESKTOP_PROOF_IDLE_MS - 1000), "used within the idle window");
    assert.ok(readDesktop(f.store, proof, now + 2 * DESKTOP_PROOF_IDLE_MS - 2000), "each use slides the window");
    assert.equal(readDesktop(f.store, proof, now + 4 * DESKTOP_PROOF_IDLE_MS), undefined, "idle proof is dead");

    const fresh = (await open()).json.desktop_proof as string;
    assert.ok(readDesktop(f.store, fresh));
    const session = f.store.sessions.get(f.laptop.session_id)!;
    session.desired = "BLOCKED";
    assert.equal(readDesktop(f.store, fresh), undefined);
    assert.equal((await open()).status, 403, "no new proof for a blocked session");
    session.desired = "READY";
    assert.ok(readDesktop(f.store, fresh), "a resumed session is accepted again");
    session.observed = "ENDED";
    assert.equal(readDesktop(f.store, fresh), undefined);
    assert.equal((await call(running.port, "GET", "/candidate", { "x-exam-desktop": fresh })).status, 403);
  } finally { await running.close(); }
});

test("/candidate in a browser explains how to open the installed app instead of a bare 403", async () => {
  const f = fixture();
  const running = await serve(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), f.store);
  try {
    const browser = await call(running.port, "GET", "/candidate", { accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
    assert.equal(browser.status, 403);
    assert.match(browser.json, /<title>Open the Phone-Proctor app<\/title>/);
    assert.match(browser.json, /User ID and password/);
    assert.doesNotMatch(browser.json, /candidate code/, "a signed-in candidate is never asked for a code");
    assert.doesNotMatch(browser.json, /<script/i, "the page runs no script");
    const client = await call(running.port, "GET", "/candidate");
    assert.equal(client.status, 403);
    assert.match(client.json, /^Open your exam in the installed Phone-Proctor app/);
  } finally { await running.close(); }
});

test("exam detail says whether a question paper exists, without any paper content", async () => {
  const f = fixture();
  const running = await serve(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), f.store);
  const detail = () => call(running.port, "GET", `/api/v1/exams/${f.exam.id}`, { cookie: `pp_session=${f.staff.raw}` });
  try {
    assert.equal((await detail()).json.has_question_paper, false);
    f.store.assessments.set(f.exam.id, { durationMinutes: 5, instructions: "", restrictClipboard: false, version: 1, questions: [{ type: "written", prompt: "Secret prompt" }] });
    const body = await detail();
    assert.equal(body.json.has_question_paper, true);
    assert.doesNotMatch(JSON.stringify(body.json), /Secret prompt/);
  } finally { await running.close(); }
});

test("errors do not reveal permission names or other organizations' resources", async () => {
  const f = fixture();
  const org = f.store.createOrg("Other", "other");
  const user = f.store.upsertUser("other@example.com", "iss", "other", "Other");
  f.store.memberships.set(`${org.id}:${user.id}`, { orgId: org.id, userId: user.id });
  f.store.roles.push({ orgId: org.id, userId: user.id, role: "exam_admin" });
  const outsider = f.store.createStaffSession(org.id, user.id);
  const running = await serve(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), f.store);
  try {
    const headers = { cookie: `pp_session=${outsider.raw}` };
    const foreign = await call(running.port, "GET", `/api/v1/sessions/${f.laptop.session_id}`, headers);
    const missing = await call(running.port, "GET", "/api/v1/sessions/00000000-0000-4000-8000-000000000000", headers);
    assert.equal(foreign.status, 404);
    assert.deepEqual(foreign.json, missing.json);
    assert.equal((await call(running.port, "GET", `/api/v1/exams/${f.exam.id}`, headers)).status, 404);
    const denied = await call(running.port, "GET", "/api/v1/media/inventory", headers);
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, "TENANT_DENIED");
    assert.doesNotMatch(denied.json.error, /platform\.ops|permission/);
    const unauthenticated = await call(running.port, "GET", "/api/v1/me", { cookie: "pp_session=forged" });
    assert.deepEqual(unauthenticated.json, (await call(running.port, "GET", "/api/v1/me")).json);
  } finally { await running.close(); }
});
