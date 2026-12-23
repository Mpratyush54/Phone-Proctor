import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import pg from "pg";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { noticeHash, notices } from "../src/consent.js";
import { DurableStore, openState, verifyAuditChain } from "../src/db/checkpoint.js";
import { openRow } from "../src/db/incremental.js";
import { runMigrations } from "../src/db/migrate.js";
import { closePool } from "../src/db/pool.js";
import { insertAiFinding, upsertOrganization, upsertTriageItem } from "../src/db/persist.js";
import { EvidenceStorage } from "../src/evidence.js";
import { Keyring } from "../src/keyring.js";
import { LiveDesk } from "../src/live-desk.js";
import { runRetention } from "../src/retention.js";
import { Store } from "../src/store.js";

const SECRET = "privacy-db-secret";
const DAY = 86_400_000;

test("PostgreSQL: retention job, consent records, erasure and the access log", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousEvidence = process.env.EVIDENCE_DIR;
  process.env.DATABASE_URL = url;
  await runMigrations(url);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-privacy-db-"));
  process.env.EVIDENCE_DIR = dir;
  await admin.query("DELETE FROM control_checkpoint WHERE id = 1");
  const keyring = Keyring.fromSecret(SECRET, "privacy-pepper");
  const store = new Store("privacy-pepper", keyring);
  const durable = new DurableStore(store, url, keyring);
  t.after(async () => {
    await durable.close().catch(() => undefined);
    await admin.query("DELETE FROM control_checkpoint WHERE id = 1").catch(() => undefined);
    await admin.end();
    await closePool();
    await rm(dir, { recursive: true, force: true });
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousEvidence === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previousEvidence;
  });
  await durable.initialize();
  const live = new LiveDesk(store);
  const app = express();
  app.use(express.json());
  app.use(durable.middleware());
  app.use(createApp(loadConfig({ NODE_ENV: "test", SESSION_SECRET: SECRET } as NodeJS.ProcessEnv), store, live, { mutate: (work) => durable.run(work) }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const storage = new EvidenceStorage(dir, store.keyring);

  // A fresh organisation, so other suites' audit chains in the same database do not matter.
  const seeded = await durable.run(async () => {
    const org = store.createOrg("Privacy DB", "privacy-db-" + randomUUID().slice(0, 8));
    await upsertOrganization(org);
    const user = store.upsertUser(`admin-${org.id}@example.edu`, "https://idp.example.edu", "adm-" + org.id, "Admin");
    store.memberships.set(`${org.id}:${user.id}`, { orgId: org.id, userId: user.id });
    store.roles.push({ orgId: org.id, userId: user.id, role: "exam_admin" });
    const staff = store.createStaffSession(org.id, user.id);
    store.markStepUp(staff.raw);
    const ctx = store.lookupStaff(staff.raw)!;
    const exam = store.createExam(ctx, "PDB", "Privacy DB", { camera: true });
    store.importRoster(ctx, exam.id, [{ student_external_id: "db-1", display_name: "Ravi Example" }, { student_external_id: "db-2", display_name: "Meera Example" }]);
    store.openExam(ctx, exam.id);
    const candidates = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
      const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
      return { enrollment, laptop, session: store.sessions.get(laptop.session_id)! };
    });
    return { org, user, staff, ctx, exam, candidates };
  });
  const { org, staff, ctx, exam, candidates } = seeded;
  const headers = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const [first, second] = candidates;

  // Consent from the laptop lands in consent_record (append-only).
  const camera = notices().notices.find((n) => n.id === "laptop.camera.v3")!;
  const consent = await fetch(`${base}/sessions/${first.session.id}/consent`, { method: "POST", headers: { authorization: `Bearer ${first.laptop.refresh_token}`,
    "x-device-credential-id": first.laptop.device_credential_id, "content-type": "application/json" },
  body: JSON.stringify({ consents: [{ notice_id: camera.id, notice_sha256: noticeHash(camera.text.en), granted: true }] }) });
  assert.equal(consent.status, 201);
  const consentRows = (await admin.query("SELECT org_id, session_id, body FROM consent_record WHERE enrollment_id = $1", [first.enrollment.id])).rows;
  assert.equal(consentRows.length, 1);
  assert.equal(consentRows[0].org_id, org.id);
  assert.equal(consentRows[0].body.notice_sha256, noticeHash(camera.text.en));
  await assert.rejects(admin.query("DELETE FROM consent_record WHERE enrollment_id = $1", [first.enrollment.id]), /append-only/);

  // Evidence, AI findings and queue items for both candidates.
  const assets: string[] = [];
  // Laptop events, the first candidate's at the front of the log (#129: an erased front must not stay in a chunk row).
  const marker = "ERASE-ME-" + randomUUID();
  await durable.run(() => {
    for (const [i, c] of candidates.entries()) {
      for (let seq = 1; seq <= 3; seq++) {
        store.events.push({ sessionId: c.session.id, seq, batchId: "b-" + c.session.id, hash: "h" + seq, orgId: org.id,
          payload: { event_type: "FOCUS_LOST", note: i === 0 ? marker : "kept" } });
      }
    }
  });
  /** Every control_state row, opened (what a dump of the table reveals to someone holding the checkpoint key). */
  const stateRows = async () => (await admin.query("SELECT collection, key, body FROM control_state")).rows
    .map((r: { collection: string; key: string; body: string }) => openRow(keyring, r.collection, r.key, r.body).json);
  assert.ok((await stateRows()).some((json) => json.includes(marker)), "precondition: the events are checkpointed");
  await durable.run(async () => {
    for (const c of candidates) {
      const bytes = Buffer.from("evidence-" + c.session.id);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const receipt = store.presignUpload(c.session.id, "image/jpeg", bytes.length, hash, "snapshot");
      await storage.put(receipt.asset_id, bytes);
      store.verifyMedia(receipt.asset_id, true, hash, true);
      assets.push(receipt.asset_id);
      for (const key of ["f1", "f2"]) {
        await insertAiFinding({ id: randomUUID(), orgId: org.id, examId: exam.id, sessionId: c.session.id, findingKey: key, episodeId: key, type: "FACE_ABSENT",
          phase: "instant", confidence: 0.8, startedAt: Date.now(), evidence: [], detector: "test", detectorVersion: "1", receivedAt: Date.now() });
      }
      const item = { id: randomUUID(), orgId: org.id, examId: exam.id, sessionId: c.session.id, kind: "spot_check" as const, severity: "low" as const,
        reason: "spot", types: [], episodeIds: [], evidence: [], riskAtCreation: 0, status: "resolved" as const, createdAt: 1, updatedAt: 1, action: "dismiss" as const };
      store.triageItems.set(item.id, item);
      await upsertTriageItem(item);
    }
    for (const c of candidates) { c.session.desired = "ENDED"; c.session.observed = "ENDED"; }
    store.closeExam(ctx, exam.id);
    store.exams.get(exam.id)!.closedAt = Date.now() - 100 * DAY;
  });
  await assert.rejects(admin.query("DELETE FROM ai_finding WHERE session_id = $1", [first.session.id]), /append-only/);
  const aiCount = async (sessionId: string) => (await admin.query("SELECT count(*)::int AS n FROM ai_finding WHERE session_id = $1", [sessionId])).rows[0].n;
  const triageCount = async (sessionId: string) => (await admin.query("SELECT count(*)::int AS n FROM triage_item WHERE session_id = $1", [sessionId])).rows[0].n;
  assert.equal(await aiCount(first.session.id), 2);

  // Dry run over HTTP changes nothing.
  const preview = await (await fetch(`${base}/retention/preview?exam_id=${exam.id}`, { headers })).json();
  assert.equal(preview.totals.sessions, 2);
  assert.equal(preview.totals.media_assets, 2);

  // Crash before commit: everything rolls back, including the in-memory state and the files.
  const purgeAudit = async () => (await admin.query("SELECT payload FROM audit_action WHERE org_id = $1 AND action = 'retention.purge' ORDER BY id", [org.id])).rows;
  const crashed = await runRetention(store, { mutate: (w) => durable.run(w), inspect: (w) => durable.read(w), storage,
    beforeCommit: () => { throw new Error("power lost before commit"); } });
  assert.match(crashed.error ?? "", /power lost/);
  assert.equal(store.media.size >= 2, true);
  assert.ok(assets.every((id) => store.media.has(id)));
  assert.equal(await aiCount(first.session.id), 2);
  assert.equal(await triageCount(first.session.id), 1);
  assert.equal((await purgeAudit()).length, 0);
  assert.equal((await readdir(dir)).length, 2);

  // Hold the second candidate, then run for real: one batch, one chained audit entry.
  await durable.run(() => store.freezeLegalHold(second.session.id, ctx.userId));
  const run = await runRetention(store, { mutate: (w) => durable.run(w), inspect: (w) => durable.read(w), storage });
  assert.equal(run.error, undefined);
  assert.equal(run.sessions, 1);
  assert.equal(run.blocked.legal_hold, 1);
  assert.equal(run.files_deleted, 1);
  assert.equal(await aiCount(first.session.id), 0);
  assert.equal(await triageCount(first.session.id), 0);
  assert.equal(await aiCount(second.session.id), 2, "held session untouched");
  const entries = await purgeAudit();
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].payload.session_ids, [first.session.id]);
  assert.equal(entries[0].payload.counts.ai_findings, 2);
  assert.equal(entries[0].payload.counts.triage_items, 1);
  assert.deepEqual(entries[0].payload.asset_ids, [assets[0]]);
  assert.doesNotMatch(JSON.stringify(entries), /Ravi|Meera|\bdb-1\b/);
  assert.deepEqual(await readdir(dir), [assets[1] + ".bin"]);
  assert.ok(!(await stateRows()).some((json) => json.includes(marker)), "#129: a purged session's events are in no control_state row");
  assert.equal((await verifyAuditChain(admin, org.id)).ok, true);
  // The run survives a restart of the checkpoint (idempotent after recovery).
  const rerun = await runRetention(store, { mutate: (w) => durable.run(w), inspect: (w) => durable.read(w), storage });
  assert.equal(rerun.sessions, 0);

  // Access log over PostgreSQL: keyset paging, newest first, filtered by exam.
  const page1 = await (await fetch(`${base}/audit?exam_id=${exam.id}&limit=2`, { headers })).json();
  assert.equal(page1.items.length, 2);
  const page2 = await (await fetch(`${base}/audit?exam_id=${exam.id}&limit=2&cursor=${page1.next_cursor}`, { headers })).json();
  assert.ok(Number(page2.items[0].id) < Number(page1.items[1].id));
  const purges = await (await fetch(`${base}/audit?action=retention.purge`, { headers })).json();
  assert.equal(purges.items.length, 1);

  // Erasure of the first candidate removes durable personal rows and anonymises the roster row.
  const started = await (await fetch(`${base}/enrollments/${first.enrollment.id}/erasure/preview`, { method: "POST", headers,
    body: JSON.stringify({ reason: "retention_expired" }) })).json();
  assert.ok(started.token, JSON.stringify(started));
  const erased = await fetch(`${base}/enrollments/${first.enrollment.id}/erasure/confirm`, { method: "POST", headers, body: JSON.stringify({ token: started.token }) });
  assert.equal(erased.status, 200, await erased.clone().text());
  const row = (await admin.query("SELECT display_name, student_external_id FROM enrollment WHERE id = $1", [first.enrollment.id])).rows[0];
  assert.equal(row.display_name, "Erased candidate");
  assert.match(row.student_external_id, /^erased-/);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM consent_record WHERE enrollment_id = $1", [first.enrollment.id])).rows[0].n, 0);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM audit_action WHERE org_id = $1 AND action = 'candidate.erased'", [org.id])).rows[0].n, 1);
  // #129: once the erasure commits, no checkpoint row (nor the manifest) holds the candidate's data.
  const afterErasure = await stateRows();
  assert.ok(!afterErasure.some((json) => json.includes(marker) || json.includes("Ravi Example") || json.includes('"db-1"')),
    "erased personal data is still in a control_state row");
  const manifest = openState((await admin.query("SELECT body FROM control_checkpoint WHERE id = 1")).rows[0].body as string, keyring);
  assert.doesNotMatch(JSON.stringify(manifest), /Ravi|db-1|ERASE-ME/);
  assert.equal((manifest as { $format?: string }).$format, "pp-incremental-1", "the legacy whole-store body was replaced by the manifest");

  // Access-log retention: entries older than the policy are pruned; the chain still verifies from its anchor.
  await admin.query("BEGIN");
  await admin.query("SELECT set_config('app.retention_job', '1', true)");
  const oldest = (await admin.query("SELECT chain_seq FROM audit_action WHERE org_id = $1 AND chain_seq IS NOT NULL ORDER BY chain_seq LIMIT 3", [org.id])).rows;
  await admin.query("UPDATE audit_action SET created_at = now() - interval '4000 days' WHERE org_id = $1 AND chain_seq <= $2", [org.id, oldest[2].chain_seq]);
  await admin.query("COMMIT");
  await durable.run(() => { store.privacy.lastRunAt = undefined; });
  const pruned = await runRetention(store, { mutate: (w) => durable.run(w), inspect: (w) => durable.read(w), storage });
  assert.equal(pruned.audit_rows, 3);
  const chain = await verifyAuditChain(admin, org.id);
  assert.equal(chain.ok, true, JSON.stringify(chain));
  assert.equal(chain.ok && chain.prunedThrough, Number(oldest[2].chain_seq));
  const anchor = (await admin.query("SELECT payload FROM audit_action WHERE org_id = $1 AND action = 'retention.audit_pruned'", [org.id])).rows[0].payload;
  assert.equal(anchor.deleted, 3);
  // Tampering with the anchor is still detected.
  await admin.query("BEGIN");
  await admin.query("SELECT set_config('app.retention_job', '1', true)");
  await admin.query(`UPDATE audit_action SET payload = jsonb_set(payload, '{anchor_hash}', '"${"0".repeat(64)}"') WHERE org_id = $1 AND action = 'retention.audit_pruned'`, [org.id]);
  await admin.query("COMMIT");
  assert.equal((await verifyAuditChain(admin, org.id)).ok, false);
});
