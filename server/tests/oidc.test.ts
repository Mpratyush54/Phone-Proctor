import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { OidcLogin, staffDestination } from "../src/oidc.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";

test("OIDC exchanges code with PKCE, validates nonce, rejects unknown identities and callback replay", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let issuer = "";
  let expectedNonce = "";
  let expectedChallenge = "";
  let subject = "allowed-staff";
  let wrongNonce = false;
  let wrongSignature = false;
  let acr = "password";
  let exchanges = 0;
  const provider = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/openid-configuration") {
      res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/jwks", response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["client_secret_post"],
        code_challenge_methods_supported: ["S256"] }));
    } else if (req.url === "/jwks") {
      res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] }));
    } else if (req.url === "/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parameters = new URLSearchParams(body);
      assert.equal(parameters.get("client_secret"), "provider-test-secret");
      assert.equal(createHash("sha256").update(parameters.get("code_verifier")!).digest("base64url"), expectedChallenge);
      exchanges += 1;
      const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test" })).toString("base64url");
      const claims = Buffer.from(JSON.stringify({ iss: issuer, sub: subject, aud: "phone-proctor", exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000), auth_time: Math.floor(Date.now() / 1000), acr,
        nonce: wrongNonce ? "forged" : expectedNonce })).toString("base64url");
      const input = `${header}.${claims}`;
      const signature = sign("RSA-SHA256", Buffer.from(input), privateKey);
      if (wrongSignature) signature[0] ^= 1;
      const idToken = input + "." + signature.toString("base64url");
      res.end(JSON.stringify({ token_type: "Bearer", access_token: "test-access", expires_in: 60, id_token: idToken }));
    } else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  const store = new Store();
  const org = store.createOrg("Institution", "institution");
  const user = store.upsertUser("staff@example.com", issuer, subject, "Staff");
  store.memberships.set(`${org.id}:${user.id}`, { orgId: org.id, userId: user.id });
  store.roles.push({ orgId: org.id, userId: user.id, role: "exam_admin" });
  const login = new OidcLogin(loadConfig({ NODE_ENV: "test", OIDC_ISSUER: issuer, OIDC_CLIENT_SECRET: "provider-test-secret", OIDC_STEP_UP_ACR: "mfa" }), store);
  async function transaction(session?: string, destination?: unknown) {
    const tx = await login.begin(session, destination);
    const authorize = new URL(tx.url);
    expectedNonce = authorize.searchParams.get("nonce")!;
    expectedChallenge = authorize.searchParams.get("code_challenge")!;
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.notEqual(expectedChallenge, "dev");
    return { tx, callback: new URL(`http://127.0.0.1:8080/api/v1/auth/callback?state=${tx.state}&code=valid-code`) };
  }
  try {
    const successful = await transaction(undefined, "/review");
    await assert.rejects(login.complete(successful.callback, "incorrect-browser-binding"));
    assert.equal(exchanges, 0);
    const result = await login.complete(successful.callback, successful.tx.binding);
    assert.equal(result.stepUp, false);
    if (!result.stepUp) {
      assert.equal(store.lookupStaff(result.session.raw)?.userId, user.id);
      assert.equal(result.destination, "/review");
    }
    await assert.rejects(login.complete(successful.callback, successful.tx.binding));
    assert.equal(exchanges, 1);
    const before = store.staffSessions.size;
    subject = "unknown-identity";
    const unknown = await transaction();
    await assert.rejects(login.complete(unknown.callback, unknown.tx.binding), /has not been granted access/);
    assert.equal(store.staffSessions.size, before);
    subject = "allowed-staff";
    wrongNonce = true;
    const forged = await transaction();
    await assert.rejects(login.complete(forged.callback, forged.tx.binding));
    assert.equal(store.staffSessions.size, before);
    wrongNonce = false;
    wrongSignature = true;
    const tampered = await transaction();
    await assert.rejects(login.complete(tampered.callback, tampered.tx.binding));
    assert.equal(store.staffSessions.size, before);
    wrongSignature = false;
    const session = store.createStaffSession(org.id, user.id);
    const weak = await transaction(session.raw);
    await assert.rejects(login.complete(weak.callback, weak.tx.binding, session.raw), /step-up assurance level not met/);
    assert.equal(store.lookupStaff(session.raw)?.stepUpUntil, undefined);
    acr = "mfa";
    const strong = await transaction(session.raw);
    assert.equal((await login.complete(strong.callback, strong.tx.binding, session.raw)).stepUp, true);
    assert.ok(store.lookupStaff(session.raw)!.stepUpUntil! > Date.now());
  } finally { await new Promise<void>((resolve) => provider.close(() => resolve())); }
});

test("staff sign-in return paths stay inside known staff workspaces", () => {
  assert.equal(staffDestination("/appeals"), "/appeals");
  assert.equal(staffDestination("/exams/4d909403-6589-481c-9b6b-156469dac5ee/setup"), "/exams/4d909403-6589-481c-9b6b-156469dac5ee/setup");
  for (const invalid of ["//unrelated.example", "https://unrelated.example", "/candidate", "/review/../exams", "/review?x=1", ["/review"]]) {
    assert.equal(staffDestination(invalid), "/exams");
  }
});
