// Regressions for the independent control-plane review (appeals, event durability,
// memory bounds, write-queue deadlocks, admission ordering, desktop proof expiry).
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import test from "node:test";
import express from "express";
import pg from "pg";
import { createApp, createAttemptGuard } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ApiError, RETENTION, Store, type StaffContext } from "../src/store.js";
import { captureStore, checkpointMiddleware, DurableStore, isCheckpointedRequest, restoreStore, type Lane } from "../src/db/checkpoint.js";
import { mutationContext } from "../src/db/context.js";
import { runMigrations } from "../src/db/migrate.js";
import { admitMutation } from "../src/admission.js";
import { DESKTOP_PROOF_IDLE_MS, readDesktop } from "../src/desktop.js";

function listen(server: http.Server) {
  return new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => {
    const addr = server.address() as { port: number };
    resolve(`http://127.0.0.1:${addr.port}`);
  }));
}
const close = (server: http.Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });

async function call(base: string, path: string, init: RequestInit & { staff?: { raw: string; csrf: string } } = {}) {
  const headers = new Headers(init.headers);
  if (init.staff) { headers.set("cookie", `pp_session=${init.staff.raw}`); headers.set("x-csrf-token", init.staff.csrf); }
  if (init.body) headers.set("content-type", "application/json");
  const res = await fetch(base + path, { ...init, headers });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) as any : null };
}

function addStaff(store: Store, orgId: string, name: string) {
  const user = store.upsertUser(`${name.toLowerCase()}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  store.roles.push({ orgId, userId: user.id, role: "reviewer" });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, session, ctx: store.lookupStaff(session.raw)! };
}

function enrolled(store: Store, ctx: StaffContext, students = 1) {
  const exam = store.createExam(ctx, "E" + store.exams.size, "Exam", { camera: true });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, Array.from({ length: students }, (_, i) => ({ student_external_id: `s${store.enrollments.size}-${i}`, display_name: "Ada " + i })));
  const creds = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((e) => store.redeemEnrollment(store.issueToken(ctx, e.id).token, "fp"));
  return { exam, creds };
}

function reviewFixture() {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const authorSession = store.createStaffSession(seeded.orgId, seeded.userId);
  const author = { id: seeded.userId, session: authorSession, ctx: store.lookupStaff(authorSession.raw)! };
  const bea = addStaff(store, seeded.orgId, "Bea");
  const cal = addStaff(store, seeded.orgId, "Cal");
  const dee = addStaff(store, seeded.orgId, "Dee");
  const { exam, creds } = enrolled(store, author.ctx);
  // Reviewers act on exams they are assigned to (#116).
  for (const reviewer of [bea, cal, dee]) store.staffAssignments.push({ examId: exam.id, userId: reviewer.id, role: "reviewer" });
  return { store, author, bea, cal, dee, sessionId: creds[0].session_id };
}

// ---------------------------------------------------------------- Finding 1
test("F1: the finding author and its deciders can never decide an appeal, whatever 'original' the client names", async () => {
  const { store, author, bea, cal, dee, sessionId } = reviewFixture();
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store));
  const base = await listen(server);
  try {
    const finding = store.addFinding(author.ctx, sessionId, "Second person visible");
    store.assignReviewers(finding.id, bea.id, cal.id);
    store.decideFinding(bea.ctx, finding.id, "confirmed", "seen");
    const appeal = (body: unknown) => call(base, `/api/v1/findings/${finding.id}/appeal`, { method: "POST", staff: author.session, body: JSON.stringify(body) });
    // Naming an assigned (non-deciding) reviewer as "original" must not let the author decide.
    assert.equal((await appeal({ original_reviewer_id: cal.id, appeal_reviewer_id: author.id })).status, 403);
    assert.equal((await appeal({ appeal_reviewer_id: author.id })).status, 403, "author cannot be the appeal reviewer (nor name themselves, #116)");
    assert.equal((await appeal({ appeal_reviewer_id: bea.id })).status, 400, "the reviewer who confirmed cannot be the appeal reviewer");
    assert.equal((await appeal({ original_reviewer_id: cal.id, appeal_reviewer_id: dee.id })).status, 400, "a supplied original that conflicts with server records is rejected");
    const opened = await appeal({ original_reviewer_id: author.id, appeal_reviewer_id: dee.id });
    assert.equal(opened.status, 200);
    assert.deepEqual(new Set(opened.json.excluded), new Set([author.id, bea.id]));
    // Even a tampered/legacy appeal record is re-checked against server records at decision time.
    const record = store.appeals.get(opened.json.id)!;
    record.appealReviewer = author.id;
    delete (record as { excluded?: string[] }).excluded;
    assert.throws(() => store.decideAppeal(author.ctx, record.id, "overturned", "mine"), (e: ApiError) => e.status === 403);
    record.appealReviewer = bea.id;
    assert.throws(() => store.decideAppeal(bea.ctx, record.id, "overturned", "mine"), (e: ApiError) => e.status === 403);
    record.appealReviewer = dee.id;
    assert.equal(store.decideAppeal(dee.ctx, record.id, "upheld", "independent").outcome, "upheld");
  } finally { await close(server); }
});

// ---------------------------------------------------------------- Finding 2
test("F2: appeals need a decided finding, one active appeal per revision, and decide against that revision", () => {
  const { store, author, bea, cal, dee } = reviewFixture();
  const sessionId = [...store.sessions.keys()][0];
  const finding = store.addFinding(author.ctx, sessionId, "Looked away");
  assert.throws(() => store.appeal(finding.id, undefined, dee.id), (e: ApiError) => e.status === 409, "provisional findings cannot be appealed");
  store.assignReviewers(finding.id, bea.id, cal.id);
  store.decideFinding(bea.ctx, finding.id, "cleared", "fine");
  const first = store.appeal(finding.id, undefined, dee.id);
  assert.throws(() => store.appeal(finding.id, undefined, cal.id), (e: ApiError) => e.status === 409, "one active appeal per finding decision");
  // A finding that changed after the appeal opened cannot be overwritten by that appeal.
  const row = store.findings.get(finding.id)!;
  row.revision = (row.revision ?? 0) + 1;
  assert.throws(() => store.decideAppeal(dee.ctx, first.id, "overturned", "late"), (e: ApiError) => e.status === 409);
  assert.equal(row.status, "cleared");
  assert.equal(store.appeals.get(first.id)!.outcome, undefined);
  row.revision -= 1;
  assert.equal(store.decideAppeal(dee.ctx, first.id, "overturned", "on review").outcome, "overturned");
  assert.equal(row.status, "overturned");
  // An appeal outcome is final: no second appeal can overwrite it.
  assert.throws(() => store.appeal(finding.id, undefined, cal.id), (e: ApiError) => e.status === 409);
  assert.throws(() => store.decideAppeal(dee.ctx, first.id, "upheld", "again"), (e: ApiError) => [403, 409].includes(e.status));
  assert.equal(row.status, "overturned");
});

// ---------------------------------------------------------------- Finding 4
test("F4: out-of-order events share a global budget and compaction is rate limited", () => {
  const saved = { ...RETENTION };
  Object.assign(RETENTION, { pendingEvents: 40, pendingBytes: 1 << 20, eventsHigh: 200, eventsLow: 100, compactEvery: 256 });
  try {
    const store = new Store("pepper");
    const seeded = store.seedDev();
    const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
    const { creds } = enrolled(store, ctx, 120);
    const ids = creds.map((c) => c.session_id);
    const h = (n: number) => n.toString(16).padStart(64, "0");
    let refused = 0;
    // Every session holds back seq 1 and sends 2..6: retention is bounded globally, not per session.
    for (const sid of ids.slice(0, 20)) {
      for (let seq = 2; seq <= 6; seq++) {
        try { store.ingestEvent(sid, seq, `${sid}:${seq}`, h(seq), { event_type: "METRICS" }); }
        catch (error) { assert.equal((error as ApiError).code, "QUOTA"); refused++; }
      }
    }
    assert.equal(refused, 100 - 40);
    assert.equal(store.pendingEventCount(), 40);
    // In-order events are always accepted and drain the budget.
    store.ingestEvent(ids[0], 1, `${ids[0]}:1`, h(1), { event_type: "METRICS" });
    assert.equal(store.cursors.get(ids[0]), 6);
    assert.equal(store.pendingEventCount(), 35);
    store.ingestEvent(ids[19], 7, `${ids[19]}:7`, h(7), { event_type: "METRICS" });
    // Compaction cannot get below the per-session floor (120 sessions x 4 > eventsHigh); it must not run per event.
    let compactions = 0;
    const original = store.compactEvents.bind(store);
    store.compactEvents = () => { compactions++; original(); };
    for (let round = 1; round <= 10; round++) {
      for (const sid of ids.slice(20)) {
        const seq = round;
        store.ingestEvent(sid, seq, `${sid}:${seq}`, h(seq), { event_type: "METRICS" });
      }
    }
    assert.ok(compactions <= Math.ceil(1000 / RETENTION.compactEvery) + 1, `compactions ${compactions}`);
    assert.ok(store.events.length < RETENTION.eventsHigh + 3 * RETENTION.compactEvery, `events ${store.events.length}`);
    delete (store as { compactEvents?: unknown }).compactEvents;
    // The budget is rebuilt from state after a restore.
    const copy = new Store("pepper");
    restoreStore(copy, captureStore(store));
    assert.equal(copy.pendingEventCount(), store.pendingEventCount());
  } finally { Object.assign(RETENTION, saved); }
});

// ---------------------------------------------------------------- Finding 5
/** DurableStore queue semantics with the PostgreSQL transaction replaced by an in-memory one. */
function fakeDurable(store: Store, onFatal?: (error: Error) => void) {
  const client = { connect: async () => undefined, end: async () => undefined, on: () => client,
    query: async () => ({ rows: [] }) };
  const durable = new DurableStore(store, "postgres://unused@127.0.0.1:1/none", "secret", { client: () => client as never, groupCommitMs: 0, ...(onFatal ? { onFatal } : {}) });
  (durable as unknown as { owned: boolean }).owned = true;
  return durable;
}

test("F5: route aliases are classified like Express routes them", () => {
  for (const path of ["/api/v1/auth/step-up/", "/API/v1/auth/step-up", "/api/v1/Auth/Step-Up/"]) {
    assert.equal(isCheckpointedRequest("POST", path), false, path);
  }
  assert.equal(isCheckpointedRequest("POST", "/API/v1/exams"), true, "upper-case prefixes still checkpoint");
  assert.equal(isCheckpointedRequest("GET", "/api/v1/exams/x/submissions/"), true);
});

test("F5: nested writes fail fast and a hung request releases the write queue", async () => {
  const store = new Store("pepper");
  const fatal: Error[] = [];
  const durable = fakeDurable(store, (error) => fatal.push(error));
  await assert.rejects(durable.run(() => durable.run(() => 1)), /nested/i);
  assert.equal(await durable.run(() => 2), 2, "queue keeps working after a nested write");

  // Dev-login step-up through a trailing-slash alias: previously deadlocked the queue.
  const cfg = loadConfig({ NODE_ENV: "test", DEV_LOGIN_ENABLED: "true", DEV_LOGIN_SECRET: "review-fixes-dev-secret" } as NodeJS.ProcessEnv);
  const app = express();
  app.use(express.json());
  app.use(checkpointMiddleware(durable, admitMutation(store), { timeoutMs: 300, graceMs: 300 }));
  app.post("/api/test/hang", () => { /* never responds */ });
  app.use(createApp(cfg, store, undefined, { mutate: (work) => durable.run(work) }));
  const server = http.createServer(app);
  const base = await listen(server);
  try {
    const login = await fetch(base + "/api/v1/auth/dev-login", { method: "POST", headers: { "content-type": "application/json", "x-dev-login-secret": "review-fixes-dev-secret" }, body: "{}" });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const { csrf } = await login.json() as { csrf: string };
    const stepUp = await Promise.race([
      fetch(base + "/api/v1/auth/step-up/", { method: "POST", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: "{}" }).then((r) => r.status),
      new Promise((resolve) => setTimeout(() => resolve("deadlock"), 3000)),
    ]);
    // Strict routing (#116): the alias is no longer a route, and answering it never deadlocks the queue.
    assert.equal(stepUp, 404);
    const direct = await fetch(base + "/api/v1/auth/step-up", { method: "POST", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: "{}" });
    assert.equal(direct.status, 200);
    // A handler that never ends must not hold the transaction forever. It cannot be stopped either, so
    // after its grace (#131) its batch fails and the instance stops to restart from the last commit:
    // the queue does not hang, writes fail fast until then.
    const session = store.createStaffSession([...store.orgs.keys()][0], [...store.users.keys()][0]);
    const hung = fetch(base + "/api/test/hang", { method: "POST", headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf } }).catch(() => "reset");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const after = await Promise.race([durable.run(() => "free").catch((error: { code?: string }) => error.code),
      new Promise((resolve) => setTimeout(() => resolve("stuck"), 3000))]);
    assert.equal(after, "UNAVAILABLE");
    assert.match(fatal[0]?.message ?? "", /did not finish/);
    await hung;
  } finally { await close(server); }
});

// ---------------------------------------------------------------- Finding 6
test("F6: limiter runs before admission and credential exchanges keep a reserved lane", async () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const { creds } = enrolled(store, ctx);
  const cred = creds[0];
  const runs: Lane[] = [];
  const gate = { run: <T>(op: () => T | Promise<T>, lane: Lane = "normal") => { runs.push(lane); return Promise.resolve().then(op); },
    read: <T>(op: () => T) => Promise.resolve().then(op) };
  const cfg = loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv);
  const guard = createAttemptGuard(store);
  const app = express();
  app.use(express.json());
  app.use(guard);
  app.use(checkpointMiddleware(gate, admitMutation(store)));
  app.use(createApp(cfg, store, undefined, { attemptGuard: guard }));
  const server = http.createServer(app);
  const base = await listen(server);
  const json = { "content-type": "application/json" };
  try {
    // Unknown tokens are refused at admission and now count as failures.
    const statuses: number[] = [];
    for (let i = 0; i < 101; i++) {
      statuses.push((await fetch(base + "/api/v1/enroll", { method: "POST", headers: json, body: JSON.stringify({ token: "guess" + i, fingerprint: "f" }) })).status);
    }
    assert.equal(statuses.at(-1), 429);
    assert.deepEqual(runs, []);

    // Known but redeemed / expired tokens get the precise answer without a queue slot.
    const enrollment = [...store.enrollments.values()][0];
    const admit = admitMutation(store);
    const fake = (path: string, body: unknown, headers: Record<string, string> = {}, method = "POST") =>
      ({ path, method, body, headers, socket: { remoteAddress: "10.0.0.1" }, get: (n: string) => headers[n.toLowerCase()] }) as unknown as express.Request;
    const issued = store.issueToken(ctx, enrollment.id);
    const record = store.tokens.get(issued.id)!;
    assert.deepEqual(admit(fake("/api/v1/enroll", { token: issued.token })), { lane: "credential" });
    record.redeemed = true;
    assert.equal((admit(fake("/api/v1/enroll", { token: issued.token })) as { status: number }).status, 409);
    record.redeemed = false; record.expires = Date.now() - 1;
    assert.equal((admit(fake("/api/v1/enroll", { token: issued.token })) as { status: number }).status, 401);
    assert.equal((admit(fake("/api/v1/enroll/", { token: "x" })) as { status: number }).status, 401, "trailing slash is the same route");

    // Candidate writes need a real candidate cookie and CSRF before admission.
    const open = await fetch(`${base}/api/v1/desktop/${cred.session_id}/open`, { method: "POST", headers: {
      authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id } });
    assert.equal(open.status, 200);
    const proof = (await open.json() as { desktop_proof: string }).desktop_proof;
    const forged = `${enrollment.id}.${"a".repeat(64)}`;
    assert.equal((admit(fake("/api/v1/candidate/answer", {}, { "x-exam-desktop": proof, cookie: `pp_candidate=${forged}` }, "PATCH")) as { status: number }).status, 401);
    const raw = `${enrollment.id}.${randomBytes(32).toString("hex")}`;
    const csrf = randomBytes(24).toString("hex");
    store.candidateAccess.set(enrollment.id, { codeHash: "x", codeExpires: 0, deviceId: cred.device_credential_id, csrf,
      browserHash: createHmac("sha256", store.pepper).update("candidate-browser:" + raw).digest("hex"), browserExpires: Date.now() + 60_000 });
    assert.equal((admit(fake("/api/v1/candidate/answer", {}, { "x-exam-desktop": proof, cookie: `pp_candidate=${raw}` }, "PATCH")) as { status: number }).status, 403, "CSRF checked");
    assert.deepEqual(admit(fake("/api/v1/candidate/answer", {}, { "x-exam-desktop": proof, cookie: `pp_candidate=${raw}`, "x-candidate-csrf": csrf }, "PATCH")), { lane: "normal" });
    assert.deepEqual(admit(fake("/api/v1/candidate/join", {}, { "x-exam-desktop": proof })), { lane: "credential" });
  } finally { await close(server); }

  // The normal lane cannot take the slots reserved for credential exchanges.
  const durable = fakeDurable(new Store("pepper"));
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => { release = resolve; });
  const held: Promise<unknown>[] = [durable.run(() => blocker)];
  let refusedNormal = false;
  for (let i = 0; i < 200 && !refusedNormal; i++) {
    const job = durable.run(() => undefined);
    held.push(job.catch((error) => { refusedNormal = true; return error; }));
    await Promise.resolve();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(refusedNormal, "normal lane is bounded");
  const credential = durable.run(() => "exchanged", "credential");
  release();
  assert.equal(await credential, "exchanged");
  await Promise.allSettled(held);
});

// ---------------------------------------------------------------- Finding 7
test("F7: idle expiry survives restart without breaking a recently renewed proof", async () => {
  const store = new Store("pepper");
  const seeded = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
  const cred = enrolled(store, ctx).creds[0];
  const app = createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store);
  const server = http.createServer(app);
  const base = await listen(server);
  let proof: string;
  const issuedAt = Date.now();
  try {
    const open = await fetch(`${base}/api/v1/desktop/${cred.session_id}/open`, { method: "POST", headers: {
      authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id } });
    proof = (await open.json() as { desktop_proof: string }).desktop_proof;
  } finally { await close(server); }
  // "Restart": same durable state, empty in-memory proof-use table.
  const restarted = () => { const copy = new Store("pepper"); restoreStore(copy, captureStore(store)); return copy; };
  assert.ok(readDesktop(restarted(), proof, issuedAt + 17 * 60_000), "proof renewed by the agent within the idle window keeps working after restart");
  assert.equal(readDesktop(restarted(), proof, issuedAt + DESKTOP_PROOF_IDLE_MS + 60_000), undefined, "an old proof is not revived by a restart");
});

// ---------------------------------------------------------------- Finding 3 + 5 (PostgreSQL)
async function withDurable<T>(fn: (durable: DurableStore, store: Store, client: pg.Client) => Promise<T>) {
  const url = process.env.TEST_DATABASE_URL!;
  await runMigrations(url);
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  let store!: Store, durable!: DurableStore;
  // Other DB-backed test files may briefly hold the single-writer lock.
  for (let attempt = 0; ; attempt++) {
    store = new Store("test-pepper");
    durable = new DurableStore(store, url, "test-encryption-key");
    try { await durable.initialize(); break; } catch (error) {
      if (attempt > 150 || !/Another control-plane/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return await fn(durable, store, client); } finally {
    await client.end();
    await durable.close();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
  }
}

test("F3 (PostgreSQL): a reused batch id after compaction is refused, not acknowledged", async (t) => {
  if (!process.env.TEST_DATABASE_URL) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await withDurable(async (durable, store, client) => {
    const sid = await durable.run(() => {
      const seeded = store.seedDev();
      const ctx = store.lookupStaff(store.createStaffSession(seeded.orgId, seeded.userId).raw)!;
      return enrolled(store, ctx).creds[0].session_id;
    });
    const tag = randomBytes(4).toString("hex");
    const h = (n: number) => n.toString(16).padStart(64, "0");
    const ingest = (seq: number, batch: string, hash: string) => durable.run(async () => {
      const result = store.ingestEvent(sid, seq, batch, hash, { event_type: "METRICS", n: hash.slice(-4) });
      await store.awaitDurable();
      return result;
    });
    for (let seq = 1; seq <= 3; seq++) await ingest(seq, `${tag}:${seq}`, h(seq));
    // Simulate compaction: the rows leave memory but stay in PostgreSQL.
    await durable.run(() => { store.events = []; });
    const outbox = async () => Number((await client.query(`SELECT count(*) FROM outbox WHERE payload->>'session_id' = $1`, [sid])).rows[0].count);
    const cursor = async () => Number((await client.query(`SELECT acked_through FROM ingest_cursor WHERE session_id = $1`, [sid])).rows[0].acked_through);
    const before = { outbox: await outbox(), cursor: await cursor() };
    await assert.rejects(ingest(4, `${tag}:1`, h(99)), (e: ApiError) => e.code === "EVENT_CONFLICT");
    assert.equal(store.cursors.get(sid), 3, "memory cursor rolled back");
    assert.deepEqual({ outbox: await outbox(), cursor: await cursor() }, before, "no cursor advance or outbox publish");
    // Exact replay of a compacted row is a duplicate; different content under its seq is a conflict.
    assert.deepEqual(await ingest(1, `${tag}:1`, h(1)), { duplicate: true, acked_through: 3 });
    await assert.rejects(ingest(2, `${tag}:2`, h(77)), (e: ApiError) => e.code === "EVENT_CONFLICT");
    assert.equal((await ingest(4, `${tag}:4`, h(4))).acked_through, 4);
    assert.equal(await cursor(), 4);
  });
});

test("F5 (PostgreSQL): nested writes fail fast and the queue keeps committing", async (t) => {
  if (!process.env.TEST_DATABASE_URL) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await withDurable(async (durable, store) => {
    await assert.rejects(durable.run(() => durable.run(() => store.createOrg("inner", `inner-${Date.now()}`))), /nested/i);
    const org = await durable.run(() => store.createOrg("after", `after-${Date.now()}`));
    assert.ok(store.orgs.has(org.id));
  });
});
