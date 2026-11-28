import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Request } from "express";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import { admitMutation } from "../src/admission.js";
import { isCheckpointedRequest } from "../src/db/checkpoint.js";
import { screenCode, verifyJwt, SCREEN_CODE_WINDOW_MS } from "../src/media.js";
import {
  CLAIM_TTL_MS, RISK, evaluateSession, ingestFinding, mintWorkerCredential, riskLevel, riskScore, triageDue, triageTick, workerAdmission, workerAuthorized,
  type Episode, type FindingInput,
} from "../src/triage.js";

const SECRET = "test-livekit-secret-that-is-long-enough-000";
const WORKER = "w".repeat(20) + "-worker-service-token-0001";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET, WORKER_SERVICE_TOKEN: WORKER } as const;
/** #108: worker routes take an exam-scoped credential, never the bootstrap token. */
const workerHeaders = (store: Store, exam: { id: string; orgId: string }) =>
  ({ authorization: `Bearer ${mintWorkerCredential(store, exam).credential}`, "content-type": "application/json" });
const bootstrapHeaders = { authorization: `Bearer ${WORKER}`, "content-type": "application/json" };

async function serve(store: Store, env: Record<string, string> = ENV) {
  const server = http.createServer(createApp(loadConfig(env), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, ctx: store.lookupStaff(session.raw)!, headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" } };
}

function fixture(candidates = 2, policy: Record<string, unknown> = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" }) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "AI", "AI exam", policy);
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: `c${i}`, display_name: `Candidate ${i + 1}` })));
  store.openExam(ctx, exam.id);
  const sessions = [...store.enrollments.values()].map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    session.desired = session.observed = "IN_EXAM";
    return session;
  });
  const invigilator = addStaff(store, orgId, "invig", ["invigilator"]);
  const invigilator2 = addStaff(store, orgId, "invig2", ["invigilator"]);
  const lead = addStaff(store, orgId, "lead", ["lead_invigilator"]);
  const outsider = addStaff(store, orgId, "outsider", ["invigilator"]);
  for (const person of [invigilator, invigilator2]) store.assignStaff(ctx, exam.id, person.id, "invigilator");
  store.assignStaff(ctx, exam.id, lead.id, "lead_invigilator");
  return { store, orgId, ctx, exam, sessions, invigilator, invigilator2, lead, outsider };
}

let seq = 0;
function finding(sessionId: string, patch: Partial<FindingInput> = {}): FindingInput {
  const now = Date.now();
  return {
    finding_id: `f-${++seq}-${randomUUID().slice(0, 8)}`, episode_id: `ep-${seq}-${randomUUID().slice(0, 8)}`, session_id: sessionId,
    type: "FACE_ABSENT", phase: "start", confidence: 0.9, started_at: now - 5_000, evidence: [{ track_sid: "TR_abc", stream: "laptop:camera", from: now - 5_000, to: now }],
    detector: { name: "face_count", version: "1.0.0" }, ...patch,
  };
}

const episode = (patch: Partial<Episode>): Episode => ({ id: randomUUID(), type: "FACE_ABSENT", confidence: 1, startedAt: 0, evidence: [],
  detector: "t", detectorVersion: "1", receivedAt: 0, ...patch });

// ---------------------------------------------------------------- risk math

test("risk: severity × confidence × duration weight, decaying after the episode ends", () => {
  const now = 10 * 3600_000;
  // An open one-minute FACE_ABSENT: 2 × 1 × 1.5.
  assert.equal(riskScore([episode({ startedAt: now - 60_000 })], now).score, 3);
  // Instant counts half; confidence scales linearly.
  assert.equal(riskScore([episode({ type: "MULTIPLE_FACES", confidence: 0.5, startedAt: now, endedAt: now })], now).score, 4 * 0.5 * 0.5);
  // Duration weight caps at 3 (2.5 minutes or more).
  assert.equal(riskScore([episode({ startedAt: now - 3600_000 })], now).score, 6);
  // Ended ten minutes ago (one half-life): halved.
  const ended = episode({ startedAt: now - 11 * 60_000, endedAt: now - 10 * 60_000 });
  assert.ok(Math.abs(riskScore([ended], now).score - 1.5) < 1e-9);
  // Long ago: dropped entirely.
  assert.equal(riskScore([episode({ startedAt: now - 3 * 3600_000, endedAt: now - 2 * 3600_000 })], now).score, 0);
});

test("risk: overlapping FACE_ABSENT + PHONE_VIEW_CHANGED and SPEECH + MULTIPLE_FACES get combination boosts", () => {
  const now = 10 * 3600_000;
  const face = episode({ type: "FACE_ABSENT", startedAt: now - 60_000 });
  const phone = episode({ type: "PHONE_VIEW_CHANGED", startedAt: now - 60_000 });
  const apart = episode({ type: "PHONE_VIEW_CHANGED", startedAt: now - 40 * 60_000, endedAt: now - 39 * 60_000 });
  const alone = riskScore([face], now).score + riskScore([phone], now).score;
  const together = riskScore([face, phone], now);
  assert.equal(together.score, alone + 3 * 1 * 1.5, "boost 3 × overlap weight of one minute");
  assert.ok(together.parts.some((p) => p.kind === "combo" && p.types.join() === "FACE_ABSENT,PHONE_VIEW_CHANGED"));
  assert.equal(riskScore([face, apart], now).parts.filter((p) => p.kind === "combo").length, 0, "no boost without overlap");
  const speech = episode({ type: "SPEECH_DETECTED", startedAt: now - 30_000, endedAt: now - 10_000 });
  const faces = episode({ type: "MULTIPLE_FACES", startedAt: now - 20_000, endedAt: now - 5_000, confidence: 0.8 });
  const combo = riskScore([speech, faces], now).parts.find((p) => p.kind === "combo")!;
  assert.deepEqual(combo.types, ["SPEECH_DETECTED", "MULTIPLE_FACES"]);
  assert.ok(combo.value > 0 && combo.value <= RISK.combos[0].boost * 0.8 * 3);
  assert.equal(riskLevel(3.9), undefined);
  assert.equal(riskLevel(4), "medium");
  assert.equal(riskLevel(8), "high");
});

test("Tier 1 (#100): looking away overlapping a book or phone is boosted; a second person or another face queues at once", () => {
  const now = 10 * 3600_000;
  const look = episode({ type: "LOOKING_AWAY_PATTERN", confidence: 0.7, startedAt: now - 90_000, endedAt: now - 10_000 });
  const book = episode({ type: "BOOK_OR_PAPER", confidence: 0.6, startedAt: now - 60_000 });
  const phone = episode({ type: "PHONE_ON_DESK", confidence: 0.8, startedAt: now - 30_000, endedAt: now - 5_000 });
  const alone = riskScore([look], now).score + riskScore([book], now).score;
  const together = riskScore([look, book], now);
  const combo = together.parts.find((p) => p.kind === "combo")!;
  assert.deepEqual(combo.types, ["LOOKING_AWAY_PATTERN", "BOOK_OR_PAPER"]);
  assert.ok(Math.abs(together.score - (alone + combo.value)) < 1e-9 && combo.value > 0);
  assert.ok(riskScore([look, phone], now).parts.some((p) => p.kind === "combo" && p.types.join() === "LOOKING_AWAY_PATTERN,PHONE_ON_DESK"));
  // Alone, a looking-away pattern stays below the queue threshold.
  assert.equal(riskLevel(riskScore([look], now).score), undefined);
  for (const type of ["SECOND_PERSON", "IDENTITY_MISMATCH"] as const) assert.equal(RISK.severity[type].immediate, true);
  for (const type of ["PHONE_ON_DESK", "BOOK_OR_PAPER", "LOOKING_AWAY_PATTERN"] as const) assert.equal(RISK.severity[type].immediate, false);

  const f = fixture(2);
  const [a, b] = f.sessions;
  const second = ingestFinding(f.store, f.exam.id, finding(a.id, { type: "SECOND_PERSON", detector: { name: "objects", version: "0.1.0+nanodet-int8" },
    details: { persons: 2 } }), Date.now());
  assert.equal(second.item?.severity, "high");
  const flag = (a.timeline ?? []).find((e) => e.event_type === "AI_FLAG")!;
  assert.deepEqual(flag.details?.details, { persons: 2 });
  assert.equal(flag.details?.detector, "objects@0.1.0+nanodet-int8");
  const pattern = ingestFinding(f.store, f.exam.id, finding(b.id, { type: "LOOKING_AWAY_PATTERN", phase: "instant", confidence: 0.6,
    started_at: Date.now() - 100_000, ended_at: Date.now() - 5_000, details: { direction: "down", excursions: 4 } }), Date.now());
  assert.equal(pattern.item, undefined, "a pattern alone does not queue");
});

test("Tier 1 (#100): finding details are a few plain values; worker state reports each session's risk", async () => {
  const f = fixture(1);
  const { base, close } = await serve(f.store);
  const [a] = f.sessions;
  const post = (body: unknown) => fetch(`${base}/exams/${f.exam.id}/worker/findings`, { method: "POST", headers: workerHeaders(f.store, f.exam), body: JSON.stringify(body) });
  try {
    for (const details of [{ embedding: [0.1, 0.2] }, { Direction: "down" }, { note: "x".repeat(40) }, Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${"abcdefghi"[i]}`, i]))]) {
      assert.equal((await post(finding(a.id, { type: "IDENTITY_MISMATCH", details } as Partial<FindingInput>))).status, 400, JSON.stringify(details));
    }
    assert.equal((await post(finding(a.id, { type: "IDENTITY_MISMATCH", details: { rechecks: 3, similarity: 0.12 } }))).status, 200);
    const state = await (await fetch(`${base}/exams/${f.exam.id}/worker/state`, { headers: workerHeaders(f.store, f.exam) })).json();
    const row = state.sessions.find((s: { session_id: string }) => s.session_id === a.id);
    assert.ok(row.risk > 0, "the identity mismatch raised the risk the worker reads");
  } finally { await close(); }
});

// ---------------------------------------------------------------- worker credential and token

test("worker credential: bootstrap only mints; routes need an exam-scoped credential; token is subscribe-only, hidden and audited", async () => {
  assert.equal(workerAuthorized({ WORKER_SERVICE_TOKEN: WORKER }, `Bearer ${WORKER}`), true);
  assert.equal(workerAuthorized({ WORKER_SERVICE_TOKEN: WORKER }, `Bearer ${WORKER}x`), false);
  assert.equal(workerAuthorized({ WORKER_SERVICE_TOKEN: undefined }, `Bearer ${WORKER}`), false);
  assert.throws(() => loadConfig({ NODE_ENV: "test", WORKER_SERVICE_TOKEN: "short" }), /WORKER_SERVICE_TOKEN/);

  const f = fixture(1);
  const { base, close } = await serve(f.store);
  try {
    const url = `${base}/exams/${f.exam.id}/media/worker-token`;
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { authorization: "Bearer nope" } })).status, 401);
    // A staff session is not a worker credential, and neither is the bootstrap secret.
    assert.equal((await fetch(url, { method: "POST", headers: f.invigilator.headers })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: bootstrapHeaders })).status, 401);
    assert.equal((await fetch(`${base}/exams/${randomUUID()}/media/worker-token`, { method: "POST", headers: workerHeaders(f.store, f.exam) })).status, 401);
    const response = await fetch(url, { method: "POST", headers: workerHeaders(f.store, f.exam) });
    assert.equal(response.status, 200);
    const grant = await response.json();
    const claims = verifyJwt(SECRET, grant.token) as Record<string, any>;
    assert.equal(claims.video.room, `exam-${f.exam.id}`);
    assert.equal(claims.video.canSubscribe, true);
    assert.equal(claims.video.canPublish, false);
    assert.equal(claims.video.hidden, true);
    assert.match(claims.sub, /^ai-worker:/);
    assert.ok(f.store.audit.some((row) => row.action === "media.worker_token" && (row.payload as any).examId === f.exam.id));
  } finally { await close(); }

  const preview = fixture(1, { camera: true });
  const server = await serve(preview.store);
  try {
    assert.equal((await fetch(`${server.base}/exams/${preview.exam.id}/media/worker-token`, { method: "POST", headers: workerHeaders(preview.store, preview.exam) })).status, 409);
  } finally { await server.close(); }
});

test("worker routes: admitted to the write queue only with a credential for that exam; screen-code check stays on the read path", () => {
  const store = new Store();
  const { orgId } = store.seedDev();
  const exam = { id: randomUUID(), orgId };
  store.exams.set(exam.id, { ...exam, code: "W", title: "W", status: "OPEN", version: 1 });
  const admit = admitMutation(store, { workerService: workerAdmission(store, { WORKER_SERVICE_TOKEN: WORKER }) });
  const req = (path: string, authorization?: string) => ({ path, method: "POST", headers: authorization ? { authorization } : {},
    get: (name: string) => name.toLowerCase() === "authorization" ? authorization : undefined, socket: {} } as unknown as Request);
  const id = exam.id;
  const credential = `Bearer ${mintWorkerCredential(store, exam).credential}`;
  assert.deepEqual(admit(req(`/api/v1/exams/${id}/worker/findings`, credential)), { lane: "normal" });
  assert.deepEqual(admit(req(`/api/v1/exams/${id}/media/worker-token`, credential)), { lane: "normal" });
  assert.equal((admit(req(`/api/v1/exams/${randomUUID()}/worker/findings`, credential)) as { status: number }).status, 401, "another exam");
  assert.equal((admit(req(`/api/v1/exams/${id}/worker/findings`, `Bearer ${WORKER}`)) as { status: number }).status, 401, "bootstrap cannot report");
  assert.deepEqual(admit(req(`/api/v1/exams/${id}/worker/credential`, `Bearer ${WORKER}`)), { lane: "normal" }, "bootstrap can mint");
  assert.equal((admit(req(`/api/v1/exams/${id}/worker/credential`)) as { status: number }).status, 401, "staff minting needs a staff sign-in");
  assert.equal((admit(req(`/api/v1/exams/${id}/worker/findings`, "Bearer wrong")) as { status: number }).status, 401);
  assert.equal((admit(req(`/api/v1/exams/${id}/worker/findings`)) as { status: number }).status, 401);
  assert.equal(isCheckpointedRequest("POST", `/api/v1/exams/${id}/worker/findings`), true);
  assert.equal(isCheckpointedRequest("POST", `/api/v1/exams/${id}/worker/screen-code-check`), false);
});

// ---------------------------------------------------------------- findings ingest

test("findings: validated, scoped to the exam, deduplicated, and recorded on the server timeline", async () => {
  const f = fixture(2);
  const other = fixture(1);
  const { base, close } = await serve(f.store);
  const post = (body: unknown, headers: Record<string, string> = workerHeaders(f.store, f.exam)) =>
    fetch(`${base}/exams/${f.exam.id}/worker/findings`, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const [a] = f.sessions;
    assert.equal((await post(finding(a.id), { "content-type": "application/json" })).status, 401);
    assert.equal((await post(finding(a.id), { ...workerHeaders(f.store, f.exam), authorization: "Bearer " + "x".repeat(40) })).status, 401);
    for (const bad of [
      { ...finding(a.id), type: "LOOKED_AWAY" },
      { ...finding(a.id), confidence: 1.5 },
      { ...finding(a.id), phase: "end" },
      { ...finding(a.id), ended_at: Date.now() },
      { ...finding(a.id), unexpected: true },
      { ...finding(a.id), started_at: Date.now() - 48 * 3600_000 },
      { ...finding(a.id), evidence: [{ track_sid: "TR_x", stream: "laptop:camera", from: Date.now(), to: Date.now() - 10 }] },
    ]) {
      const response = await post(bad);
      assert.equal(response.status, 400, JSON.stringify(bad));
    }
    // A session from another exam (or organisation) is not found here.
    assert.equal((await post(finding(other.sessions[0].id))).status, 404);

    const start = finding(a.id, { started_at: Date.now() - 20_000 });
    const first = await post(start);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).duplicate, false);
    const replay = await (await post(start)).json();
    assert.equal(replay.duplicate, true);
    const end = await post({ ...start, finding_id: start.finding_id + "-end", phase: "end", ended_at: Date.now() - 1_000 });
    assert.equal(end.status, 200);
    const timeline = (a.timeline ?? []).filter((e) => e.event_type === "AI_FLAG");
    assert.equal(timeline.length, 2, "start and end, not the replay");
    assert.equal(timeline[0].details?.phase, "start");
    assert.equal(timeline[1].details?.phase, "end");
    assert.ok(Number(timeline[1].details?.duration_ms) >= 18_000);
    assert.equal(a.ai!.episodes.length, 1);
    // A short absence does not reach the queue.
    assert.equal([...f.store.triageItems.values()].length, 0);

    // Batches are accepted too.
    const batch = await post({ findings: [finding(a.id, { type: "SPEECH_DETECTED", phase: "instant" }), finding(a.id, { type: "SPEECH_DETECTED", phase: "instant" })] });
    assert.equal(batch.status, 200);
    assert.equal((await batch.json()).results.length, 2);

    // The staff session view shows AI flags with the other server events.
    const detail = await (await fetch(`${base}/sessions/${a.id}`, { headers: f.lead.headers })).json();
    assert.ok(detail.server_events.some((e: { event_type: string }) => e.event_type === "AI_FLAG"));
  } finally { await close(); }
});

test("findings → queue: high-severity findings queue at once; scores past the threshold queue; later evidence folds in", () => {
  const f = fixture(3);
  const [a, b, c] = f.sessions;
  const now = Date.now();
  const high = ingestFinding(f.store, f.exam.id, finding(a.id, { type: "MULTIPLE_FACES", started_at: now - 2_000 }), now);
  assert.equal(high.item?.severity, "high");
  assert.match(high.item!.reason, /More than one face/);

  // Five minutes of FACE_ABSENT (2 × 0.9 × 3 = 5.4) crosses the medium threshold.
  const long = finding(b.id, { started_at: now - 5 * 60_000 });
  const medium = ingestFinding(f.store, f.exam.id, long, now);
  assert.equal(medium.item?.severity, "medium");
  // A phone move during the absence folds into the same item and raises it with the boost.
  const moved = ingestFinding(f.store, f.exam.id, finding(b.id, { type: "PHONE_VIEW_CHANGED", started_at: now - 4 * 60_000 }), now);
  assert.equal(moved.item?.id, medium.item!.id);
  assert.equal(moved.item?.severity, "high");
  assert.deepEqual(new Set(moved.item!.types), new Set(["FACE_ABSENT", "PHONE_VIEW_CHANGED"]));
  assert.ok(b.risk!.score >= 8);

  // Quiet candidate: nothing queued, risk 0 on the wall snapshot.
  const snapshot = f.store.snapshot(f.exam.id);
  const row = (id: string) => snapshot.sessions.find((s) => s.session_id === id)!;
  assert.equal(row(c.id).risk, 0);
  assert.ok(row(b.id).risk >= 8);
  assert.equal([...f.store.triageItems.values()].filter((i) => i.sessionId === c.id).length, 0);
  // The wall receives the new score as a delta.
  assert.ok(f.store.deltas(f.exam.id, 0).some((d) => d.session_id === b.id && typeof d.patch?.risk === "number"));
});

// ---------------------------------------------------------------- queue endpoints

test("queue: scoped list sorted by severity then age; exclusive expiring claims; audited resolutions", async () => {
  const f = fixture(3);
  const [a, b, c] = f.sessions;
  const now = Date.now();
  const older = ingestFinding(f.store, f.exam.id, finding(b.id, { started_at: now - 6 * 60_000 }), now - 1_000).item!;
  const urgent = ingestFinding(f.store, f.exam.id, finding(a.id, { type: "SCREEN_CODE_MISMATCH", phase: "instant" }), now).item!;
  const { base, close } = await serve(f.store);
  const queue = `${base}/exams/${f.exam.id}/queue`;
  try {
    // Not assigned to the exam: indistinguishable from a missing exam.
    assert.equal((await fetch(queue, { headers: f.outsider.headers })).status, 404);
    const list = await (await fetch(queue, { headers: f.invigilator.headers })).json();
    assert.deepEqual(list.items.map((i: { id: string }) => i.id), [urgent.id, older.id]);
    assert.equal(list.items[0].display_name, "Candidate 1");
    assert.equal(list.items[0].severity, "high");

    // Two invigilators claim at the same moment: exactly one wins.
    const claims = await Promise.all([f.invigilator, f.invigilator2].map((p) => fetch(`${queue}/${urgent.id}/claim`, { method: "POST", headers: p.headers })));
    assert.deepEqual(claims.map((r) => r.status).sort(), [200, 409]);
    const winner = claims[0].status === 200 ? f.invigilator : f.invigilator2;
    const loser = winner === f.invigilator ? f.invigilator2 : f.invigilator;
    // Only the holder may act; a dismissal needs a reason.
    assert.equal((await fetch(`${queue}/${urgent.id}/resolve`, { method: "POST", headers: loser.headers, body: JSON.stringify({ action: "dismiss", reason: "fine" }) })).status, 409);
    assert.equal((await fetch(`${queue}/${urgent.id}/resolve`, { method: "POST", headers: winner.headers, body: JSON.stringify({ action: "dismiss" }) })).status, 400);
    assert.equal((await fetch(`${queue}/${urgent.id}/resolve`, { method: "POST", headers: winner.headers, body: JSON.stringify({ action: "shrug" }) })).status, 400);
    // An expired claim can be taken over.
    f.store.triageItems.get(urgent.id)!.claimUntil = Date.now() - 1;
    assert.equal((await fetch(`${queue}/${urgent.id}/claim`, { method: "POST", headers: loser.headers })).status, 200);
    const warned = await fetch(`${queue}/${urgent.id}/resolve`, { method: "POST", headers: loser.headers, body: JSON.stringify({ action: "warned", message: "Please show only your own screen." }) });
    assert.equal(warned.status, 200);
    const result = await warned.json();
    assert.equal(result.status, "resolved");
    assert.ok(result.command_id);
    assert.equal(f.store.commands.get(result.command_id)?.type, "WARN");
    assert.equal((await fetch(`${queue}/${urgent.id}/claim`, { method: "POST", headers: winner.headers })).status, 409, "resolved items cannot be claimed");
    assert.ok(f.store.audit.some((r) => r.action === "queue.claim"));
    assert.ok(f.store.audit.some((r) => r.action === "queue.warned" && (r.payload as any).itemId === urgent.id));

    // Escalation puts the item back on top for a lead invigilator; an invigilator cannot close it.
    assert.equal((await fetch(`${queue}/${older.id}/claim`, { method: "POST", headers: f.invigilator.headers })).status, 200);
    assert.equal((await fetch(`${queue}/${older.id}/resolve`, { method: "POST", headers: f.invigilator.headers, body: JSON.stringify({ action: "escalated", reason: "Candidate left twice" }) })).status, 200);
    const escalated = (await (await fetch(queue, { headers: f.lead.headers })).json()).items[0];
    assert.equal(escalated.id, older.id);
    assert.equal(escalated.escalated, true);
    assert.equal(escalated.claimed_by, null);
    // #111: an escalated item waits for a lead; an invigilator cannot claim it (and so cannot hold it).
    assert.equal((await fetch(`${queue}/${older.id}/claim`, { method: "POST", headers: f.invigilator.headers })).status, 403);
    assert.equal((await fetch(`${queue}/${older.id}/claim`, { method: "POST", headers: f.lead.headers })).status, 200);
    const paused = await fetch(`${queue}/${older.id}/resolve`, { method: "POST", headers: f.lead.headers, body: JSON.stringify({ action: "paused" }) });
    assert.equal(paused.status, 200);
    assert.equal(f.store.commands.get((await paused.json()).command_id)?.type, "EXAM_PAUSE");
    assert.equal((await (await fetch(queue, { headers: f.lead.headers })).json()).items.length, 0);
    const resolved = await (await fetch(`${queue}?status=resolved`, { headers: f.lead.headers })).json();
    assert.equal(resolved.items.length, 2);

    // A dismissed flag does not come back by itself; new evidence does.
    const again = ingestFinding(f.store, f.exam.id, finding(a.id, { type: "FACE_ABSENT", started_at: now - 10_000 }), Date.now());
    assert.equal(again.item, undefined);
    const repeat = ingestFinding(f.store, f.exam.id, finding(a.id, { type: "MULTIPLE_FACES" }), Date.now());
    assert.equal(repeat.item?.severity, "high");

    // Accepting a new phone placement is recorded for the worker to re-baseline.
    const phone = ingestFinding(f.store, f.exam.id, finding(c.id, { type: "PHONE_VIEW_CHANGED", started_at: Date.now() - 10 * 60_000 }), Date.now()).item!;
    assert.equal((await fetch(`${queue}/${phone.id}/claim`, { method: "POST", headers: f.invigilator.headers })).status, 200);
    assert.equal((await fetch(`${queue}/${phone.id}/resolve`, { method: "POST", headers: f.invigilator.headers, body: JSON.stringify({ action: "placement_accepted" }) })).status, 200);
    assert.ok(c.placementAcceptedAt);
    const state = await (await fetch(`${base}/exams/${f.exam.id}/worker/state`, { headers: workerHeaders(f.store, f.exam) })).json();
    assert.equal(state.sessions.find((s: { session_id: string }) => s.session_id === c.id).placement_accepted_at, c.placementAcceptedAt);
    assert.equal(JSON.stringify(state).includes("Candidate"), false, "worker state carries no names");
  } finally { await close(); }
});

test("queue: claims expire after the claim TTL", () => {
  const f = fixture(1);
  const item = ingestFinding(f.store, f.exam.id, finding(f.sessions[0].id, { type: "MULTIPLE_FACES" })).item!;
  const t0 = Date.now();
  const list = () => f.store.triageItems.get(item.id)!;
  // Through the module API: the second invigilator waits until the first claim lapses.
  return import("../src/triage.js").then(({ claimItem }) => {
    claimItem(f.store, f.invigilator.ctx, f.exam.id, item.id, t0);
    assert.throws(() => claimItem(f.store, f.invigilator2.ctx, f.exam.id, item.id, t0 + CLAIM_TTL_MS - 1), /Another invigilator/);
    claimItem(f.store, f.invigilator2.ctx, f.exam.id, item.id, t0 + CLAIM_TTL_MS + 1);
    assert.equal(list().claimedBy, f.invigilator2.id);
  });
});

// ---------------------------------------------------------------- spot checks and refresh

test("sampling: a random quiet candidate gets a low-priority spot check every interval; flagged candidates do not", () => {
  const f = fixture(3);
  const [flagged] = f.sessions;
  const t0 = Date.now();
  ingestFinding(f.store, f.exam.id, finding(flagged.id, { type: "MULTIPLE_FACES" }), t0);
  const interval = 5 * 60_000;
  assert.equal(triageDue(f.store, t0, 0), false, "spot checks off by default");
  assert.equal(triageDue(f.store, t0, interval), true);
  triageTick(f.store, t0, interval);
  const spot = () => [...f.store.triageItems.values()].filter((i) => i.kind === "spot_check");
  assert.equal(spot().length, 0, "the first interval only starts the clock");
  assert.equal(triageDue(f.store, t0 + 1_000, interval), false);
  triageTick(f.store, t0 + interval, interval);
  assert.equal(spot().length, 1);
  assert.equal(spot()[0].severity, "low");
  assert.notEqual(spot()[0].sessionId, flagged.id);
  triageTick(f.store, t0 + 2 * interval, interval);
  triageTick(f.store, t0 + 3 * interval, interval);
  assert.equal(spot().length, 2, "one per remaining quiet candidate; open ones are not repeated");
  assert.equal(new Set(spot().map((i) => i.sessionId)).size, 2);
  // The live wall sees the risk score; the queue sorts the spot checks last.
  assert.ok(f.store.snapshot(f.exam.id).sessions.find((s) => s.session_id === flagged.id)!.risk > 0);
});

test("refresh: an ongoing absence keeps growing until it reaches the queue; ended episodes decay", () => {
  const f = fixture(1);
  const [s] = f.sessions;
  const t0 = Date.now();
  ingestFinding(f.store, f.exam.id, finding(s.id, { started_at: t0 - 10_000, evidence: [] }), t0);
  assert.equal(f.store.triageItems.size, 0);
  assert.equal(triageDue(f.store, t0 + 1_000), false);
  assert.equal(triageDue(f.store, t0 + 31_000), true);
  triageTick(f.store, t0 + 31_000);
  assert.equal(f.store.triageItems.size, 0);
  triageTick(f.store, t0 + 4 * 60_000);
  assert.equal([...f.store.triageItems.values()].find((i) => i.kind === "alert")?.severity, "medium", "four minutes absent: 2 × 0.9 × 3 = 5.4");
  // Only the AI finding: no worker or laptop runs here, so their own findings (signals.test.ts) are left out.
  s.ai!.episodes = s.ai!.episodes.filter((e) => e.type === "FACE_ABSENT");
  evaluateSession(f.store, s, t0 + 4 * 60_000);
  const before = s.risk!.score;
  s.ai!.episodes[0].endedAt = t0 + 4 * 60_000;
  evaluateSession(f.store, s, t0 + 24 * 60_000);
  assert.ok(s.risk!.score < before / 3);
});

// ---------------------------------------------------------------- screen code check

test("screen-code check: current code is valid, a code from minutes ago is reported stale, others invalid", async () => {
  const f = fixture(1);
  const [s] = f.sessions;
  const { base, close } = await serve(f.store);
  const check = (code: string, observed_at = Date.now()) => fetch(`${base}/exams/${f.exam.id}/worker/screen-code-check`, {
    method: "POST", headers: workerHeaders(f.store, f.exam), body: JSON.stringify({ session_id: s.id, code, observed_at }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const now = Date.now();
    assert.deepEqual((await check("PPSC1:" + screenCode(f.store, s.id, now).code)).body, { valid: true, stale: false });
    assert.deepEqual((await check(screenCode(f.store, s.id, now - 5 * SCREEN_CODE_WINDOW_MS).code)).body, { valid: false, stale: true });
    assert.deepEqual((await check("ZZZZZZ")).body.valid, false);
    assert.equal((await check("x".repeat(65))).status, 400);
    const unauth = await fetch(`${base}/exams/${f.exam.id}/worker/screen-code-check`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: s.id, code: "AAAAAA", observed_at: now }) });
    assert.equal(unauth.status, 401);
  } finally { await close(); }
});
