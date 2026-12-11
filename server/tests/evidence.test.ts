import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { EvidenceStorage, validateSnapshot } from "../src/evidence.js";
import http from "node:http";
import { once } from "node:events";
import { Store } from "../src/store.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { grantConsent } from "./helpers/consent.js";

test("snapshot requires matching digest, canonical base64, JPEG decoding and bounded dimensions", async () => {
  const blob = await sharp({ create: { width: 20, height: 20, channels: 3, background: "white" } }).jpeg().toBuffer();
  const body = { content_type: "image/jpeg", data_base64: blob.toString("base64"), sha256: createHash("sha256").update(blob).digest("hex") };
  assert.deepEqual((await validateSnapshot(body)).blob, blob);
  await assert.rejects(validateSnapshot({ ...body, sha256: "a".repeat(64) }), /digest/);
  await assert.rejects(validateSnapshot({ ...body, data_base64: "abc" }), /base64/);
  await assert.rejects(validateSnapshot({ ...body, content_type: "image/svg+xml" }));
  const invalid = Buffer.from("not a JPEG");
  await assert.rejects(validateSnapshot({ content_type: "image/jpeg", data_base64: invalid.toString("base64"), sha256: createHash("sha256").update(invalid).digest("hex") }), /decodable/);
});

test("evidence encrypts at rest, authenticates its asset ID and rejects corrupted bytes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "phone-proctor-evidence-"));
  const id = randomUUID();
  const blob = Buffer.from("private student image content");
  const storage = new EvidenceStorage(directory, "test-encryption-key");
  try {
    await storage.put(id, blob);
    const filename = path.join(directory, id + ".bin");
    const encrypted = await readFile(filename);
    assert.ok(!encrypted.includes(blob));
    assert.deepEqual(await storage.get(id), blob);
    await assert.rejects(storage.get("../other-file"));
    const wrongKey = new EvidenceStorage(directory, "other-key");
    await assert.rejects(wrongKey.get(id));
    encrypted[encrypted.length - 1] ^= 1;
    await writeFile(filename, encrypted);
    await assert.rejects(storage.get(id));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("phone HTTP flow rejects forged, laptop, cross-session and revoked credentials; evidence needs staff tenant authorization", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "phone-proctor-http-"));
  const previousDirectory = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = directory;
  const store = new Store();
  const seeded = store.seedDev();
  const staff = store.createStaffSession(seeded.orgId, seeded.userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "PHONE", "Phone evidence", { capabilities: { camera: true, phone_evidence: true } });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "one", display_name: "Candidate" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "test");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  grantConsent(store, laptop.session_id, phone.device_credential_id); // #123: snapshots need the phone notices
  const session = store.sessions.get(laptop.session_id)!;
  const cfg = loadConfig({ NODE_ENV: "test" });
  const server = http.createServer(createApp(cfg, store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const blob = await sharp({ create: { width: 20, height: 20, channels: 3, background: "white" } }).jpeg().toBuffer();
  const body = { content_type: "image/jpeg", sha256: createHash("sha256").update(blob).digest("hex"), data_base64: blob.toString("base64") };
  const headers = { "content-type": "application/json", authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id };
  try {
    const endpoint = `${base}/api/v1/sessions/${session.id}/phone-snapshots`;
    const status = `${base}/api/v1/sessions/${session.id}/phone-status`;
    assert.equal((await fetch(status, { headers: { ...headers, authorization: "Bearer forged" } })).status, 401);
    assert.equal((await fetch(endpoint, { method: "POST", headers: { ...headers, authorization: "Bearer forged" }, body: JSON.stringify(body) })).status, 401);
    assert.equal(store.media.size, 0);
    assert.equal((await fetch(status, { headers: { authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id } })).status, 401);
    assert.equal((await fetch(`${base}/api/v1/sessions/${randomUUID()}/phone-status`, { headers })).status, 401);
    assert.equal((await (await fetch(status, { headers })).json()).may_capture, false);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) })).status, 409);
    session.desired = session.observed = "IN_EXAM";
    session.connectivity = "online";
    store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "test-camera" });
    const policy = store.policies.get(exam.policyId!)!;
    const approved = policy.body;
    policy.body = { camera: true, phone_evidence: true, capabilities: { camera: true, phone_evidence: false } };
    assert.equal((await (await fetch(status, { headers })).json()).may_capture, false);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) })).status, 409);
    assert.equal(store.media.size, 0);
    policy.body = approved;
    assert.equal((await (await fetch(status, { headers })).json()).may_capture, true);
    const uploaded = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(uploaded.status, 201);
    const asset = await uploaded.json() as { asset_id: string; stored: boolean };
    assert.equal(asset.stored, true);
    const content = `${base}/api/v1/media/${asset.asset_id}/content`;
    assert.equal((await fetch(content)).status, 401);
    const org = store.createOrg("Other", "other");
    const user = store.upsertUser("other@example.com", "iss", "other", "Other");
    store.memberships.set(`${org.id}:${user.id}`, { orgId: org.id, userId: user.id });
    store.roles.push({ orgId: org.id, userId: user.id, role: "exam_admin" });
    const outsider = store.createStaffSession(org.id, user.id);
    assert.equal((await fetch(content, { headers: { cookie: `pp_session=${outsider.raw}` } })).status, 404, "another organization reads as not found");
    const image = await fetch(content, { headers: { cookie: `pp_session=${staff.raw}` } });
    assert.equal(image.status, 403, "full evidence requires recent identity verification");
    store.markStepUp(staff.raw);
    const verifiedImage = await fetch(content, { headers: { cookie: `pp_session=${staff.raw}` } });
    assert.equal(verifiedImage.status, 200);
    assert.deepEqual(Buffer.from(await verifiedImage.arrayBuffer()), blob);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) })).status, 429);
    store.revokePhonePairing(ctx, session.id, phone.device_credential_id);
    assert.equal((await fetch(status, { headers })).status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousDirectory === undefined) delete process.env.EVIDENCE_DIR;
    else process.env.EVIDENCE_DIR = previousDirectory;
    await rm(directory, { recursive: true, force: true });
  }
});
