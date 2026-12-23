import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { evidenceServices } from "../src/evidence.ts";
import { grantRevoked, grantsDue, processRevocations, type RoomService } from "../src/media-revoke.ts";
import { Store } from "../src/store.ts";
import { mintWorkerCredential } from "../src/triage.ts";
import { fixture, serve, submitted } from "./helpers/security-116.ts";

/** Regression tests for the round-2 security judge's findings (#122). */

const LIVEKIT = { LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "test-livekit-secret-that-is-long-enough-000" };
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());

// ---------------------------------------------------------------- 1. results detail and the secret paper

/** A paper with a choice and a written question; the candidate answered both. */
function paperWithChoice(f: ReturnType<typeof fixture>) {
  submitted(f.store, f.exam.id, f.enrollment.id, f.sessionId);
  f.store.assessments.set(f.exam.id, { durationMinutes: 30, instructions: "", restrictClipboard: false, version: 1, questions: [
    { type: "choice", prompt: "SECRET CHOICE PROMPT", options: ["SECRET OPTION A", "SECRET OPTION B"], correct: 1, points: 2 },
    { type: "written", prompt: "SECRET PROMPT", rubric: "SECRET RUBRIC", points: 5 },
  ] } as never);
  const attempt = f.store.examAttempts.get(f.enrollment.id)!;
  attempt.answers = { 0: "1", 1: "my written answer" };
}

test("#122-1: results detail hides prompts, rubric, options and correctness while the exam is open", async () => {
  const f = fixture({ camera: true });
  paperWithChoice(f);
  const reviewer = f.staff("rev", ["reviewer"], ["reviewer"]);
  const { call, close } = await serve(f.store);
  try {
    const r = await call(reviewer, "GET", `/api/v1/exams/${f.exam.id}/results/${f.enrollment.id}`);
    assert.equal(r.status, 200);
    assert.equal(f.store.exams.get(f.exam.id)!.status, "OPEN");
    assert.equal(r.json.prompts_visible, false);
    const text = JSON.stringify(r.json);
    for (const secret of ["SECRET CHOICE PROMPT", "SECRET OPTION", "SECRET PROMPT", "SECRET RUBRIC"]) assert.ok(!text.includes(secret), `${secret} leaked: ${text}`);
    const [choice, written] = r.json.answers;
    assert.deepEqual(Object.keys(choice).sort(), ["index", "max", "points", "type"]);
    assert.equal(choice.points, 2, "points stay visible");
    assert.equal(written.answer, "my written answer", "markers still see the written answer");
    assert.equal(written.max, 5);
    assert.equal(written.prompt, undefined);
    assert.equal(written.rubric, undefined);
    assert.equal(written.mark, null);
    // Marking still works without the prompt.
    const mark = await call(reviewer, "PUT", `/api/v1/exams/${f.exam.id}/results/${f.enrollment.id}/marks/1`, { points: 3, version: 0 });
    assert.equal(mark.status, 200);
  } finally { await close(); }
});

test("#122-1: paper.read with a recent step-up, or a closed exam, shows the full paper", async () => {
  const f = fixture({ camera: true });
  paperWithChoice(f);
  const { call, close } = await serve(f.store);
  try {
    // exam_admin has paper.read, but without a recent step-up the paper stays hidden.
    const stale = await call(f.admin, "GET", `/api/v1/exams/${f.exam.id}/results/${f.enrollment.id}`);
    assert.equal(stale.json.prompts_visible, false);
    assert.equal(stale.json.answers[0].answer, undefined);
    f.store.markStepUp(f.admin.raw);
    const full = await call(f.admin, "GET", `/api/v1/exams/${f.exam.id}/results/${f.enrollment.id}`);
    assert.equal(full.json.prompts_visible, true);
    assert.deepEqual(full.json.answers[0], { index: 0, type: "choice", prompt: "SECRET CHOICE PROMPT", max: 2, answer: "SECRET OPTION B", correct: true, points: 2 });
    assert.equal(full.json.answers[1].rubric, "SECRET RUBRIC");

    const reviewer = f.staff("rev", ["reviewer"], ["reviewer"]);
    f.store.exams.get(f.exam.id)!.status = "CLOSED";
    const closed = await call(reviewer, "GET", `/api/v1/exams/${f.exam.id}/results/${f.enrollment.id}`);
    assert.equal(closed.json.prompts_visible, true);
    assert.equal(closed.json.answers[1].prompt, "SECRET PROMPT");
    assert.equal(closed.json.answers[0].correct, true);
  } finally { await close(); }
});

// ---------------------------------------------------------------- 2. worker credential revocation evicts the LiveKit subscriber

function liveExam() {
  return fixture({ camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
}

test("#122-2: revoking a worker credential queues the eviction of its hidden LiveKit subscriber at once", async () => {
  const f = liveExam();
  const { call, close } = await serve(f.store, LIVEKIT);
  try {
    const leaked = mintWorkerCredential(f.store, f.exam);
    const tok = await call({ authorization: `Bearer ${leaked.credential}` }, "POST", `/api/v1/exams/${f.exam.id}/media/worker-token`);
    assert.equal(tok.status, 200);
    const claims = claimsOf(tok.json.token);
    assert.equal(claims.video.hidden, true);
    assert.ok(claims.exp - claims.iat <= 120, `worker media token lives ${claims.exp - claims.iat} s`);
    const grant = [...f.store.mediaGrants.values()].find((g) => g.kind === "worker")!;
    assert.equal(grant.credentialId, leaked.claims.id);
    assert.equal(grant.chain, leaked.claims.chain);

    f.store.markStepUp(f.admin.raw);
    const rev = await call(f.admin, "POST", `/api/v1/exams/${f.exam.id}/worker-credentials/revoke`, {});
    assert.equal(rev.status, 200);
    assert.equal(rev.json.revoked.length, 1);
    // Queued by the revoke itself, not left for a later worker tick.
    const queued = [...f.store.mediaRevocations.values()];
    assert.equal(queued.length, 1);
    assert.equal(queued[0].identity, tok.json.identity);
    assert.equal(queued[0].reason, "worker_credential_revoked");
    assert.equal(f.store.mediaGrants.size, 0);
    assert.equal(grantsDue(f.store), false);

    // The existing RoomService path removes it.
    const calls: string[] = [];
    const service: RoomService = {
      updateParticipant: async (_room, identity) => { calls.push(`update ${identity}`); return { ok: true }; },
      removeParticipant: async (_room, identity) => { calls.push(`remove ${identity}`); return { ok: true }; },
    };
    assert.deepEqual(await processRevocations(f.store, service), { removed: 1, failed: 0 });
    assert.deepEqual(calls, [`update ${tok.json.identity}`, `remove ${tok.json.identity}`]);
  } finally { await close(); }
});

test("#122-2: a worker grant holds across credential refreshes and ends with its chain", () => {
  const f = liveExam();
  const first = mintWorkerCredential(f.store, f.exam);
  const grant = { room: "r", identity: "ai-worker:1", examId: f.exam.id, orgId: f.exam.orgId, kind: "worker" as const, issuedAt: Date.now(),
    credentialId: first.claims.id, chain: first.claims.chain! };
  assert.equal(grantRevoked(f.store, grant), undefined);
  // A refresh continues the chain: the first credential may expire while the worker stays connected.
  const later = Date.now() + 25 * 60_000;
  const refreshed = mintWorkerCredential(f.store, f.exam, later, { rootMs: first.claims.root! * 1000, chain: first.claims.chain });
  f.store.workerCredentials.get(first.claims.id)!.exp = Math.floor(Date.now() / 1000) - 1;
  assert.equal(grantRevoked(f.store, grant), undefined, "a live credential of the same chain keeps the grant");
  // The chain's last credential expires: the grant ends.
  f.store.workerCredentials.get(refreshed.claims.id)!.exp = Math.floor(Date.now() / 1000) - 1;
  assert.equal(grantRevoked(f.store, grant), "worker_credential_revoked");
  // Pruned records count as expired too.
  f.store.workerCredentials.clear();
  assert.equal(grantRevoked(f.store, grant), "worker_credential_revoked");
  // Revoking the grant's own credential ends it even while another chain lives.
  mintWorkerCredential(f.store, f.exam); // another live chain of the exam
  const own = mintWorkerCredential(f.store, f.exam);
  const ownGrant = { ...grant, credentialId: own.claims.id, chain: own.claims.chain! };
  assert.equal(grantRevoked(f.store, ownGrant), undefined);
  f.store.workerCredentials.get(own.claims.id)!.revokedAt = Date.now();
  assert.equal(grantRevoked(f.store, ownGrant), "worker_credential_revoked");
  // ...even when a later credential of its chain is (somehow) still unrevoked.
  const next = mintWorkerCredential(f.store, f.exam, Date.now(), { rootMs: own.claims.root! * 1000, chain: own.claims.chain });
  assert.equal(next.claims.chain, own.claims.chain);
  assert.equal(grantRevoked(f.store, ownGrant), "worker_credential_revoked");
  assert.equal(grantRevoked(f.store, { ...ownGrant, credentialId: next.claims.id }), undefined);
  // A closed exam still wins.
  f.store.exams.get(f.exam.id)!.status = "CLOSED";
  assert.equal(grantRevoked(f.store, ownGrant), "exam_closed");
});

test("#122-2: revoking one chain leaves the subscriber of another chain connected", async () => {
  const f = liveExam();
  const { call, close } = await serve(f.store, LIVEKIT);
  try {
    const a = mintWorkerCredential(f.store, f.exam);
    const b = mintWorkerCredential(f.store, f.exam);
    const ta = await call({ authorization: `Bearer ${a.credential}` }, "POST", `/api/v1/exams/${f.exam.id}/media/worker-token`);
    const tb = await call({ authorization: `Bearer ${b.credential}` }, "POST", `/api/v1/exams/${f.exam.id}/media/worker-token`);
    f.store.markStepUp(f.admin.raw);
    const rev = await call(f.admin, "POST", `/api/v1/exams/${f.exam.id}/worker-credentials/revoke`, { credential_id: a.claims.id });
    assert.deepEqual(rev.json.revoked, [a.claims.id]);
    assert.deepEqual([...f.store.mediaRevocations.values()].map((row) => row.identity), [ta.json.identity]);
    assert.deepEqual([...f.store.mediaGrants.values()].map((g) => g.identity), [tb.json.identity]);
  } finally { await close(); }
});

// ---------------------------------------------------------------- 3. read-path audit rows wait in the deferred inbox

test("#122-3: the worker's check-still read is audited through the deferred inbox", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pp-122-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = directory;
  const f = fixture({ camera: true, phone_evidence: true });
  const { call, close } = await serve(f.store);
  try {
    const assetId = randomUUID();
    await evidenceServices(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), f.store).storage!.put(assetId, Buffer.from("jpeg-bytes"));
    const session = f.store.sessions.get(f.sessionId)! as unknown as { checks: Record<string, unknown> };
    session.checks = { id_face: { state: "submitted", attempt: 1, updatedAt: Date.now(), stillAssetId: assetId } };
    const { credential } = mintWorkerCredential(f.store, f.exam);
    // As under the durable store: a row written outside a write transaction must wait for the next one.
    f.store.deferReadAudit = true;
    const before = f.store.audit.length;
    const got = await call({ authorization: `Bearer ${credential}` }, "GET", `/api/v1/exams/${f.exam.id}/worker/check-still?session_id=${f.sessionId}&step=id_face`);
    assert.equal(got.status, 200);
    assert.equal(f.store.audit.length, before, "no row pushed straight into store.audit");
    assert.deepEqual(f.store.auditInbox.map((row) => row.action), ["checks.worker_still_read"]);
  } finally {
    await close();
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("#122-3: assessment.viewed and permission denials on read paths go through the deferred inbox", async () => {
  const f = fixture({ camera: true });
  submitted(f.store, f.exam.id, f.enrollment.id, f.sessionId);
  const outsider = f.staff("out", ["reviewer"]);
  const reviewer = f.staff("rev", ["reviewer"], ["reviewer"]);
  const { call, close } = await serve(f.store);
  try {
    f.store.markStepUp(f.admin.raw);
    f.store.deferReadAudit = true;
    const before = f.store.audit.length;
    assert.equal((await call(f.admin, "GET", `/api/v1/exams/${f.exam.id}/assessment`)).status, 200);
    assert.equal((await call(outsider, "GET", `/api/v1/exams/${f.exam.id}/results`)).status, 404);
    assert.equal(f.store.audit.length, before, "no row pushed straight into store.audit");
    const actions = f.store.auditInbox.map((row) => row.action);
    assert.ok(actions.includes("assessment.viewed"), actions.join());
    assert.ok(actions.includes("deny:exam.scope"), actions.join());
  } finally { await close(); }
});

const url = process.env.TEST_DATABASE_URL;

test("#122-3 (database): a read-path audit row survives the rollback of the next group-commit batch", async (t) => {
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const { default: pg } = await import("pg");
  const { DurableStore, checkpointMiddleware } = await import("../src/db/checkpoint.ts");
  let store!: Store, durable!: InstanceType<typeof DurableStore>;
  for (let attempt = 0; ; attempt++) {
    store = new Store("pepper-122");
    durable = new DurableStore(store, url, "test-encryption-key", { groupCommitMs: 20, watchdogMs: 0 });
    try { await durable.initialize(); break; } catch (error) {
      if (attempt > 150 || !/Another control-plane/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const run = <T>(work: () => T | Promise<T>) => durable.run(work);
  const inspect = <T>(work: () => T) => durable.read(work);
  const app = express();
  app.use(checkpointMiddleware(durable));
  app.use(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, undefined, { mutate: run, inspect }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const { orgId, examId, raw } = await run(() => {
      const seeded = store.seedDev();
      const session = store.createStaffSession(seeded.orgId, seeded.userId);
      const ctx = store.lookupStaff(session.raw)!;
      const exam = store.createExam(ctx, `S122-${Date.now().toString(36)}`, "Exam", { camera: true });
      store.assessments.set(exam.id, { durationMinutes: 30, instructions: "", restrictClipboard: false, version: 1, questions: [{ type: "written", prompt: "Q" }] } as never);
      store.markStepUp(session.raw);
      return { orgId: seeded.orgId, examId: exam.id, raw: session.raw };
    });
    const viewed = await fetch(`${base}/api/v1/exams/${examId}/assessment`, { headers: { cookie: `pp_session=${raw}` } });
    assert.equal(viewed.status, 200);
    // The next batch holds only a job that fails: its rollback must not erase the read's audit row.
    await assert.rejects(run(() => { throw new Error("unrelated job failed"); }));
    await run(() => { store.audit.push({ orgId, action: "job.after", payload: { examId } }); });
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    // This run's rows only: the development organisation is reused across runs.
    const { rows } = await client.query("SELECT action FROM audit_action WHERE org_id = $1 AND payload->>'examId' = $2 ORDER BY chain_seq", [orgId, examId]);
    await client.end();
    const actions = rows.map((row) => row.action);
    assert.ok(actions.includes("job.after"), actions.join());
    assert.ok(actions.includes("assessment.viewed"), `the read audit row was lost: ${actions.join()}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await durable.close();
  }
});
