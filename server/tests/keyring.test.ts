import assert from "node:assert/strict";
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Keyring, KEY_ID, deriveKey, legacyKey } from "../src/keyring.js";
import { openState, sealState } from "../src/db/checkpoint.js";
import { EvidenceStorage } from "../src/evidence.js";
import { loadConfig } from "../src/config.js";
import { DESKTOP_PROOF_MAX_AGE_MS, readDesktop } from "../src/desktop.js";
import { Store } from "../src/store.js";

const MASTER = "master-session-secret-with-plenty-of-entropy";

/** A checkpoint exactly as the pre-keyring code sealed it (`v1`, no key id). */
function legacySeal(state: unknown, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", legacyKey("checkpoint", secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}

test("per-purpose keys are distinct, carry key ids and never resolve across purposes", () => {
  const ring = Keyring.fromSecret(MASTER);
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const purpose of ["checkpoint", "evidence", "desktop-proof", "receipt"] as const) {
    const { id, key } = ring.current(purpose);
    assert.match(id, KEY_ID);
    ids.add(id);
    keys.add(key.toString("hex"));
    assert.equal(key.length, 32);
  }
  assert.equal(ids.size, 4);
  assert.equal(keys.size, 4);
  assert.equal(ring.find("checkpoint", ring.current("evidence").id), undefined, "an evidence key id is not a checkpoint key");
  assert.deepEqual(deriveKey(MASTER, "receipt"), ring.current("receipt"), "derivation is deterministic");
});

test("checkpoints: new seals name their key; legacy v1 checkpoints still open", () => {
  const ring = Keyring.fromSecret(MASTER);
  const sealed = sealState({ hello: "world" }, ring);
  const [version, keyId] = sealed.split(".");
  assert.equal(version, "v2");
  assert.equal(keyId, ring.current("checkpoint").id);
  assert.deepEqual(openState(sealed, ring), { hello: "world" });
  assert.deepEqual(openState(legacySeal({ legacy: true }, MASTER), ring), { legacy: true });
  assert.throws(() => openState(legacySeal({ legacy: true }, "another secret"), ring));
  // A checkpoint whose key id is changed to another purpose's key does not open.
  const parts = sealed.split(".");
  parts[1] = ring.current("evidence").id;
  assert.throws(() => openState(parts.join("."), ring), /not configured/);
});

test("rotation: a dedicated key with *_PREVIOUS opens old material and seals with the new key", () => {
  const before = Keyring.fromSecret(MASTER);
  const oldCheckpoint = sealState({ step: 1 }, before);
  const rotated = Keyring.fromEnv({ SESSION_SECRET: MASTER, CHECKPOINT_KEY: "dedicated-checkpoint-key-0123456789abcdef", CHECKPOINT_KEY_PREVIOUS: MASTER });
  assert.notEqual(rotated.current("checkpoint").id, before.current("checkpoint").id);
  assert.deepEqual(openState(oldCheckpoint, rotated), { step: 1 });
  const resealed = sealState({ step: 2 }, rotated);
  assert.equal(resealed.split(".")[1], rotated.current("checkpoint").id);
  // Without the previous value the old checkpoint is refused.
  const withoutPrevious = Keyring.fromEnv({ SESSION_SECRET: MASTER, CHECKPOINT_KEY: "dedicated-checkpoint-key-0123456789abcdef" });
  assert.throws(() => openState(oldCheckpoint, withoutPrevious), /not configured/);
  // Other purposes keep deriving from the master.
  assert.equal(rotated.current("evidence").id, before.current("evidence").id);
});

test("evidence: legacy files decrypt and are re-sealed with the current key on read", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pp-keyring-"));
  try {
    const id = "11111111-1111-4111-8111-111111111111";
    const blob = Buffer.from("legacy evidence bytes");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", legacyKey("evidence", MASTER), iv);
    cipher.setAAD(Buffer.from(id));
    const encrypted = Buffer.concat([cipher.update(blob), cipher.final()]);
    await writeFile(path.join(directory, id + ".bin"), Buffer.concat([iv, cipher.getAuthTag(), encrypted]));
    const storage = new EvidenceStorage(directory, Keyring.fromSecret(MASTER));
    assert.equal(await storage.keyId(id), undefined);
    assert.deepEqual(await storage.get(id), blob);
    assert.equal(await storage.keyId(id), Keyring.fromSecret(MASTER).current("evidence").id, "re-sealed with the current key");
    assert.deepEqual(await storage.get(id), blob);

    const fresh = "22222222-2222-4222-8222-222222222222";
    await storage.put(fresh, Buffer.from("new evidence"));
    assert.equal((await readFile(path.join(directory, fresh + ".bin"))).subarray(0, 4).toString(), "PPE2");
    // Rotation: a new evidence key with the old one as previous still reads it.
    const rotated = new EvidenceStorage(directory, Keyring.fromEnv({ SESSION_SECRET: MASTER, EVIDENCE_KEY: "e".repeat(40), EVIDENCE_KEY_PREVIOUS: MASTER }));
    assert.deepEqual(await rotated.get(fresh), Buffer.from("new evidence"));
    await assert.rejects(new EvidenceStorage(directory, Keyring.fromEnv({ SESSION_SECRET: "x".repeat(40), EVIDENCE_KEY: "e".repeat(40) })).get(fresh));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("desktop proofs: new proofs carry a key id; legacy pepper-signed proofs are accepted until they expire", () => {
  const store = new Store("token-pepper-value");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "KEYS", "Keys", { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "k1", display_name: "K" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  // A legacy proof issued just now (expiry = issue time + max age) is accepted...
  const until = Date.now() + DESKTOP_PROOF_MAX_AGE_MS - 1_000;
  const nonce = "a".repeat(24);
  const body = `${laptop.session_id}.${laptop.device_credential_id}.${until}.${nonce}`;
  const legacy = `${body}.${createHmac("sha256", store.pepper).update("desktop.v1:" + body).digest("base64url")}`;
  assert.ok(readDesktop(store, legacy), "legacy proof accepted");
  // ...but one issued hours ago with an unknown nonce is not revived (restart safety, review finding 14).
  const staleBody = `${laptop.session_id}.${laptop.device_credential_id}.${Date.now() + 60_000}.${"b".repeat(24)}`;
  const stale = `${staleBody}.${createHmac("sha256", store.pepper).update("desktop.v1:" + staleBody).digest("base64url")}`;
  assert.equal(readDesktop(store, stale), undefined, "an old proof with an unknown nonce is rejected");
  const { id, key } = store.keyring.current("desktop-proof");
  const signed = `${body}.${id}.${createHmac("sha256", key).update(`desktop.v2:${id}:` + body).digest("base64url")}`;
  assert.ok(readDesktop(store, `${body.replace(nonce, "b".repeat(24))}.${id}.x`) === undefined);
  assert.ok(readDesktop(store, signed), "keyed proof accepted");
  // A proof signed with another purpose's key is rejected.
  const receipt = store.keyring.current("receipt");
  assert.equal(readDesktop(store, `${body}.${receipt.id}.${createHmac("sha256", receipt.key).update(`desktop.v2:${receipt.id}:` + body).digest("base64url")}`), undefined);
  // Expired legacy proofs stop working.
  const old = `${laptop.session_id}.${laptop.device_credential_id}.${Date.now() - 1}.${"c".repeat(24)}`;
  assert.equal(readDesktop(store, `${old}.${createHmac("sha256", store.pepper).update("desktop.v1:" + old).digest("base64url")}`), undefined);
});

test("config: dedicated keys must be long, distinct and not known defaults in production", () => {
  const production = {
    NODE_ENV: "production", DATABASE_URL: "postgres://db/app", SESSION_SECRET: "s".repeat(40), TOKEN_PEPPER: "p".repeat(40),
    DESKTOP_GATEWAY_KEY: "d".repeat(40), OIDC_ISSUER: "https://idp.example.edu", OIDC_CLIENT_SECRET: "c".repeat(20), OIDC_CLIENT_ID: "pp",
    OIDC_REDIRECT_URL: "https://pp.example.edu/api/v1/auth/callback", OIDC_STEP_UP_ACR: "mfa", ORIGIN_ALLOWLIST: "https://pp.example.edu",
  };
  assert.ok(loadConfig({ ...production, CHECKPOINT_KEY: "k".repeat(40), RECEIPT_KEY: "r".repeat(40) } as NodeJS.ProcessEnv));
  assert.throws(() => loadConfig({ ...production, CHECKPOINT_KEY: "short" } as NodeJS.ProcessEnv), /at least 32/);
  assert.throws(() => loadConfig({ ...production, CHECKPOINT_KEY: "k".repeat(40), EVIDENCE_KEY: "k".repeat(40) } as NodeJS.ProcessEnv), /EVIDENCE_KEY must differ from CHECKPOINT_KEY/);
  assert.throws(() => loadConfig({ ...production, RECEIPT_KEY: "s".repeat(40) } as NodeJS.ProcessEnv), /must differ from SESSION_SECRET/);
  assert.throws(() => loadConfig({ ...production, DESKTOP_PROOF_KEY: "p".repeat(40) } as NodeJS.ProcessEnv), /must differ from TOKEN_PEPPER/);
  assert.throws(() => loadConfig({ ...production, EVIDENCE_KEY: "e".repeat(40), EVIDENCE_KEY_PREVIOUS: "e".repeat(40) } as NodeJS.ProcessEnv), /PREVIOUS must differ/);
  // Development allows them too, still with the length floor.
  assert.ok(loadConfig({ NODE_ENV: "test", RECEIPT_KEY: "r".repeat(32) } as NodeJS.ProcessEnv));
  assert.throws(() => loadConfig({ NODE_ENV: "test", RECEIPT_KEY: "r" } as NodeJS.ProcessEnv), /at least 32/);
});
