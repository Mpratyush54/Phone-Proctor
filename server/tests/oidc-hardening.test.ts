import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { exportJWK, exportSPKI, generateKeyPair, SignJWT, type CryptoKey, type JWTPayload } from "jose";
import { OidcLogin, type OidcOptions } from "../src/oidc.js";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/app.js";
import { Store } from "../src/store.js";

const CLIENT = "phone-proctor";
const SECRET = "provider-test-secret";

type Key = { kid: string; alg: string; privateKey: CryptoKey; publicKey: CryptoKey; jwk: Record<string, unknown> };

async function makeKey(kid: string, alg = "RS256"): Promise<Key> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  return { kid, alg, privateKey, publicKey, jwk: { ...(await exportJWK(publicKey)), kid, alg, use: "sig" } };
}

/** In-process identity provider: discovery, JWKS and a token endpoint that mints configurable ID tokens. */
class FakeIdp {
  server = http.createServer((req, res) => void this.handle(req, res));
  issuer = "";
  /** Issuer published in discovery (defaults to `issuer`). */
  discoveryIssuer?: string;
  discoveryExtra: Record<string, unknown> = {};
  keys: Key[] = [];
  published: Key[] = [];
  signer!: Key;
  nonce = "";
  challenge = "";
  accessToken: string | undefined = "access-token-value";
  claims: (base: JWTPayload) => JWTPayload = (base) => base;
  token: ((claims: JWTPayload) => Promise<string>) | undefined;
  counts = { discovery: 0, jwks: 0, token: 0 };
  now: () => number = Date.now;

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.issuer = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    this.signer = await makeKey("key-a");
    this.keys = [this.signer];
    this.published = [this.signer];
    return this;
  }
  close() { return new Promise<void>((resolve) => this.server.close(() => resolve())); }

  baseClaims(): JWTPayload {
    const now = Math.floor(this.now() / 1000);
    return { iss: this.issuer, sub: "staff-subject", aud: CLIENT, exp: now + 300, iat: now, auth_time: now, nonce: this.nonce, acr: "mfa" };
  }

  async sign(claims: JWTPayload, key = this.signer) {
    return new SignJWT(claims).setProtectedHeader({ alg: key.alg, kid: key.kid, typ: "JWT" }).sign(key.privateKey);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader("content-type", "application/json");
    const url = new URL(req.url || "/", this.issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      this.counts.discovery += 1;
      res.end(JSON.stringify({ issuer: this.discoveryIssuer ?? this.issuer, authorization_endpoint: this.issuer + "/authorize",
        token_endpoint: this.issuer + "/token", jwks_uri: this.issuer + "/jwks", end_session_endpoint: this.issuer + "/logout",
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256", "ES256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"], code_challenge_methods_supported: ["S256"], ...this.discoveryExtra }));
    } else if (url.pathname === "/jwks") {
      this.counts.jwks += 1;
      res.end(JSON.stringify({ keys: this.published.map((key) => key.jwk) }));
    } else if (url.pathname === "/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parameters = new URLSearchParams(body);
      const basic = Buffer.from(String(req.headers.authorization || "").replace(/^Basic /, ""), "base64").toString();
      if (basic !== `${CLIENT}:${SECRET}` || parameters.get("grant_type") !== "authorization_code" ||
        createHash("sha256").update(parameters.get("code_verifier") || "").digest("base64url") !== this.challenge) {
        res.statusCode = 400; res.end(JSON.stringify({ error: "invalid_grant" })); return;
      }
      this.counts.token += 1;
      const claims = this.claims(this.baseClaims());
      const idToken = this.token ? await this.token(claims) : await this.sign(claims);
      res.end(JSON.stringify({ token_type: "Bearer", id_token: idToken, expires_in: 60,
        ...(this.accessToken !== undefined ? { access_token: this.accessToken } : {}) }));
    } else { res.statusCode = 404; res.end("{}"); }
  }
}

function atHash(accessToken: string) {
  return createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url");
}

async function setup(options: OidcOptions & { configuredIssuer?: (issuer: string) => string; acr?: string } = {}) {
  const idp = await new FakeIdp().start();
  const store = new Store("test-pepper");
  const org = store.createOrg("Institution", "institution");
  const user = store.upsertUser("staff@example.com", idp.issuer, "staff-subject", "Staff");
  store.memberships.set(`${org.id}:${user.id}`, { orgId: org.id, userId: user.id });
  store.roles.push({ orgId: org.id, userId: user.id, role: "exam_admin" });
  const cfg = loadConfig({ NODE_ENV: "test", OIDC_ISSUER: options.configuredIssuer ? options.configuredIssuer(idp.issuer) : idp.issuer,
    OIDC_CLIENT_ID: CLIENT, OIDC_CLIENT_SECRET: SECRET, OIDC_STEP_UP_ACR: options.acr ?? "mfa phr" });
  const login = new OidcLogin(cfg, store, options);
  if (options.now) idp.now = options.now;
  async function attempt(session?: string) {
    const tx = await login.begin(session);
    const authorize = new URL(tx.url);
    idp.nonce = authorize.searchParams.get("nonce")!;
    idp.challenge = authorize.searchParams.get("code_challenge")!;
    const callback = new URL(`http://127.0.0.1:8080/api/v1/auth/callback?state=${tx.state}&code=code-${tx.state.slice(0, 8)}`);
    return { tx, authorize, callback, complete: () => login.complete(callback, tx.binding, session) };
  }
  return { idp, store, org, user, cfg, login, attempt, close: () => idp.close() };
}

test("valid sign-in: PKCE S256, client authentication, session bound to issuer and subject", async () => {
  const t = await setup();
  try {
    const a = await t.attempt();
    assert.equal(a.authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(a.authorize.searchParams.get("client_id"), CLIENT);
    const result = await a.complete();
    assert.equal(result.stepUp, false);
    if (result.stepUp) return;
    const row = t.store.staffSessions.get(result.session.id)!;
    assert.equal(row.issuer, t.idp.issuer);
    assert.equal(row.subject, "staff-subject");
    assert.equal(t.store.lookupStaff(result.session.raw)?.userId, t.user.id);
    // Rebinding the account to another identity invalidates sessions created by the old one.
    t.user.subject = "someone-else";
    assert.equal(t.store.lookupStaff(result.session.raw), null);
  } finally { await t.close(); }
});

test("discovery issuer equality tolerates exactly one trailing slash", async () => {
  for (const variant of [
    { configured: (i: string) => i + "/", published: (i: string) => i, ok: true },
    { configured: (i: string) => i, published: (i: string) => i + "/", ok: true },
    { configured: (i: string) => i, published: (i: string) => i + "//", ok: false },
    { configured: (i: string) => i, published: () => "https://attacker.example", ok: false },
  ]) {
    const t = await setup({ configuredIssuer: variant.configured });
    try {
      t.idp.discoveryIssuer = variant.published(t.idp.issuer);
      if (variant.ok) {
        t.idp.claims = (c) => ({ ...c, iss: t.idp.discoveryIssuer });
        const a = await t.attempt();
        assert.equal((await a.complete()).stepUp, false);
      } else {
        await assert.rejects(t.login.begin(), /discovery issuer/);
      }
    } finally { await t.close(); }
  }
});

test("discovery refuses providers without PKCE S256", async () => {
  const t = await setup();
  try {
    t.idp.discoveryExtra = { code_challenge_methods_supported: ["plain"] };
    await assert.rejects(t.login.begin(), /S256/);
  } finally { await t.close(); }
});

test("discovery and JWKS are cached with a TTL", async () => {
  let clock = Date.now();
  const t = await setup({ now: () => clock, discoveryTtlMs: 60_000, jwksTtlMs: 60_000 });
  try {
    await (await t.attempt()).complete();
    await (await t.attempt()).complete();
    assert.deepEqual([t.idp.counts.discovery, t.idp.counts.jwks], [1, 1]);
    clock += 61_000;
    await (await t.attempt()).complete();
    assert.deepEqual([t.idp.counts.discovery, t.idp.counts.jwks], [2, 2]);
  } finally { await t.close(); }
});

test("ID token claim checks reject each invalid token", async () => {
  const t = await setup();
  try {
    const now = () => Math.floor(Date.now() / 1000);
    const cases: [string, (c: JWTPayload) => JWTPayload, RegExp][] = [
      ["wrong iss", (c) => ({ ...c, iss: "https://evil.example" }), /issuer mismatch/],
      ["wrong aud", (c) => ({ ...c, aud: "another-client" }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
      ["multi aud without azp", (c) => ({ ...c, aud: [CLIENT, "other"] }), /authorized party/],
      ["azp mismatch", (c) => ({ ...c, aud: [CLIENT, "other"], azp: "other" }), /authorized party/],
      ["single aud with foreign azp", (c) => ({ ...c, azp: "other" }), /authorized party/],
      ["expired", (c) => ({ ...c, exp: now() - 120 }), /ERR_JWT_EXPIRED/],
      ["future iat", (c) => ({ ...c, iat: now() + 600 }), /issued in the future/],
      ["future nbf", (c) => ({ ...c, nbf: now() + 600 }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
      ["bad nonce", (c) => ({ ...c, nonce: "forged" }), /nonce mismatch/],
      ["missing nonce", (c) => ({ ...c, nonce: undefined }), /nonce mismatch/],
      ["missing sub", (c) => ({ ...c, sub: undefined }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
      ["missing iat", (c) => ({ ...c, iat: undefined }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
      ["bad at_hash", (c) => ({ ...c, at_hash: atHash("another-access-token") }), /access token hash/],
    ];
    for (const [name, claims, reason] of cases) {
      t.idp.claims = claims;
      const before = t.store.staffSessions.size;
      await assert.rejects((await t.attempt()).complete(), reason, name);
      assert.equal(t.store.staffSessions.size, before, name);
    }
    // Accepted edges: skew within 60 s, multiple audiences with our azp, correct at_hash.
    for (const claims of [
      (c: JWTPayload) => ({ ...c, exp: now() - 30, iat: now() - 60, nbf: now() + 30 }),
      (c: JWTPayload) => ({ ...c, aud: [CLIENT, "other"], azp: CLIENT }),
      (c: JWTPayload) => ({ ...c, at_hash: atHash("access-token-value") }),
    ]) {
      t.idp.claims = claims;
      assert.equal((await (await t.attempt()).complete()).stepUp, false);
    }
  } finally { await t.close(); }
});

test("algorithm allowlist rejects alg none and HS256 signed with the public key", async () => {
  const t = await setup();
  const ec = await makeKey("ec-key", "ES256");
  t.idp.published = [t.idp.signer, ec];
  try {
    t.idp.token = async (claims) => {
      const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      return `${header}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;
    };
    await assert.rejects((await t.attempt()).complete(), /ERR_JOSE_ALG_NOT_ALLOWED/);
    const pem = await exportSPKI(t.idp.signer.publicKey);
    t.idp.token = async (claims) => {
      const input = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT", kid: t.idp.signer.kid })).toString("base64url") + "." +
        Buffer.from(JSON.stringify(claims)).toString("base64url");
      return input + "." + createHmac("sha256", pem).update(input).digest("base64url");
    };
    await assert.rejects((await t.attempt()).complete(), /ERR_JOSE_ALG_NOT_ALLOWED/);
    // Tampered RS256 signature.
    t.idp.token = async (claims) => { const jwt = await t.idp.sign(claims); return jwt.slice(0, -4) + (jwt.endsWith("AAAA") ? "BBBB" : "AAAA"); };
    await assert.rejects((await t.attempt()).complete(), /ERR_JWS_SIGNATURE_VERIFICATION_FAILED/);
    // ES256 from the published key set is accepted.
    t.idp.token = undefined;
    t.idp.signer = ec;
    assert.equal((await (await t.attempt()).complete()).stepUp, false);
  } finally { await t.close(); }
});

test("unknown kid refetches the JWKS once per cooldown, then accepts the rotated key", async () => {
  let clock = Date.now();
  const t = await setup({ now: () => clock, jwksCooldownMs: 30_000 });
  try {
    await (await t.attempt()).complete();
    assert.equal(t.idp.counts.jwks, 1);
    const rotated = await makeKey("key-b", "ES256");
    t.idp.published = [rotated];
    t.idp.signer = rotated;
    // Within the cooldown an unknown kid is rejected without hammering the provider.
    await assert.rejects((await t.attempt()).complete(), /ERR_JWKS_NO_MATCHING_KEY/);
    await assert.rejects((await t.attempt()).complete(), /ERR_JWKS_NO_MATCHING_KEY/);
    assert.equal(t.idp.counts.jwks, 1);
    clock += 31_000;
    assert.equal((await (await t.attempt()).complete()).stepUp, false);
    assert.equal(t.idp.counts.jwks, 2);
    // A forged kid triggers at most one refetch per cooldown window.
    const stranger = await makeKey("stranger");
    t.idp.signer = stranger;
    clock += 31_000;
    for (let i = 0; i < 3; i += 1) await assert.rejects((await t.attempt()).complete(), /ERR_JWKS_NO_MATCHING_KEY/);
    assert.equal(t.idp.counts.jwks, 3);
  } finally { await t.close(); }
});

test("state is single-use, binding-checked, expires, and the pending table is bounded", async () => {
  let clock = Date.now();
  const t = await setup({ now: () => clock });
  try {
    const a = await t.attempt();
    await assert.rejects(t.login.complete(a.callback, "wrong-binding"), /invalid or expired/);
    // A wrong binding does not consume the transaction for the real browser.
    assert.equal((await a.complete()).stepUp, false);
    await assert.rejects(a.complete(), /invalid or expired/);
    assert.equal(t.idp.counts.token, 1, "the authorization code is exchanged once");
    const expired = await t.attempt();
    clock += 5 * 60_000 + 1;
    await assert.rejects(expired.complete(), /invalid or expired/);
    assert.equal(t.idp.counts.token, 1);
    // Provider errors and response issuer mismatch (RFC 9207) are rejected and consume the state.
    const errored = await t.attempt();
    errored.callback.searchParams.set("error", "access_denied");
    await assert.rejects(errored.complete(), /provider returned an error/);
    const mixup = await t.attempt();
    mixup.callback.searchParams.set("iss", "https://other-idp.example");
    await assert.rejects(mixup.complete(), /response issuer mismatch/);
    for (let i = 0; i < 1000; i += 1) await t.login.begin();
    await assert.rejects(t.login.begin(), /too many pending/);
    clock += 5 * 60_000 + 1;
    await t.login.begin();
  } finally { await t.close(); }
});

test("step-up requires the configured acr and a fresh auth_time", async () => {
  const t = await setup();
  try {
    const session = t.store.createStaffSession(t.org.id, t.user.id);
    const nowS = () => Math.floor(Date.now() / 1000);
    const a = await t.attempt(session.raw);
    assert.equal(a.authorize.searchParams.get("max_age"), "0");
    assert.equal(a.authorize.searchParams.get("prompt"), "login");
    assert.equal(a.authorize.searchParams.get("acr_values"), "mfa phr");
    const cases: [string, (c: JWTPayload) => JWTPayload, RegExp][] = [
      ["wrong acr", (c) => ({ ...c, acr: "pwd" }), /assurance level/],
      ["missing acr", (c) => ({ ...c, acr: undefined }), /assurance level/],
      ["stale auth_time", (c) => ({ ...c, auth_time: nowS() - 600 }), /not recent/],
      ["future auth_time", (c) => ({ ...c, auth_time: nowS() + 600 }), /not recent/],
      ["missing auth_time", (c) => ({ ...c, auth_time: undefined }), /auth_time missing/],
    ];
    for (const [name, claims, reason] of cases) {
      t.idp.claims = claims;
      await assert.rejects((await t.attempt(session.raw)).complete(), reason, name);
      assert.equal(t.store.lookupStaff(session.raw)?.stepUpUntil, undefined, name);
    }
    t.idp.claims = (c) => ({ ...c, acr: "phr" });
    assert.equal((await (await t.attempt(session.raw)).complete()).stepUp, true);
    assert.ok(t.store.lookupStaff(session.raw)!.stepUpUntil! > Date.now());
    // Step-up for another user's session is refused.
    const otherUser = t.store.upsertUser("other@example.com", t.idp.issuer, "other-subject", "Other");
    t.store.memberships.set(`${t.org.id}:${otherUser.id}`, { orgId: t.org.id, userId: otherUser.id });
    const otherSession = t.store.createStaffSession(t.org.id, otherUser.id);
    await assert.rejects((await t.attempt(otherSession.raw)).complete(), /recent strong authentication/);
  } finally { await t.close(); }
});

test("logout revokes the session server-side and returns the RP-initiated logout URL", async () => {
  const idp = await new FakeIdp().start();
  const store = new Store("test-pepper");
  const { orgId, userId } = store.seedDev();
  const cfg = loadConfig({ NODE_ENV: "test", OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: CLIENT, OIDC_CLIENT_SECRET: SECRET,
    OIDC_POST_LOGOUT_REDIRECT_URL: "http://127.0.0.1:8080/login" });
  const server = http.createServer(createApp(cfg, store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const session = store.createStaffSession(orgId, userId);
    const response = await fetch(base + "/api/v1/auth/logout", { method: "POST",
      headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" }, body: "{}" });
    assert.equal(response.status, 200);
    const body = await response.json() as { logout_url?: string };
    const url = new URL(body.logout_url!);
    assert.equal(url.origin + url.pathname, idp.issuer + "/logout");
    assert.equal(url.searchParams.get("client_id"), CLIENT);
    assert.equal(url.searchParams.get("post_logout_redirect_uri"), "http://127.0.0.1:8080/login");
    assert.equal(store.lookupStaff(session.raw), null);
    assert.match(response.headers.get("set-cookie") || "", /pp_session=;/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await idp.close();
  }
});
