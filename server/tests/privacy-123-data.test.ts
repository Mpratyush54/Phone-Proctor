import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { findNotice, NOTICE_FILES, noticeFiles, noticeHash, notices, publishedNotices, recordConsent } from "../src/consent.js";
import { consentGranted } from "../src/consent-gate.js";
import { planClips, type ClipSettings } from "../src/clips.js";
import { completeCheck, startCheck } from "../src/prechecks.js";
import { buildCandidateExport, eraseCandidate } from "../src/privacy.js";
import { purgeSessions, runRetention } from "../src/retention.js";
import { ApiError, Store } from "../src/store.js";
import { readZip } from "../src/zip.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * Regression tests for the round-2 privacy judge (#123), data rights: retention purges every class of
 * session data (judge test J2, inverted), erasure removes the candidate's raw outbox rows, and the
 * export covers events, integrity hints, the marking history and withdrawals. Consent: privacy-123.test.ts.
 */

const DAY = 86_400_000;
const SECRET = "test-livekit-secret-that-is-long-enough-000";
const MEDIA_ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET } as const;
const SETTINGS: ClipSettings = { enabled: true, clipMs: 30_000, maxClipMs: 120_000, checkMaxMs: 180_000, perSessionHour: 30 };

const V1_HASHES: Record<string, string> = {
  "laptop.camera.v1": "e9a0358346effed39ee18c3ab5e4c4a8931296c2baccab62ffc411e94f742d3a",
  "laptop.screen.v1": "7a0d75f4c699b7403807a91963b48a7dd12a6b721c9e12d61be2989ae516dc3e",
  "laptop.microphone.v1": "ef24923fcd215a0fb126ff6cf0818e592205af3ee1f6ebddbfa46be01a781234",
  "phone.snapshot.v1": "f4a915ebcc0acb92f7fde6ccdc47aafffafded93b5d70f1f1cff75ee115b12e4",
  "phone.live_video.v1": "2ce217e9750aa3e6796d0724ad07f0d40925a2ef9697d83f871a0af38f4bf666",
};
/** The v2 texts as published (#107): records made under them name these hashes. */
const V2_HASHES: Record<string, string> = {
  "laptop.camera.v2": "9ffc35d458fff02fc9b02edc6214dd0d49e7cffe0b7b63b0e319376e3f645ca5",
  "laptop.screen.v1": "7a0d75f4c699b7403807a91963b48a7dd12a6b721c9e12d61be2989ae516dc3e",
  "laptop.microphone.v2": "de91080a2162f71949611301464fada929fae9ef972d840e422db36cbaf898ae",
  "phone.snapshot.v1": "f4a915ebcc0acb92f7fde6ccdc47aafffafded93b5d70f1f1cff75ee115b12e4",
  "phone.live_video.v2": "c2baf00834df3a25fb52b7452617a9fa18d8201b31768f745981e1c0d00df291",
};

type Policy = Record<string, unknown>;

function fixture(policy: Policy = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" },
  roster: { student_external_id: string; display_name: string; minor?: boolean; guardian_consent_ref?: string }[] = [{ student_external_id: "s0", display_name: "Asha" }]) {
  const store = new Store("p123");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "P123", "Privacy 123", policy);
  store.importRoster(ctx, exam.id, roster);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  const pairPhone = () => store.redeemPhonePairing(session.id, store.issuePairingToken(ctx, session.id).token);
  return { store, orgId, userId, staff, ctx, exam, enrollment, laptop, session, pairPhone };
}

async function serve(store: Store, env: Record<string, string> = MEDIA_ENV) {
  const server = http.createServer(createApp(loadConfig(env as NodeJS.ProcessEnv), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

const headers = (cred: { refresh_token: string; device_credential_id: string }) =>
  ({ "content-type": "application/json", authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id });

const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;

async function snapshotBody() {
  const blob = await sharp({ create: { width: 20, height: 20, channels: 3, background: "white" } }).jpeg().toBuffer();
  return JSON.stringify({ content_type: "image/jpeg", sha256: createHash("sha256").update(blob).digest("hex"), data_base64: blob.toString("base64") });
}

// ---------------------------------------------------------------- J2: retention

function examWithEvidence(store: Store, ctx: ReturnType<Store["lookupStaff"]> & object, code: string) {
  const exam = store.createExam(ctx, code, code, { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: code + "-s", display_name: "Asha " + code }]);
  store.openExam(ctx, exam.id);
  const e = [...store.enrollments.values()].find((row) => row.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, e.id).token, "fp");
  const s = store.sessions.get(laptop.session_id)!;
  grantConsent(store, s.id, laptop.device_credential_id, true, ["camera", "integrity"]);
  startCheck(store, s, "id_face", "laptop");
  completeCheck(store, s, "id_face", "laptop", { notes: "my ID is a passport " + code }, undefined);
  s.desired = s.observed = "IN_EXAM"; s.connectivity = "online";
  store.ingestEvent(s.id, 1, code + "-b1", "a".repeat(64), { event_type: "INTEGRITY_HINT", hints: { monitor_count: 2, remote_session: false,
    remote_tools: ["anydesk.exe"], hypervisor: false, virtual_cameras: [], capture_excluded_windows: [{ process: "WhatsApp.exe" }] } });
  store.ingestEvent(s.id, 2, code + "-b2", "b".repeat(64), { event_type: "FACE_ABSENT", note: "away from desk " + code });
  store.recordServerEvent(s.id, "DISCONNECTED", { reason: "network " + code });
  const findingId = "finding-" + code;
  store.findings.set(findingId, { id: findingId, sessionId: s.id, orgId: s.orgId, label: "looked at notes " + code, status: "confirmed", createdAt: Date.now() });
  store.appeals.set("appeal-" + code, { id: "appeal-" + code, findingId, original: "x", outcome: "upheld", rationale: "seen on camera " + code });
  store.revisions.push({ findingId, actorId: "x", label: "confirmed" });
  store.reviewAssign.push({ findingId, reviewerId: "x" });
  for (const x of store.sessions.values()) if (x.examId === exam.id) { x.desired = "ENDED"; x.observed = "ENDED"; }
  store.closeExam(ctx, exam.id);
  store.exams.get(exam.id)!.closedAt = Date.now() - 400 * DAY;
  return { exam, enrollment: e, session: s, laptop, findingId };
}

test("J2: retention purges hints, events, the raw outbox, checks, the timeline, findings and decided appeals", async () => {
  const store = new Store("p");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId); store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const due = examWithEvidence(store, ctx, "DUE");
  const held = examWithEvidence(store, ctx, "HELD");
  store.legalHold.add(held.session.id);
  const appealed = examWithEvidence(store, ctx, "APPEAL");
  store.appeals.get("appeal-APPEAL")!.outcome = undefined;
  const auditBefore = store.audit.length;
  const run = await runRetention(store, {});
  assert.equal(run.sessions, 1, "only the session without a hold or an open appeal");
  assert.deepEqual(run.blocked, { legal_hold: 1, open_appeal: 1 });
  const s = due.session as typeof due.session & { checks?: unknown };
  assert.ok(store.privacy.purged[s.id]);
  assert.equal(s.signals, undefined, "raw hints and signal state");
  assert.equal(s.timeline, undefined, "server timeline");
  assert.equal(s.checks, undefined, "pre-exam check records");
  assert.equal(store.events.filter((e) => e.sessionId === s.id).length, 0, "events in memory");
  assert.doesNotMatch(JSON.stringify(store.rawOutbox), /DUE/, "raw outbox");
  assert.ok(store.rawOutbox.every((row) => typeof (row as { sessionId?: string }).sessionId === "string"), "outbox rows name their session");
  assert.equal(store.findings.has(due.findingId), false, "findings");
  assert.equal(store.appeals.has("appeal-DUE"), false, "decided appeals");
  assert.ok(!store.revisions.some((r) => r.findingId === due.findingId) && !store.reviewAssign.some((r) => r.findingId === due.findingId));
  assert.equal(store.cameraFlags.has(s.id), false);
  assert.doesNotMatch(JSON.stringify([...store.sessions.values()].filter((x) => x.id === s.id)), /DUE|anydesk|WhatsApp|passport/);
  // Held and appealed sessions keep everything.
  for (const kept of [held, appealed]) {
    assert.ok(kept.session.signals?.hints, "kept: hints");
    assert.ok(store.events.some((e) => e.sessionId === kept.session.id), "kept: events");
    assert.ok(store.findings.has(kept.findingId), "kept: findings");
    assert.ok((kept.session as { checks?: unknown }).checks, "kept: checks");
  }
  // One access-log entry describes the batch with counts (no personal data).
  const purge = store.audit.slice(auditBefore).filter((row) => row.action === "retention.purge");
  assert.equal(purge.length, 1);
  const counts = (purge[0].payload as { counts: Record<string, number> }).counts;
  assert.equal(counts.findings, 1);
  assert.equal(counts.appeals, 1);
  assert.ok(counts.events_in_memory >= 2);
  assert.doesNotMatch(JSON.stringify(purge[0].payload), /Asha|anydesk|passport|notes DUE/);
});

test("retention removes the managed-computer fingerprint of purged sessions; erasure removes it too", async () => {
  const f = fixture({ camera: true });
  f.store.devices.get(f.laptop.device_credential_id)!.managedFingerprint = "ab".repeat(32);
  for (const x of f.store.sessions.values()) { x.desired = "ENDED"; x.observed = "ENDED"; }
  f.store.closeExam(f.ctx, f.exam.id);
  f.store.exams.get(f.exam.id)!.closedAt = Date.now() - 400 * DAY;
  const purged = await purgeSessions(f.store, f.orgId, [f.session.id]);
  assert.equal(purged.sessionIds.length, 1);
  assert.equal(f.store.devices.get(f.laptop.device_credential_id)!.managedFingerprint, undefined);
  const g = fixture({ camera: true });
  g.store.devices.get(g.laptop.device_credential_id)!.managedFingerprint = "cd".repeat(32);
  g.session.desired = g.session.observed = "ENDED";
  await eraseCandidate(g.store, g.ctx, g.enrollment, { enrollmentId: g.enrollment.id, orgId: g.orgId, actorId: g.userId, expires: Date.now() + 60_000, reason: "verified_request" });
  assert.equal(g.store.devices.get(g.laptop.device_credential_id)!.managedFingerprint, undefined);
});

// ---------------------------------------------------------------- erasure and export

test("erasure removes the candidate's raw outbox payloads and nobody else's", async () => {
  const f = fixture({ camera: true }, [{ student_external_id: "a", display_name: "A" }, { student_external_id: "b", display_name: "B" }]);
  const other = [...f.store.enrollments.values()][1];
  const otherLaptop = f.store.redeemEnrollment(f.store.issueToken(f.ctx, other.id).token, "fp2");
  for (const [sessionId, tag] of [[f.session.id, "ERASE-ME"], [otherLaptop.session_id, "KEEP-ME"]] as const) {
    const s = f.store.sessions.get(sessionId)!;
    s.desired = s.observed = "IN_EXAM";
    f.store.ingestEvent(sessionId, 1, tag, "a".repeat(64), { event_type: "FACE_ABSENT", note: tag });
    s.desired = s.observed = "ENDED";
  }
  assert.equal(f.store.rawOutbox.length, 2);
  assert.deepEqual(f.store.rawOutbox.map((row) => (row as { sessionId?: string }).sessionId), [f.session.id, otherLaptop.session_id]);
  await eraseCandidate(f.store, f.ctx, f.enrollment, { enrollmentId: f.enrollment.id, orgId: f.orgId, actorId: f.userId, expires: Date.now() + 60_000, reason: "verified_request" });
  assert.doesNotMatch(JSON.stringify(f.store.rawOutbox), /ERASE-ME/);
  assert.match(JSON.stringify(f.store.rawOutbox), /KEEP-ME/);
});

test("the candidate export includes events, integrity hints, mark history and withdrawals", async () => {
  const f = fixture({ camera: true });
  f.session.desired = f.session.observed = "IN_EXAM"; f.session.connectivity = "online";
  grantConsent(f.store, f.session.id, f.laptop.device_credential_id, true, ["camera", "integrity"]);
  f.store.ingestEvent(f.session.id, 1, "e1", "a".repeat(64), { event_type: "INTEGRITY_HINT", hints: { monitor_count: 2, remote_session: false,
    remote_tools: [], hypervisor: false, virtual_cameras: ["OBS Virtual Camera"], capture_excluded_windows: [] } });
  f.store.ingestEvent(f.session.id, 2, "e2", "b".repeat(64), { event_type: "FACE_ABSENT" });
  f.store.resultMarks.set(f.enrollment.id, { 0: { points: 2, comment: "good", markerId: f.userId, markedAt: Date.now(), version: 2 } });
  const { zip } = await buildCandidateExport(f.store, f.enrollment, false, undefined);
  const files = readZip(zip);
  for (const name of ["events.json", "hints.json", "marks.json", "result_withdrawals.json"]) assert.ok(files.has(name), name);
  const events = JSON.parse(files.get("events.json")!.toString("utf8"));
  assert.deepEqual(events.map((e: { seq: number }) => e.seq), [1, 2]);
  assert.equal(events[1].payload.event_type, "FACE_ABSENT");
  const hints = JSON.parse(files.get("hints.json")!.toString("utf8"));
  assert.deepEqual(hints[0].latest.virtual_cameras, ["OBS Virtual Camera"]);
  assert.equal(hints[0].reports.length, 1);
  const marks = JSON.parse(files.get("marks.json")!.toString("utf8"));
  assert.equal(marks[0].comment, "good");
  assert.equal(marks[0].version, 2);
  assert.deepEqual(JSON.parse(files.get("result_withdrawals.json")!.toString("utf8")), []);
  const manifest = JSON.parse(files.get("manifest.json")!.toString("utf8"));
  assert.ok(manifest.files.some((row: { name: string }) => row.name === "events.json"));
});
