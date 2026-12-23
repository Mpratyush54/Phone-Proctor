import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { noticeHash, notices } from "../src/consent.js";
import { EvidenceStorage } from "../src/evidence.js";
import { examRetention, purgeSessions, retentionDue, retentionPlan, runRetention, sweepOrphans } from "../src/retention.js";
import { Store } from "../src/store.js";
import { readZip } from "../src/zip.js";

const DAY = 86_400_000;

/** One organisation, one exam with `count` candidates who each enrolled a laptop. */
function seed(count = 2, policy: Record<string, unknown> = { camera: true }) {
  const store = new Store("privacy-pepper");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "PRIV" + store.exams.size, "Privacy", policy);
  store.importRoster(ctx, exam.id, Array.from({ length: count }, (_, i) => ({ student_external_id: "s" + i, display_name: "Asha Candidate " + i })));
  store.openExam(ctx, exam.id);
  const candidates = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
    return { enrollment, laptop, session: store.sessions.get(laptop.session_id)! };
  });
  const headers = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  return { store, orgId, userId, ctx, exam, candidates, headers, staff };
}

async function withStorage<T>(fn: (storage: EvidenceStorage, dir: string) => Promise<T>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-evidence-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = dir;
  try { return await fn(new EvidenceStorage(dir, "test-secret"), dir); }
  finally {
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

async function addEvidence(store: Store, storage: EvidenceStorage, sessionId: string, bytes = Buffer.from("jpeg-bytes-" + sessionId)) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const receipt = store.presignUpload(sessionId, "image/jpeg", bytes.length, hash, "snapshot");
  await storage.put(receipt.asset_id, bytes);
  store.verifyMedia(receipt.asset_id, true, hash, true);
  return receipt.asset_id;
}

function close(store: Store, ctx: ReturnType<typeof seed>["ctx"], examId: string, closedAt: number) {
  for (const s of store.sessions.values()) if (s.examId === examId) { s.desired = "ENDED"; s.observed = "ENDED"; }
  store.closeExam(ctx, examId);
  store.exams.get(examId)!.closedAt = closedAt;
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { base: `http://127.0.0.1:${address.port}/api/v1`,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

test("retention expiry: cleared 90 days, flagged 365 days, per-exam override clamped, open exams never expire", () => {
  const { store, ctx, exam, candidates } = seed(2);
  const [cleared, flagged] = candidates;
  store.addFinding({ ...ctx, permissions: new Set([...ctx.permissions, "review.annotate"]) }, flagged.session.id, "Second person visible");
  const now = Date.now();
  assert.equal(retentionPlan(store, now).due.length, 0, "an open exam never expires");
  assert.equal(retentionPlan(store, now).open_exams, 1);
  close(store, ctx, exam.id, now - 91 * DAY);
  let plan = retentionPlan(store, now);
  assert.deepEqual(plan.due.map((r) => [r.session_id, r.flagged, r.retention_days]), [[cleared.session.id, false, 90]]);
  assert.equal(plan.upcoming, 1);
  assert.equal(plan.next_due_at, now - 91 * DAY + 365 * DAY);
  store.exams.get(exam.id)!.closedAt = now - 365 * DAY;
  plan = retentionPlan(store, now);
  assert.deepEqual(plan.due.map((r) => r.session_id).sort(), [cleared.session.id, flagged.session.id].sort());
  // Exactly at the boundary is due; one millisecond earlier is not.
  store.exams.get(exam.id)!.closedAt = now - 90 * DAY;
  assert.equal(retentionPlan(store, now).due.length, 1);
  store.exams.get(exam.id)!.closedAt = now - 90 * DAY + 1;
  assert.equal(retentionPlan(store, now).due.length, 0);

  // Per-exam override: 10 days is below the organisation minimum (30), 5000 above the maximum (730).
  const policy = [...store.policies.values()].find((p) => p.examId === exam.id)!;
  policy.body = { camera: true, retention_days: 10 };
  assert.deepEqual([examRetention(store, exam.id).flaggedDays, examRetention(store, exam.id).clearedDays], [30, 30]);
  policy.body = { camera: true, retention_days: 5000 };
  assert.deepEqual([examRetention(store, exam.id).flaggedDays, examRetention(store, exam.id).clearedDays], [730, 90]);
  policy.body = { camera: true, retention_days: 200 };
  assert.equal(examRetention(store, exam.id).flaggedDays, 200);
  store.privacy.policies[ctx.orgId] = { flagged_evidence_days: 500, cleared_evidence_days: 60, audit_log_days: 2555, exam_override_min_days: 300, exam_override_max_days: 400 };
  assert.deepEqual([examRetention(store, exam.id).flaggedDays, examRetention(store, exam.id).clearedDays], [300, 60]);
});

test("triage alerts flag a session unless dismissed; spot checks never do", () => {
  const { store, ctx, exam, candidates } = seed(3);
  const base = { orgId: ctx.orgId, examId: exam.id, severity: "high" as const, reason: "r", types: [], episodeIds: [], evidence: [], riskAtCreation: 9, createdAt: 1, updatedAt: 1 };
  store.triageItems.set("a", { ...base, id: "a", sessionId: candidates[0].session.id, kind: "alert", status: "resolved", action: "dismiss" });
  store.triageItems.set("b", { ...base, id: "b", sessionId: candidates[1].session.id, kind: "alert", status: "resolved", action: "warned" });
  store.triageItems.set("c", { ...base, id: "c", sessionId: candidates[2].session.id, kind: "spot_check", status: "resolved", action: "dismiss" });
  close(store, ctx, exam.id, Date.now() - 100 * DAY);
  const due = retentionPlan(store).due.map((r) => r.session_id).sort();
  assert.deepEqual(due, [candidates[0].session.id, candidates[2].session.id].sort());
});

test("legal hold and an open appeal block deletion; a decided appeal does not", async () => {
  const { store, ctx, userId, exam, candidates } = seed(3);
  const reviewerCtx = { ...ctx, permissions: new Set([...ctx.permissions, "review.annotate"]) };
  store.freezeLegalHold(candidates[0].session.id, userId);
  const finding = store.addFinding(reviewerCtx, candidates[1].session.id, "note");
  finding.status = "cleared";
  const other = store.upsertUser("rev@example.edu", "https://idp", "rev", "Rev");
  const appeal = store.appeal(finding.id, undefined, other.id);
  close(store, ctx, exam.id, Date.now() - 400 * DAY);
  const plan = retentionPlan(store);
  assert.deepEqual(plan.due.map((r) => r.session_id), [candidates[2].session.id]);
  assert.deepEqual(plan.blocked.map((r) => [r.session_id, r.blocked]).sort(),
    [[candidates[0].session.id, "legal_hold"], [candidates[1].session.id, "open_appeal"]].sort());
  // purgeSessions re-checks blocks inside the transaction even when asked for a held session.
  const result = await purgeSessions(store, ctx.orgId, [candidates[0].session.id, candidates[1].session.id]);
  assert.equal(result.counts.sessions, 0);
  assert.equal(store.audit.filter((a) => a.action === "retention.purge").length, 0, "an empty batch writes no audit entry");
  appeal.outcome = "upheld";
  assert.ok(retentionPlan(store).due.some((r) => r.session_id === candidates[1].session.id));
});

test("retention run deletes expired evidence, files after rows, one audit entry per batch, idempotent", () => withStorage(async (storage, dir) => {
  const { store, ctx, exam, candidates } = seed(3);
  const assets = [];
  for (const c of candidates) assets.push(await addEvidence(store, storage, c.session.id));
  candidates[0].session.ai = { episodes: [{ id: "e1", type: "FACE_ABSENT", confidence: 0.9, startedAt: 1, endedAt: 2, evidence: [], detector: "d", detectorVersion: "1", receivedAt: 2 }], seen: ["e1"] };
  candidates[0].session.risk = { score: 1, at: 1 };
  store.freezeLegalHold(candidates[2].session.id);
  const t0 = Date.now();
  close(store, ctx, exam.id, t0 - 120 * DAY);
  const before = store.audit.length;
  const run = await runRetention(store, { storage, batchSize: 1, orphanGraceMs: 0 });
  assert.equal(run.error, undefined);
  assert.equal(run.batches, 2);
  assert.equal(run.sessions, 2);
  assert.equal(run.files_deleted, 2);
  assert.equal(run.blocked.legal_hold, 1);
  assert.deepEqual([...store.media.keys()], [assets[2]], "the held session keeps its evidence");
  assert.deepEqual((await readdir(dir)).sort(), [assets[2] + ".bin"]);
  assert.equal(candidates[0].session.ai, undefined);
  assert.equal(candidates[0].session.risk, undefined);
  const entries = store.audit.slice(before).filter((a) => a.action === "retention.purge");
  assert.equal(entries.length, 2, "one audit entry per batch");
  const payload = entries[0].payload as { counts: Record<string, number>; session_ids: string[]; asset_ids: string[]; batch_id: string };
  assert.equal(payload.session_ids.length, 1);
  assert.equal(payload.counts.media_assets, 1);
  assert.match(payload.batch_id, /^[0-9a-f-]{36}$/);
  const text = JSON.stringify(entries);
  assert.doesNotMatch(text, /Asha|s0|s1/, "no names or external ids in the audit entry");
  if (payload.session_ids[0] === candidates[0].session.id) assert.equal(payload.counts.ai_findings, 1);
  assert.equal(store.privacy.runs.length, 1);
  assert.equal(store.privacy.lastRunAt, run.started_at);
  assert.equal(retentionDue(store, run.started_at + 10 * 60_000), false, "at most hourly");
  assert.equal(retentionDue(store, run.started_at + 3600_000), true);

  const again = await runRetention(store, { storage });
  assert.equal(again.sessions, 0, "purged sessions are never selected again");
  assert.equal(store.audit.filter((a) => a.action === "retention.purge").length, 2);
}));

test("crash between commit and file deletion: rows are gone, the orphan sweep removes the files later", () => withStorage(async (storage, dir) => {
  const { store, ctx, exam, candidates } = seed(1);
  const asset = await addEvidence(store, storage, candidates[0].session.id);
  close(store, ctx, exam.id, Date.now() - 100 * DAY);
  const run = await runRetention(store, { storage, deleteFiles: async () => { throw new Error("process killed"); }, orphanGraceMs: 3600_000 });
  assert.match(run.error ?? "", /process killed/);
  assert.equal(store.media.has(asset), false, "row committed as deleted");
  assert.deepEqual(await readdir(dir), [asset + ".bin"], "file left behind");
  // A file young enough to belong to an upload in flight is kept.
  assert.equal(await sweepOrphans(store, storage, async (w) => w(), 3600_000), 0);
  // A referenced file is never swept, however old. (A purged session takes no new uploads, #150: the
  // referenced row is placed directly.)
  const kept = randomUUID();
  store.media.set(kept, { id: kept, orgId: exam.orgId, sessionId: "other-session", key: `${exam.orgId}/other-session/${kept}`, type: "image/jpeg",
    bytes: 5, sha256: createHash("sha256").update("other").digest("hex"), status: "verified", attempts: 0 });
  await storage.put(kept, Buffer.from("other"));
  const old = new Date(Date.now() - 2 * 3600_000);
  for (const name of await readdir(dir)) await utimes(path.join(dir, name), old, old);
  await writeFile(path.join(dir, `${kept}.bin.0123456789ab.tmp`), "partial");
  await utimes(path.join(dir, `${kept}.bin.0123456789ab.tmp`), old, old);
  assert.equal(await sweepOrphans(store, storage, async (w) => w(), 3600_000), 2, "orphan and stale temporary file");
  assert.deepEqual(await readdir(dir), [kept + ".bin"]);
}));

test("retention policy API: exam admin reads, step-up required to change, bounds validated, audited", async () => {
  const { store, headers, staff, orgId } = seed(1);
  const server = await serve(store);
  try {
    const read = await fetch(server.base + "/retention", { headers });
    assert.equal(read.status, 200);
    const view = await read.json();
    assert.deepEqual(view.policy, { flagged_evidence_days: 365, cleared_evidence_days: 90, audit_log_days: 2555, exam_override_min_days: 30, exam_override_max_days: 730 });
    assert.equal(view.fixed.live_views_stored, false);
    assert.equal(view.last_run, null);
    const put = (body: unknown) => fetch(server.base + "/retention", { method: "PUT", headers, body: JSON.stringify(body) });
    const good = { flagged_evidence_days: 400, cleared_evidence_days: 60, audit_log_days: 2555, exam_override_min_days: 30, exam_override_max_days: 730 };
    assert.equal((await put({ ...good, cleared_evidence_days: 500 })).status, 400);
    assert.equal((await put({ ...good, audit_log_days: 500 })).status, 400, "audit log never shorter than evidence");
    assert.equal((await put({ ...good, flagged_evidence_days: 5 })).status, 400);
    assert.equal((await put({ ...good, extra: 1 })).status, 400);
    const saved = await put(good);
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).policy.flagged_evidence_days, 400);
    assert.ok(store.audit.some((a) => a.action === "retention.policy_updated" && a.orgId === orgId));
    store.staffSessions.get(staff.id)!.stepUpUntil = 0;
    const stale = await put(good);
    assert.equal(stale.status, 403);
    assert.equal((await stale.json()).code, "STEP_UP_REQUIRED");
    // Reviewers have no privacy permissions.
    const reviewer = store.upsertUser("r@example.edu", "https://idp", "r", "R");
    store.memberships.set(`${orgId}:${reviewer.id}`, { orgId, userId: reviewer.id });
    store.roles.push({ orgId, userId: reviewer.id, role: "reviewer" });
    const rs = store.createStaffSession(orgId, reviewer.id);
    assert.equal((await fetch(server.base + "/retention", { headers: { cookie: `pp_session=${rs.raw}` } })).status, 403);
  } finally { await server.close(); }
});

test("retention preview is a dry run listing due and blocked sessions", async () => {
  const { store, ctx, exam, candidates, headers, userId } = seed(2);
  store.freezeLegalHold(candidates[1].session.id, userId);
  close(store, ctx, exam.id, Date.now() - 100 * DAY);
  const server = await serve(store);
  try {
    const response = await fetch(server.base + "/retention/preview?exam_id=" + exam.id, { headers });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.dry_run, true);
    assert.equal(body.totals.sessions, 1);
    assert.equal(body.blocked[0].blocked, "legal_hold");
    assert.equal(Object.keys(store.privacy.purged).length, 0, "nothing deleted");
  } finally { await server.close(); }
});

test("consent records: device credential, published notice hash, device kind enforced, audited", async () => {
  const { store, candidates } = seed(1);
  const { laptop, session } = candidates[0];
  const server = await serve(store);
  const camera = notices().notices.find((n) => n.id === "laptop.camera.v3")!;
  const phone = notices().notices.find((n) => n.id === "phone.snapshot.v1")!;
  const device = { authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id, "content-type": "application/json" };
  const post = (body: unknown, h: Record<string, string> = device) => fetch(`${server.base}/sessions/${session.id}/consent`, { method: "POST", headers: h, body: JSON.stringify(body) });
  try {
    const published = await (await fetch(server.base + "/consent/notices")).json();
    assert.equal(published.notices.find((n: { id: string }) => n.id === camera.id).sha256.en, noticeHash(camera.text.en));
    assert.equal((await post({ consents: [{ notice_id: camera.id, notice_sha256: noticeHash(camera.text.en), granted: true }] }, { "content-type": "application/json" })).status, 401);
    assert.equal((await post({ consents: [{ notice_id: camera.id, notice_sha256: "0".repeat(64), granted: true }] })).status, 409, "altered or stale notice text");
    assert.equal((await post({ consents: [{ notice_id: phone.id, notice_sha256: noticeHash(phone.text.en), granted: true }] })).status, 400, "phone notice from a laptop");
    assert.equal((await post({ consents: [{ notice_id: "laptop.camera.v9", notice_sha256: noticeHash(camera.text.en), granted: true }] })).status, 400);
    const ok = await post({ consents: [{ notice_id: camera.id, notice_sha256: noticeHash(camera.text.en), granted: true }] });
    assert.equal(ok.status, 201);
    const record = (await ok.json()).records[0];
    assert.equal(record.device_kind, "laptop");
    assert.deepEqual(record.capabilities, ["camera"]);
    assert.equal(record.notice_version, "v5");
    assert.ok(store.audit.some((a) => a.action === "consent.recorded"));
    // The phone uses the same endpoint with its own credential.
    const pairing = store.issuePairingToken(store.lookupStaff(store.createStaffSession(session.orgId, [...store.users.keys()][0]).raw)!, session.id);
    const paired = store.redeemPhonePairing(session.id, pairing.token);
    const phoneHeaders = { authorization: `Bearer ${paired.refresh_token}`, "x-device-credential-id": paired.device_credential_id, "content-type": "application/json" };
    const phoneOk = await post({ consents: [{ notice_id: phone.id, notice_sha256: noticeHash(phone.text.en), granted: false }] }, phoneHeaders);
    assert.equal(phoneOk.status, 201);
    assert.equal((await phoneOk.json()).records[0].granted, false);
  } finally { await server.close(); }
});

test("minors: exam start needs a recorded guardian consent reference (audited)", async () => {
  const store = new Store("minor-pepper");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "MINOR", "Minor", { camera: true, prechecks: false });
  const results = store.importRoster(ctx, exam.id, [{ student_external_id: "m1", display_name: "Minor", minor: true },
    { student_external_id: "m2", display_name: "Minor two", minor: true, guardian_consent_ref: "FORM-22" },
    { student_external_id: "m3", display_name: "Bad", minor: "yes" as unknown as boolean }]);
  assert.deepEqual(results.map((r) => r.ok), [true, true, false]);
  store.openExam(ctx, exam.id);
  const [first, second] = [...store.enrollments.values()];
  assert.equal(second.guardianConsentRef, "FORM-22");
  const sessionId = store.redeemEnrollment(store.issueToken(ctx, first.id).token, "fp").session_id;
  assert.throws(() => store.acceptCommand(ctx, sessionId, "EXAM_START", "k1", {}), (e: { code?: string }) => e.code === "GUARDIAN_CONSENT_REQUIRED");
  const server = await serve(store);
  const headers = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  try {
    assert.equal((await fetch(`${server.base}/enrollments/${first.id}/guardian-consent`, { method: "POST", headers, body: JSON.stringify({ guardian_consent_ref: "" }) })).status, 400);
    const recorded = await fetch(`${server.base}/enrollments/${first.id}/guardian-consent`, { method: "POST", headers, body: JSON.stringify({ guardian_consent_ref: "FORM-17" }) });
    assert.equal(recorded.status, 200);
  } finally { await server.close(); }
  const audit = store.audit.filter((a) => a.action === "guardian_consent.recorded");
  assert.equal(audit.length, 2);
  assert.doesNotMatch(JSON.stringify(audit), /FORM-17/, "the reference itself stays out of the audit log");
  const started = store.acceptCommand(ctx, sessionId, "EXAM_START", "k2", {});
  assert.equal(started.type, "EXAM_START");
});

test("candidate export: JSON timeline, consent, answers, flags, evidence hashes; images only on request; audited", () => withStorage(async (_storage, dir) => {
  const { store, headers, candidates, ctx, exam, staff } = seed(1);
  const { enrollment, session, laptop } = candidates[0];
  const server = await serve(store);
  // The export decrypts with the application's evidence key (set by createApp).
  const asset = await addEvidence(store, new EvidenceStorage(dir, store.keyring), session.id, Buffer.from("not really a jpeg"));
  store.recordServerEvent(session.id, "DISCONNECTED");
  const camera = notices().notices.find((n) => n.id === "laptop.camera.v3")!;
  try {
    await fetch(`${server.base}/sessions/${session.id}/consent`, { method: "POST", headers: { authorization: `Bearer ${laptop.refresh_token}`,
      "x-device-credential-id": laptop.device_credential_id, "content-type": "application/json" },
    body: JSON.stringify({ consents: [{ notice_id: camera.id, notice_sha256: noticeHash(camera.text.en), granted: true }] }) });
    const plain = await fetch(`${server.base}/enrollments/${enrollment.id}/export`, { method: "POST", headers, body: "{}" });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get("content-type"), "application/zip");
    const files = readZip(Buffer.from(await plain.arrayBuffer()));
    assert.deepEqual([...files.keys()].sort(), ["answers.json", "candidate.json", "clips.json", "consent.json", "devices.json", "events.json", "evidence.json",
      "exam_clock.json", "exam_page.json", "exam_window.json", "flags.json", "hints.json", "manifest.json", "marks.json", "phone_sensors.json",
      "prechecks.json", "result_releases.json", "result_withdrawals.json", "sessions.json", "warnings.json", "worker_baselines.json"]);
    const evidence = JSON.parse(files.get("evidence.json")!.toString());
    assert.equal(evidence[0].asset_id, asset);
    assert.equal(evidence[0].sha256, createHash("sha256").update("not really a jpeg").digest("hex"));
    assert.equal(evidence[0].included_in_export, false);
    assert.equal(JSON.parse(files.get("consent.json")!.toString())[0].notice_id, "laptop.camera.v3");
    assert.equal(JSON.parse(files.get("sessions.json")!.toString())[0].timeline[0].event_type, "DISCONNECTED");
    const manifest = JSON.parse(files.get("manifest.json")!.toString());
    for (const entry of manifest.files) assert.equal(createHash("sha256").update(files.get(entry.name)!).digest("hex"), entry.sha256);
    const withImages = readZip(Buffer.from(await (await fetch(`${server.base}/enrollments/${enrollment.id}/export`, { method: "POST", headers,
      body: JSON.stringify({ include_images: true }) })).arrayBuffer()));
    assert.equal(withImages.get(`evidence/${asset}.jpg`)!.toString(), "not really a jpeg");
    const exports = store.audit.filter((a) => a.action === "privacy.export");
    assert.equal(exports.length, 2);
    assert.deepEqual((exports[1].payload as { asset_ids_included: string[] }).asset_ids_included, [asset]);
    store.staffSessions.get(staff.id)!.stepUpUntil = 0;
    assert.equal((await fetch(`${server.base}/enrollments/${enrollment.id}/export`, { method: "POST", headers, body: "{}" })).status, 403);
    void ctx; void exam;
  } finally { await server.close(); }
}));

test("candidate erasure: preview then confirm within 10 minutes, single-use token, blocked by hold and appeal, audited", () => withStorage(async (storage, dir) => {
  const { store, headers, candidates, ctx, exam, userId, orgId } = seed(2);
  const [target, held] = candidates;
  const asset = await addEvidence(store, storage, target.session.id);
  await addEvidence(store, storage, held.session.id);
  store.freezeLegalHold(held.session.id, userId);
  const server = await serve(store);
  const preview = (id: string, body: unknown) => fetch(`${server.base}/enrollments/${id}/erasure/preview`, { method: "POST", headers, body: JSON.stringify(body) });
  const confirm = (id: string, token: string, h = headers) => fetch(`${server.base}/enrollments/${id}/erasure/confirm`, { method: "POST", headers: h, body: JSON.stringify({ token }) });
  try {
    // Retention has not ended while the exam is open; a verified request needs a reference.
    assert.equal((await (await preview(target.enrollment.id, { reason: "retention_expired" })).json()).code, "RETENTION_NOT_EXPIRED");
    assert.equal((await preview(target.enrollment.id, { reason: "verified_request" })).status, 400);
    assert.equal((await (await preview(held.enrollment.id, { reason: "verified_request", request_ref: "DPR-1" })).json()).code, "LEGAL_HOLD");
    const started = await preview(target.enrollment.id, { reason: "verified_request", request_ref: "DPR-2" });
    assert.equal(started.status, 200);
    const { token, summary, expires_at } = await started.json();
    assert.equal(summary.evidence_files, 1);
    assert.ok(Date.parse(expires_at) - Date.now() <= 10 * 60_000);
    assert.equal(store.enrollments.get(target.enrollment.id)!.displayName, "Asha Candidate 0", "preview changes nothing");
    // Another administrator cannot use this token.
    const other = store.upsertUser("a2@example.edu", "https://idp", "a2", "A2");
    store.memberships.set(`${orgId}:${other.id}`, { orgId, userId: other.id });
    store.roles.push({ orgId, userId: other.id, role: "exam_admin" });
    const os2 = store.createStaffSession(orgId, other.id); store.markStepUp(os2.raw);
    assert.equal((await confirm(target.enrollment.id, token, { cookie: `pp_session=${os2.raw}`, "x-csrf-token": os2.csrf, "content-type": "application/json" })).status, 403);
    const erased = await confirm(target.enrollment.id, token);
    assert.equal(erased.status, 200);
    assert.equal((await confirm(target.enrollment.id, token)).status, 403, "single use");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const enrollment = store.enrollments.get(target.enrollment.id)!;
    assert.equal(enrollment.displayName, "Erased candidate");
    assert.match(enrollment.studentExternalId, /^erased-/);
    assert.ok(enrollment.erasedAt);
    assert.equal(store.media.has(asset), false);
    assert.equal((await readdir(dir)).includes(asset + ".bin"), false, "file deleted after commit");
    const entry = store.audit.find((a) => a.action === "candidate.erased")!;
    assert.doesNotMatch(JSON.stringify(entry), /Asha|DPR-2/);
    assert.equal((entry.payload as { reason: string }).reason, "verified_request");

    // An expired confirmation is refused.
    const third = await preview(held.enrollment.id, { reason: "verified_request", request_ref: "x" });
    assert.equal(third.status, 409);
    store.legalHold.delete(held.session.id);
    const late = await (await preview(held.enrollment.id, { reason: "verified_request", request_ref: "DPR-3" })).json();
    for (const pending of Object.values(store.privacy.erasures)) pending.expires = Date.now() - 1;
    assert.equal((await confirm(held.enrollment.id, late.token)).status, 409);

    // An open appeal blocks erasure.
    const reviewerCtx = { ...ctx, permissions: new Set([...ctx.permissions, "review.annotate"]) };
    const finding = store.addFinding(reviewerCtx, held.session.id, "x");
    finding.status = "confirmed";
    store.appeal(finding.id, undefined, other.id);
    assert.equal((await (await preview(held.enrollment.id, { reason: "verified_request", request_ref: "DPR-4" })).json()).code, "OPEN_APPEAL");
    void exam;
  } finally { await server.close(); }
}));

test("access log: exam admins page the audit log by exam and action", async () => {
  const { store, headers, exam, candidates, ctx } = seed(2);
  for (let i = 0; i < 5; i++) store.auditAccess({ orgId: ctx.orgId, actorId: ctx.userId, action: "evidence.view", payload: { asset_id: "a" + i, session_id: candidates[0].session.id, exam_id: exam.id } });
  store.audit.push({ orgId: ctx.orgId, action: "evidence.view", payload: { asset_id: "other", exam_id: "00000000-0000-0000-0000-00000000dead" } });
  const server = await serve(store);
  try {
    const page = async (query: string) => (await fetch(`${server.base}/audit?${query}`, { headers })).json();
    const first = await page(`exam_id=${exam.id}&action=evidence.*&limit=3`);
    assert.equal(first.items.length, 3);
    assert.equal(first.items[0].payload.asset_id, "a4", "newest first");
    const second = await page(`exam_id=${exam.id}&action=evidence.*&limit=3&cursor=${first.next_cursor}`);
    assert.deepEqual(second.items.map((i: { payload: { asset_id: string } }) => i.payload.asset_id), ["a1", "a0"]);
    assert.equal(second.next_cursor, null);
    assert.equal((await fetch(`${server.base}/audit?limit=abc`, { headers })).status, 400);
  } finally { await server.close(); }
});
