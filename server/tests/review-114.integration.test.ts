import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";
import express from "express";
import pg from "pg";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { DurableStore, verifyAuditChain } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { closePool } from "../src/db/pool.js";
import { upsertCommand, upsertOrganization } from "../src/db/persist.js";
import { Keyring } from "../src/keyring.js";
import { LiveDesk } from "../src/live-desk.js";
import { approveCheck, checkRecord, completeCheck, redoCheck, startCheck, workerVerdict } from "../src/prechecks.js";
import { runRetention } from "../src/retention.js";
import { Store } from "../src/store.js";
import { readZip } from "../src/zip.js";
import { grantConsent } from "./helpers/consent.js";

const SECRET = "review-114-db-secret";

/**
 * #114 over PostgreSQL: erasure deletes precheck_step (and legacy precheck_result) rows of the
 * candidate only, the export lists every durable attempt, the approval note stays on the check, and
 * access-log retention stops before the oldest entry naming a session under legal hold.
 */
test("PostgreSQL (#114): pre-check erasure and export; audit retention respects legal hold", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  await runMigrations(url);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query("DELETE FROM control_checkpoint WHERE id = 1");
  const keyring = Keyring.fromSecret(SECRET, "review-114-pepper");
  const store = new Store("review-114-pepper", keyring);
  const durable = new DurableStore(store, url, keyring);
  t.after(async () => {
    await durable.close().catch(() => undefined);
    await admin.query("DELETE FROM control_checkpoint WHERE id = 1").catch(() => undefined);
    await admin.end();
    await closePool();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousDatabaseUrl;
  });
  await durable.initialize();
  const live = new LiveDesk(store);
  const app = express();
  app.use(express.json());
  app.use(durable.middleware());
  app.use(createApp(loadConfig({ NODE_ENV: "test", SESSION_SECRET: SECRET } as NodeJS.ProcessEnv), store, live,
    { mutate: (work) => durable.run(work), inspect: (work) => durable.read(work) }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1`;

  const seeded = await durable.run(async () => {
    const org = store.createOrg("Review 114", "r114-" + randomUUID().slice(0, 8));
    await upsertOrganization(org);
    const user = store.upsertUser(`admin-${org.id}@example.edu`, "https://idp.example.edu", "adm-" + org.id, "Admin");
    store.memberships.set(`${org.id}:${user.id}`, { orgId: org.id, userId: user.id });
    store.roles.push({ orgId: org.id, userId: user.id, role: "exam_admin" });
    const staff = store.createStaffSession(org.id, user.id);
    store.markStepUp(staff.raw);
    const ctx = store.lookupStaff(staff.raw)!;
    const exam = store.createExam(ctx, "R114DB", "Review 114 DB", { camera: true, phone_evidence: true, prechecks: { required: ["desk_sweep", "room_scan"] } });
    store.importRoster(ctx, exam.id, [{ student_external_id: "t-1", display_name: "Target Candidate" }, { student_external_id: "h-1", display_name: "Held Candidate" }]);
    store.openExam(ctx, exam.id);
    const [target, held] = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
      const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
      // #123: the phone checks need the phone's live-video answer.
      const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
      grantConsent(store, laptop.session_id, phone.device_credential_id);
      return { enrollment, session: store.sessions.get(laptop.session_id)! };
    });
    // Target: a staff-reviewed desk sweep with device notes and an approval note; a failed, redone room scan.
    startCheck(store, target.session, "desk_sweep", "phone");
    completeCheck(store, target.session, "desk_sweep", "phone", { notes: "lamp on desk" }, undefined);
    approveCheck(store, ctx, target.session, "desk_sweep", "Watched the desk on the live view");
    startCheck(store, target.session, "room_scan", "phone");
    completeCheck(store, target.session, "room_scan", "phone", {}, undefined);
    const scan = checkRecord(target.session, "room_scan");
    workerVerdict(store, exam.id, { session_id: target.session.id, step: "room_scan", verdict: "fail", reasons: ["coverage_low"],
      detector_version: "prechecks@1", attempt: scan.attempt, started_at: scan.startedAt! });
    redoCheck(store, ctx, target.session, "room_scan", "Turn slowly, Target.");
    startCheck(store, held.session, "desk_sweep", "phone");
    completeCheck(store, held.session, "desk_sweep", "phone", { notes: "held notes" }, undefined);
    for (const c of [target, held]) { c.session.desired = "ENDED"; c.session.observed = "ENDED"; }
    await store.awaitDurable();
    return { org, staff, ctx, exam, target, held };
  });
  const { org, staff, target, held } = seeded;
  const headers = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const legacy = async (sessionId: string) => admin.query("INSERT INTO precheck_result (id, session_id, body) VALUES ($1, $2, '{}'::jsonb)", [randomUUID(), sessionId]);
  await legacy(target.session.id);
  await legacy(held.session.id);
  const stepRows = async (sessionId: string) => (await admin.query("SELECT step, attempt, notes, staff_note, message FROM precheck_step WHERE session_id = $1 ORDER BY step, attempt", [sessionId])).rows;
  const legacyRows = async (sessionId: string) => (await admin.query("SELECT count(*)::int AS n FROM precheck_result WHERE session_id = $1", [sessionId])).rows[0].n;
  assert.deepEqual((await stepRows(target.session.id)).map((r) => [r.step, r.attempt]), [["desk_sweep", 1], ["room_scan", 1], ["room_scan", 2]]);
  assert.equal((await stepRows(target.session.id))[0].staff_note, "Watched the desk on the live view");

  // No staff free text in the durable audit log (finding 7).
  const auditText = JSON.stringify((await admin.query("SELECT payload FROM audit_action WHERE org_id = $1", [org.id])).rows);
  assert.doesNotMatch(auditText, /Watched the desk|Turn slowly/);

  // #129: warnings sent to each candidate. Settled commands leave memory after a while; the export
  // then reads the durable command rows.
  for (const [c, message] of [[target, "Target: please face the camera."], [held, "Held: not for the target's export."]] as const) {
    await upsertCommand({ id: randomUUID(), sessionId: c.session.id, type: "WARN", idempotencyKey: "r114-warn", status: "acked", orgId: org.id, body: { message } });
  }
  // Export (finding 1): every durable attempt, outside the write queue, audited durably (finding 4).
  const exported =await fetch(`${base}/enrollments/${target.enrollment.id}/export`, { method: "POST", headers, body: "{}" });
  assert.equal(exported.status, 200, await exported.clone().text());
  const files = readZip(Buffer.from(await exported.arrayBuffer()));
  const checks = JSON.parse(files.get("prechecks.json")!.toString());
  assert.deepEqual(checks.map((c: { step: string; attempt: number }) => [c.step, c.attempt]), [["desk_sweep", 1], ["room_scan", 1], ["room_scan", 2]]);
  assert.equal(checks[0].notes, "lamp on desk");
  assert.equal(checks[0].staff_note, "Watched the desk on the live view");
  assert.deepEqual(checks[1].reasons, ["coverage_low"]);
  assert.ok(!files.get("prechecks.json")!.toString().includes("held notes"));
  const warnings = JSON.parse(files.get("warnings.json")!.toString());
  assert.deepEqual(warnings.map((w: { message: string; session_id: string }) => [w.session_id, w.message]), [[target.session.id, "Target: please face the camera."]]);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM audit_action WHERE org_id = $1 AND action = 'privacy.export'", [org.id])).rows[0].n, 1);

  // Erasure (finding 1): precheck_step and legacy precheck_result rows of this candidate only.
  const started = await (await fetch(`${base}/enrollments/${target.enrollment.id}/erasure/preview`, { method: "POST", headers,
    body: JSON.stringify({ reason: "verified_request", request_ref: "DPR-114" }) })).json();
  assert.ok(started.token, JSON.stringify(started));
  const erased = await fetch(`${base}/enrollments/${target.enrollment.id}/erasure/confirm`, { method: "POST", headers, body: JSON.stringify({ token: started.token }) });
  assert.equal(erased.status, 200, await erased.clone().text());
  const counts = (await erased.json()).counts;
  assert.equal(counts.prechecks, 3);
  assert.equal(counts.precheck_results, 1);
  assert.deepEqual(await stepRows(target.session.id), []);
  assert.equal(await legacyRows(target.session.id), 0);
  assert.equal((await stepRows(held.session.id)).length, 1, "other candidates keep their checks");
  assert.equal(await legacyRows(held.session.id), 1);

  // Audit retention (finding 6): hold the other candidate, age the whole log past the policy.
  await durable.run(() => store.freezeLegalHold(held.session.id, seeded.ctx.userId));
  await admin.query("BEGIN");
  await admin.query("SELECT set_config('app.retention_job', '1', true)");
  await admin.query("UPDATE audit_action SET created_at = now() - interval '4000 days' WHERE org_id = $1", [org.id]);
  await admin.query("COMMIT");
  const legacyAudit = async (payload: unknown) => (await admin.query(`INSERT INTO audit_action (org_id, action, payload, created_at)
    VALUES ($1, 'legacy.row', $2::jsonb, now() - interval '4000 days') RETURNING id`, [org.id, JSON.stringify(payload)])).rows[0].id;
  const keptLegacy = await legacyAudit({ session_id: held.session.id });
  const droppedLegacy = await legacyAudit({ note: "unrelated" });
  const heldRef = `(payload->>'session_id' = $2 OR payload->>'sessionId' = $2 OR payload->'session_ids' ? $2 OR payload->>'enrollment_id' = $3)`;
  const oldestHeld = Number((await admin.query(`SELECT min(chain_seq) AS seq FROM audit_action WHERE org_id = $1 AND chain_seq IS NOT NULL AND ${heldRef}`,
    [org.id, held.session.id, held.enrollment.id])).rows[0].seq);
  const firstSeq = Number((await admin.query("SELECT min(chain_seq) AS seq FROM audit_action WHERE org_id = $1 AND chain_seq IS NOT NULL", [org.id])).rows[0].seq);
  assert.ok(oldestHeld > firstSeq, "some older entries are prunable");
  await durable.run(() => { store.privacy.lastRunAt = undefined; });
  const run = await runRetention(store, { mutate: (w) => durable.run(w), inspect: (w) => durable.read(w) });
  assert.equal(run.error, undefined);
  assert.ok(run.audit_rows >= 1);
  const remaining = Number((await admin.query("SELECT min(chain_seq) AS seq FROM audit_action WHERE org_id = $1 AND chain_seq IS NOT NULL", [org.id])).rows[0].seq);
  assert.equal(remaining, oldestHeld, "the chain is pruned only up to the oldest entry naming a held session");
  const heldLeft = (await admin.query(`SELECT count(*)::int AS n FROM audit_action WHERE org_id = $1 AND ${heldRef}`, [org.id, held.session.id, held.enrollment.id])).rows[0].n;
  assert.ok(heldLeft >= 2, "entries naming the held session are kept");
  const ids = (await admin.query("SELECT id FROM audit_action WHERE id = ANY($1::bigint[])", [[keptLegacy, droppedLegacy]])).rows.map((r) => String(r.id));
  assert.deepEqual(ids, [String(keptLegacy)], "legacy rows naming a held session are kept, others pruned");
  const chain = await verifyAuditChain(admin, org.id);
  assert.equal(chain.ok, true, JSON.stringify(chain));
  assert.equal(chain.ok && chain.prunedThrough, oldestHeld - 1);
});
