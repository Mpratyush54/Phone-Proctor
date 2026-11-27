// Regressions for the seams between the Phase 0 security, durability and flow changes.
import assert from "node:assert/strict";
import test from "node:test";
import type { Request } from "express";
import { admitMutation } from "../src/admission.js";
import { tickDue } from "../src/worker.js";
import { Store, type StaffContext } from "../src/store.js";

function fakeRequest(path: string, headers: Record<string, string> = {}, remoteAddress = "127.0.0.1"): Request {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { path, body: {}, headers: lower, socket: { remoteAddress }, get: (name: string) => lower[name.toLowerCase()] } as unknown as Request;
}

function pairedPhone() {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)! as StaffContext;
  const exam = store.createExam(ctx, "INT1", "Exam", { camera: true, phone_evidence: true });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Ada Lovelace" }]);
  const enrollment = [...store.enrollments.values()].at(-1)!;
  const cred = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(cred.session_id)!;
  const phone = store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
  return { store, session, phone };
}

test("phone-unpair passes the write admission gate with a valid phone credential only", () => {
  const { store, session, phone } = pairedPhone();
  const admit = admitMutation(store);
  const path = `/api/v1/sessions/${session.id}/phone-unpair`;
  const ok = admit(fakeRequest(path, { authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id }));
  assert.ok("lane" in ok, "valid phone credential must be admitted");
  const bad = admit(fakeRequest(path, { authorization: "Bearer wrong", "x-device-credential-id": phone.device_credential_id }));
  assert.ok("status" in bad && bad.status === 401);
});

test("dev-login admission does not trust loopback when the request came through a proxy", () => {
  const admit = admitMutation(new Store("pepper"));
  const proxied = admit(fakeRequest("/api/v1/auth/dev-login", { "x-forwarded-for": "203.0.113.9" }));
  assert.ok("status" in proxied && proxied.status === 401);
  const direct = admit(fakeRequest("/api/v1/auth/dev-login"));
  assert.ok("lane" in direct);
  const withSecret = admit(fakeRequest("/api/v1/auth/dev-login", { "x-forwarded-for": "203.0.113.9", "x-dev-login-secret": "s".repeat(20) }));
  assert.ok("lane" in withSecret, "the route itself verifies the secret value");
});

test("the worker wakes up for a paired phone that stopped polling", () => {
  const { store, session } = pairedPhone();
  Object.assign(session, { desired: "IN_EXAM", observed: "IN_EXAM", phoneSeenAt: 1_000_000 });
  assert.equal(tickDue(store, 1_000_000 + 5_000), false);
  assert.equal(tickDue(store, 1_000_000 + 25_000), true);
  store.sweepPhones(1_000_000 + 25_000);
  assert.equal(tickDue(store, 1_000_000 + 30_000), false, "already flagged sessions are not due again");
});

test("per-capability review counters survive event compaction", () => {
  const { store, session } = pairedPhone();
  const total = 3_000;
  for (let i = 1; i <= total; i++) {
    store.ingestEvent(session.id, i, "batch" + i, "a".repeat(64), { event_type: "OBSERVATION_UNAVAILABLE", capability: i % 2 ? "screen" : "workspace" });
  }
  store.ingestEvent(session.id, total + 1, "face", "a".repeat(64), { event_type: "FACE_ABSENT" });
  store.compactEvents();
  assert.ok(store.recentEvents(session.id, Number.MAX_SAFE_INTEGER).length < total, "memory keeps only a window");
  const summary = store.cameraSummary(session.id);
  assert.equal(summary.screenUnavailable, total / 2);
  assert.equal(summary.workspaceUnavailable, total / 2);
  assert.equal(summary.absence, 1);
  assert.equal(summary.unavailable, 0, "screen and workspace loss are not filed under camera");
});
