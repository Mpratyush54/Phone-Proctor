import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { accrueClock, ANSWER_GRACE_MS, effectiveDeadline, finalizeForExamClose, HOLD_REVIEW_AFTER_MS, settleAssessments, startAssessmentForSession } from "../src/assessment.js";
import { ingestFinding, mintWorkerCredential, triageDue, triageTick } from "../src/triage.js";
import { applyWebhook, screenCode, SCREEN_CODE_SKEW_MS, SCREEN_CODE_WINDOW_MS, verifyScreenCode } from "../src/media.js";
import { checkRecord, checksTick, completeCheck, requiredSteps, startCheck, WORKER_VERDICT_TIMEOUT_MS, workerChecks } from "../src/prechecks.js";
import { tickDue } from "../src/worker.js";
import { policySchema, SECURE_DEFAULT_POLICY } from "../src/validation.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * Regression tests for the exam-flow findings of #118 (correctness and red-team judges). Each test
 * names the finding it guards; the original reproductions were judge.test.ts, judge2.test.ts and
 * redteam/attack.ts.
 */

const PAPER = { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
  questions: [{ type: "written" as const, prompt: "Q-A" }, { type: "written" as const, prompt: "Q-B" }, { type: "written" as const, prompt: "Q-C" }] };

type Session = NonNullable<ReturnType<Store["sessions"]["get"]>>;

/** An open exam with `count` candidates, each in the exam with a started attempt (no HTTP). */
function exam(policy: Record<string, unknown>, count = 1) {
  const store = new Store("flow-118");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const created = store.createExam(ctx, "F118-" + randomUUID().slice(0, 8), "Flow", policy);
  store.assessments.set(created.id, PAPER);
  store.importRoster(ctx, created.id, Array.from({ length: count }, (_, i) => ({ student_external_id: `s${i}`, display_name: `Cand ${i}` })));
  store.openExam(ctx, created.id);
  const candidates = [...store.enrollments.values()].filter((e) => e.examId === created.id).map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    grantConsent(store, session.id, laptop.device_credential_id); // #123
    store.agentCapabilities.set(session.id, { allowed: ["camera", "screen", "microphone"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
    store.candidateAccess.set(enrollment.id, { codeHash: "used", codeExpires: 0, browserHash: "joined", browserExpires: Date.now() + 3_600_000, deviceId: laptop.device_credential_id });
    return { enrollment, laptop, session };
  });
  const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const start = (session: Session) => {
    session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
    startAssessmentForSession(store, session.id, true);
    const attempt = store.examAttempts.get(session.enrollmentId)!;
    assert.ok(attempt, "attempt started");
    return attempt;
  };
  return { store, ctx, exam: created, candidates, staff, staffHeaders, start };
}

async function serve(store: Store, env: Record<string, string> = {}) {
  const live = new LiveDesk(store);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test", ...env }), store, live));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const call = async (method: string, url: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + url, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
  };
  const close = async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); };
  return { base, call, close };
}

const device = (c: { refresh_token: string; device_credential_id: string }) => ({ authorization: `Bearer ${c.refresh_token}`, "x-device-credential-id": c.device_credential_id });

/** Join the candidate page for one candidate of `exam()` over HTTP. */
async function join(f: ReturnType<typeof exam>, call: Awaited<ReturnType<typeof serve>>["call"], index = 0) {
  const c = f.candidates[index];
  const issued = await call("POST", `/exams/${f.exam.id}/candidate-codes`, f.staffHeaders, { enrollmentId: c.enrollment.id });
  assert.equal(issued.status, 201);
  const open = await call("POST", `/desktop/${c.session.id}/open`, device(c.laptop));
  assert.equal(open.status, 200);
  const proof = open.body.desktop_proof;
  const joined = await call("POST", "/candidate/join", { "x-exam-desktop": proof }, { code: issued.body.code });
  assert.equal(joined.status, 200);
  return { "x-exam-desktop": proof, cookie: joined.headers.get("set-cookie")!.split(";")[0], "x-candidate-csrf": joined.body.csrf };
}

const clockItems = (store: Store, sessionId: string) => [...store.triageItems.values()].filter((i) => i.sessionId === sessionId && i.types.includes("CLOCK_HOLD_REVIEW") && i.status === "open");

// ---------------------------------------------------------------- 1. removed candidates (F1)

test("#118.1 a kicked candidate with saved answers is finalized with reason `removed` and told so honestly", async () => {
  const f = exam({ camera: true, prechecks: false });
  const { call, close } = await serve(f.store);
  try {
    const h = await join(f, call);
    const attempt = f.start(f.candidates[0].session);
    const saved = await call("PATCH", "/candidate/answer", h, { number: 0, version: attempt.version, value: "Saved work" });
    assert.equal(saved.status, 200);
    f.store.acceptCommand(f.ctx, f.candidates[0].session.id, "KICK", "kick-1", {});
    // Before the worker runs: not "no answers to submit".
    const pending = await call("GET", "/candidate/assessment", h);
    assert.equal(pending.body.state, "removed");
    settleAssessments(f.store);
    assert.equal(attempt.receipt?.reason, "removed", "the saved answers are finalized");
    assert.equal(f.candidates[0].session.desired, "BLOCKED", "the session stays removed, not ended");
    const view = await call("GET", "/candidate/assessment", h);
    assert.equal(view.body.state, "removed");
    assert.deepEqual(view.body.completed, [0]);
    assert.equal(view.body.receipt.reason, "removed");
  } finally { await close(); }
});

test("#118.1 an ended session with an unfinalized attempt is `finalizing`, never 'no answers to submit'", async () => {
  const f = exam({ camera: true, prechecks: false });
  const { call, close } = await serve(f.store);
  try {
    const h = await join(f, call);
    const attempt = f.start(f.candidates[0].session);
    await call("PATCH", "/candidate/answer", h, { number: 0, version: attempt.version, value: "Saved" });
    const s = f.candidates[0].session;
    s.desired = "ENDED"; s.observed = "ENDED";
    const view = await call("GET", "/candidate/assessment", h);
    assert.equal(view.body.state, "finalizing");
  } finally { await close(); }
});

// ---------------------------------------------------------------- 2. holds and the cap (F2)

test("#118.2 a staff pause past the cap is never auto-submitted; staff are alerted and the credit is recorded when it ends", () => {
  const f = exam({ camera: true, max_clock_extension_minutes: 1, prechecks: false });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = attempt.startedAt;
  settleAssessments(f.store, t0 + 1_000);
  s.desired = "PAUSED"; s.observed = "PAUSED";
  settleAssessments(f.store, t0 + 2_000);
  const late = attempt.deadline + 60_000 + ANSWER_GRACE_MS + 1_000;
  settleAssessments(f.store, late);
  assert.equal(attempt.receipt, undefined, "a paused candidate is not submitted while staff hold the attempt");
  const items = clockItems(f.store, s.id);
  assert.equal(items.length, 1, "staff get a queue item at the cap");
  assert.equal(items[0].severity, "high");
  // #125: the console words the decision from facts (Resume / End), not from the text. The merge with #121 adds which hold it is (lost supervision is worded apart).
  assert.deepEqual(items[0].review, { pausedSince: attempt.hold!.since, capMs: 60_000, holdReason: "paused_by_staff" });
  // Not due every tick while it stays paused (a full checkpoint per second otherwise).
  assert.equal(tickDue(f.store, late + 5_000), false);
  // Ending the paused session finalizes it with the hold closed and its (capped) credit on record.
  s.desired = "ENDED"; s.observed = "ENDED";
  settleAssessments(f.store, late + 10_000);
  assert.equal(attempt.receipt?.reason, "session_ended");
  assert.equal(attempt.hold, undefined, "finalize closes the open hold");
  assert.equal(attempt.creditedMs, 60_000, "the credit actually given is recorded");
  assert.equal(attempt.adjustments?.length, 1);
  assert.ok(attempt.adjustments![0].capReached);
  assert.ok((s.timeline ?? []).some((e) => e.event_type === "EXAM_CLOCK_ADJUSTED" && e.details?.credited_ms === 60_000));
});

test("#118.2 closing the exam closes an open hold first, so its credit is recorded", () => {
  const f = exam({ camera: true, prechecks: false });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = attempt.startedAt;
  settleAssessments(f.store, t0 + 1_000);
  s.desired = "PAUSED"; s.observed = "PAUSED";
  settleAssessments(f.store, t0 + 2_000);
  // Finalized while the session is still paused: finalize itself must close the hold.
  finalizeForExamClose(f.store, f.exam.id, t0 + 5_000);
  assert.equal(attempt.receipt?.reason, "exam_closed");
  assert.equal(attempt.hold, undefined);
  assert.equal(attempt.adjustments?.length, 1);
});

// ---------------------------------------------------------------- 3. stranded AI episodes (F3)

test("#118.3 open AI episodes on an ended session are closed once and triage stops ticking for it", () => {
  const f = exam({ camera: true, prechecks: false });
  const s = f.candidates[0].session;
  f.start(s);
  const now = Date.now();
  ingestFinding(f.store, f.exam.id, { finding_id: "finding-0001", episode_id: "episode-0001", session_id: s.id, type: "FACE_ABSENT",
    phase: "start", confidence: 1, started_at: now - 1000, evidence: [], detector: { name: "d", version: "1" } }, now);
  assert.ok(s.risk!.score > 0);
  s.desired = "ENDED"; s.observed = "ENDED";
  const later = now + 48 * 3600_000;
  assert.equal(triageDue(f.store, later), true, "the open episode must be closed once");
  triageTick(f.store, later);
  assert.ok(s.ai!.episodes.every((e) => e.endedAt !== undefined), "the episode is closed");
  assert.equal(triageDue(f.store, later + RISK_TICK), false, "nothing more to do for an ended session");
});

const RISK_TICK = 31_000;

test("#118.3 triage skips sessions of a closed exam and removed sessions, and never queues them", () => {
  const f = exam({ camera: true, prechecks: false }, 2);
  const [a, b] = f.candidates.map((c) => c.session);
  f.start(a); f.start(b);
  const now = Date.now();
  for (const s of [a, b]) {
    ingestFinding(f.store, f.exam.id, { finding_id: "finding-" + s.id.slice(0, 8), episode_id: "episode-" + s.id.slice(0, 8), session_id: s.id, type: "FACE_ABSENT",
      phase: "instant", confidence: 1, started_at: now - 1000, evidence: [], detector: { name: "d", version: "1" } }, now);
  }
  b.desired = "BLOCKED";
  f.store.exams.get(f.exam.id)!.status = "CLOSED";
  assert.equal(triageDue(f.store, now + RISK_TICK), false, "closed exam: no risk refresh");
  f.store.exams.get(f.exam.id)!.status = "OPEN";
  const before = f.store.triageItems.size;
  triageTick(f.store, now + RISK_TICK);
  assert.ok(![...f.store.triageItems.values()].slice(before).some((i) => i.sessionId === b.id), "a removed session is not queued");
});

// ---------------------------------------------------------------- 4. running counters (F4)

test("#118.4 submissions count disconnects and phone events with running counters, not the capped timeline", async () => {
  const f = exam({ camera: true, prechecks: false });
  const s = f.candidates[0].session;
  f.start(s);
  for (let i = 0; i < 5; i++) f.store.recordServerEvent(s.id, "DISCONNECTED", { reason: "x" });
  for (let i = 0; i < 3; i++) f.store.recordServerEvent(s.id, "PHONE_LOST", {});
  f.store.recordServerEvent(s.id, "PHONE_UNPAIRED", {});
  for (let i = 0; i < 500; i++) f.store.recordServerEvent(s.id, "AI_FLAG", { type: "FACE_ABSENT" });
  assert.ok(!(s.timeline ?? []).some((e) => e.event_type === "DISCONNECTED"), "the timeline wrapped");
  const { call, close } = await serve(f.store);
  try {
    const r = await call("GET", `/exams/${f.exam.id}/submissions`, f.staffHeaders);
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].capabilities.connection.disconnected, 5);
    assert.equal(r.body.items[0].capabilities.phone.lost, 3);
    assert.equal(r.body.items[0].capabilities.phone.unpaired, 1);
  } finally { await close(); }
});

// ---------------------------------------------------------------- 5. offline credit abuse (red team C)

test("#118.5 a lone candidate's outage is not credited automatically: queued after 60 s, credited only on staff approval", async () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = Date.now();
  const deadline = attempt.deadline;
  accrueClock(f.store, attempt, t0);
  s.connectivity = "offline";
  accrueClock(f.store, attempt, t0 + 1000);
  assert.equal(attempt.hold?.reason, "device_offline");
  assert.equal(attempt.hold?.confirmed, undefined, "one candidate offline is not a confirmed outage");
  // While offline, nobody is auto-submitted (provisional time) and staff are told after a minute.
  assert.equal(clockItems(f.store, s.id).length, 0);
  assert.equal(tickDue(f.store, t0 + 1000 + HOLD_REVIEW_AFTER_MS), true);
  settleAssessments(f.store, t0 + 1000 + HOLD_REVIEW_AFTER_MS);
  assert.equal(clockItems(f.store, s.id).length, 1, "an unapproved hold over 60 s is queued");
  assert.equal(clockItems(f.store, s.id)[0].review?.offlineMs, HOLD_REVIEW_AFTER_MS, "the offline time is sent as a number");
  assert.doesNotMatch(clockItems(f.store, s.id)[0].reason, /\d+ min/, "no duration in the stored text");
  s.connectivity = "online";
  accrueClock(f.store, attempt, t0 + 25 * 60_000);
  assert.equal(attempt.deadline, deadline, "25 minutes offline are not added back on their own");
  assert.equal(attempt.creditedMs ?? 0, 0);
  assert.ok(attempt.pendingCredits!.length === 1 && attempt.pendingCredits![0].ms > 24 * 60_000);
  const { call, close } = await serve(f.store);
  try {
    const denied = await call("POST", `/sessions/${s.id}/exam-clock`, {}, { action: "approve_credit" });
    assert.equal(denied.status, 401, "staff only");
    const approved = await call("POST", `/sessions/${s.id}/exam-clock`, f.staffHeaders, { action: "approve_credit", reason: "Confirmed with the candidate's ISP" });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(attempt.deadline, deadline + 24 * 60_000 + 59_000, "approved time is added back");
    assert.equal(approved.body.pending_ms, 0);
    // #142: the staff reason is on the session timeline (erased with it); the access log holds its fingerprint.
    const clockEntry = f.store.audit.find((row) => row.action === "exam_clock.approve_credit")!;
    const why = "Confirmed with the candidate's ISP";
    assert.ok(!JSON.stringify(clockEntry.payload).includes(why), "no staff free text in the access log");
    assert.deepEqual([(clockEntry.payload as any).reason_sha256, (clockEntry.payload as any).reason_length],
      [createHash("sha256").update(why, "utf8").digest("hex"), why.length]);
    assert.equal(s.timeline!.findLast((e) => e.event_type === "EXAM_CLOCK_ADJUSTED")!.details!.note, why);
    const again = await call("POST", `/sessions/${s.id}/exam-clock`, f.staffHeaders, { action: "approve_credit" });
    assert.equal(again.status, 409, "nothing left to approve");
  } finally { await close(); }
});

test("#118.5 / #124.3 a gateway-wide drop is a confirmed outage, credited automatically; a small exam's drop is not", () => {
  // 3 of 4 candidates of a small exam: per-session review, never exam-scoped confirmation (#124).
  const small = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 }, 4);
  const few = small.candidates.map((c) => small.start(c.session));
  const s0 = Date.now();
  for (const a of few) accrueClock(small.store, a, s0);
  for (const c of small.candidates.slice(0, 3)) { c.session.connectivity = "offline"; small.store.syncExamClock(c.session.id, s0 + 1000); }
  assert.ok(few.slice(0, 3).every((a) => a.hold?.reason === "device_offline" && a.hold.confirmed === undefined), "3 of 4 offline together is not confirmed");

  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 }, 24);
  const attempts = f.candidates.map((c) => f.start(c.session));
  const t0 = Date.now();
  for (const a of attempts) accrueClock(f.store, a, t0);
  for (const c of f.candidates.slice(0, 20)) { c.session.connectivity = "offline"; f.store.syncExamClock(c.session.id, t0 + 1000); }
  assert.ok(attempts.slice(0, 20).every((a) => a.hold?.confirmed === true), "20 of 24 offline together");
  const before = attempts[0].deadline;
  for (const c of f.candidates.slice(0, 20)) { c.session.connectivity = "online"; f.store.syncExamClock(c.session.id, t0 + 301_000); }
  assert.equal(attempts[0].deadline, before + 300_000, "a confirmed outage is credited");
  assert.equal(clockItems(f.store, f.candidates[0].session.id).length, 0, "nothing for staff to approve");
});

test("#118.5 a device still offline after a server outage is part of that outage and credited", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = Date.now();
  attempt.lastAccruedAt = t0;
  const restarted = new Store("flow-118");
  Object.assign(restarted, f.store);
  restarted.serverAliveAt = t0;
  s.connectivity = "offline";
  accrueClock(restarted, attempt, t0 + 60_000);
  assert.equal(attempt.hold?.reason, "device_offline");
  assert.equal(attempt.hold?.confirmed, true);
});

test("#118.5 short unconfirmed outages add up to a queue item and are not credited", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  let t = Date.now();
  accrueClock(f.store, attempt, t);
  for (let i = 0; i < 3; i++) {
    s.connectivity = "offline"; accrueClock(f.store, attempt, t += 1000);
    s.connectivity = "online"; accrueClock(f.store, attempt, t += 25_000);
  }
  assert.equal(attempt.creditedMs ?? 0, 0);
  assert.equal(clockItems(f.store, s.id).length, 1, "75 s of short cuts reach staff");
});

test("#118.5 a long outage needs a fresh room scan and placement check before the paper reopens", async () => {
  const f = exam({ camera: true, phone_evidence: true, prechecks: { required: ["room_scan", "placement"] }, rescan_after_offline_seconds: 120 });
  const c = f.candidates[0];
  const s = c.session;
  const phone = f.store.redeemPhonePairing(s.id, f.store.issuePairingToken(f.ctx, s.id).token);
  grantConsent(f.store, s.id, phone.device_credential_id);
  const attempt = f.start(s);
  // Pre-exam checks passed before the start.
  for (const step of ["room_scan", "placement"] as const) {
    (s as Session & { checks?: Record<string, unknown> }).checks ??= {};
    (s as Session & { checks: Record<string, unknown> }).checks[step] = { state: "passed", attempt: 1, decidedAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000 };
  }
  const t0 = Date.now();
  accrueClock(f.store, attempt, t0);
  s.connectivity = "offline"; accrueClock(f.store, attempt, t0 + 1000);
  s.connectivity = "online"; accrueClock(f.store, attempt, t0 + 1000 + 180_000);
  assert.ok(attempt.gates?.rescan_required, "re-scan required after 3 minutes offline");
  assert.equal(attempt.hold?.reason, "rescan_required", "the clock stays stopped (credited) while the re-scan is done");
  assert.equal(checkRecord(s, "room_scan").state, "pending");
  assert.equal(checkRecord(s, "placement").state, "pending");
  const { call, close } = await serve(f.store);
  try {
    const h = await join(f, call);
    const view = await call("GET", "/candidate/assessment", h);
    assert.equal(view.body.state, "paused");
    assert.equal(view.body.pauseReason, "rescan_required");
    assert.equal(view.body.question, undefined, "no question while the re-scan is pending");
    // The phone may redo the steps in the middle of the exam.
    const started = await call("POST", `/sessions/${s.id}/checks/room_scan/start`, device(phone));
    assert.equal(started.status, 200, JSON.stringify(started.body));
  } finally { await close(); }
  const since = attempt.gates!.rescan_required!;
  (s as Session & { checks: Record<string, unknown> }).checks.room_scan = { ...checkRecord(s, "room_scan"), state: "passed", decidedAt: since + 1 };
  settleAssessments(f.store, since + 2);
  assert.ok(attempt.gates?.rescan_required, "both steps must pass again");
  (s as Session & { checks: Record<string, unknown> }).checks.placement = { ...checkRecord(s, "placement"), state: "passed", decidedAt: since + 3 };
  settleAssessments(f.store, since + 4);
  assert.equal(attempt.gates?.rescan_required, undefined, "the paper reopens once both checks passed again");
  assert.equal(attempt.hold, undefined);
});

test("#118.5 the candidate page cannot fetch questions ahead: at most one past the furthest reached", async () => {
  const f = exam({ camera: true, prechecks: false });
  const { call, close } = await serve(f.store);
  try {
    const h = await join(f, call);
    f.start(f.candidates[0].session);
    assert.equal((await call("GET", "/candidate/assessment?number=0", h)).body.question.prompt.length > 0, true);
    const ahead = await call("GET", "/candidate/assessment?number=2", h);
    assert.equal(ahead.status, 409, "question 3 before question 2 is refused");
    assert.equal(ahead.body.question, undefined);
    const attempt = f.store.examAttempts.get(f.candidates[0].enrollment.id)!;
    const leak = await call("PATCH", "/candidate/answer", h, { number: 2, version: attempt.version, value: "x" });
    assert.equal(leak.status, 409, "an answer to an unseen question cannot be used to read it");
    // Next question is a write (#121 J3): POST /candidate/open records how far the candidate got.
    assert.equal((await call("POST", "/candidate/open", h, { number: 2 })).status, 409, "opening is one ahead at most too");
    assert.equal((await call("POST", "/candidate/open", h, { number: 1 })).status, 200, "Next works");
    assert.equal((await call("POST", "/candidate/open", h, { number: 2 })).status, 200);
    assert.equal((await call("GET", "/candidate/assessment?number=2", h)).status, 200, "a reached question can be read");
    assert.equal((await call("GET", "/candidate/assessment?number=0", h)).status, 200, "Previous works");
  } finally { await close(); }
});

// ---------------------------------------------------------------- 6. phone loss (red team C)

test("#118.6 unpairing the phone mid-exam locks the paper with a credited phone_lost hold until it is back and placement re-accepted", async () => {
  const f = exam({ camera: true, phone_evidence: true, prechecks: false });
  const c = f.candidates[0];
  const s = c.session;
  const phone = f.store.redeemPhonePairing(s.id, f.store.issuePairingToken(f.ctx, s.id).token);
  grantConsent(f.store, s.id, phone.device_credential_id);
  const { call, close } = await serve(f.store);
  try {
    const h = await join(f, call);
    const attempt = f.start(s);
    accrueClock(f.store, attempt, Date.now());
    const up = await call("POST", `/sessions/${s.id}/phone-unpair`, device(phone));
    assert.ok(up.status === 200 || up.status === 204, String(up.status));
    assert.equal(tickDue(f.store), true, "the worker must act on the unpaired phone");
    settleAssessments(f.store);
    assert.ok(attempt.gates?.phone_lost, "phone gate set");
    assert.equal(attempt.hold?.reason, "phone_lost");
    const answer = await call("PATCH", "/candidate/answer", h, { number: 0, version: attempt.version, value: "after phone gone" });
    assert.equal(answer.status, 409, "the paper is locked while the phone is gone");
    const view = await call("GET", "/candidate/assessment", h);
    assert.equal(view.body.state, "paused");
    assert.equal(view.body.pauseReason, "phone_lost");
    assert.equal(view.body.clockStopped, true);
    // Re-pair alone is not enough: placement must be accepted again.
    f.store.redeemPhonePairing(s.id, f.store.issuePairingToken(f.ctx, s.id).token);
    settleAssessments(f.store);
    assert.ok(attempt.gates?.phone_lost, "still waiting for the placement");
    s.placementAcceptedAt = Date.now() + 5;
    settleAssessments(f.store, Date.now() + 10);
    assert.equal(attempt.gates?.phone_lost, undefined);
    assert.equal(attempt.hold, undefined);
    assert.ok(attempt.adjustments!.some((a) => a.reason === "phone_lost" && a.creditedMs > 0), "phone_lost time is credited");
  } finally { await close(); }
});

test("#118.6 a phone that stops polling locks the paper; staff can override the gate", async () => {
  const f = exam({ camera: true, phone_evidence: true, prechecks: false });
  const s = f.candidates[0].session;
  const phone = f.store.redeemPhonePairing(s.id, f.store.issuePairingToken(f.ctx, s.id).token);
  grantConsent(f.store, s.id, phone.device_credential_id);
  const attempt = f.start(s);
  const t0 = Date.now();
  f.store.notePhoneSeen(s.id, phone.device_credential_id, t0);
  settleAssessments(f.store, t0 + 25_000);
  assert.equal(s.phoneLost, true);
  assert.ok(attempt.gates?.phone_lost, "a lost phone locks the paper in the same tick");
  const { call, close } = await serve(f.store);
  try {
    const r = await call("POST", `/sessions/${s.id}/exam-clock`, f.staffHeaders, { action: "release_phone", reason: "Phone battery died; watching the webcam" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(attempt.gates?.phone_lost, undefined);
    settleAssessments(f.store, Date.now() + 30_000);
    assert.equal(attempt.gates?.phone_lost, undefined, "the override holds while the same loss continues");
  } finally { await close(); }
});

test("#118.6 without a phone requirement, losing the phone does not lock the paper", () => {
  const f = exam({ camera: true, phone_evidence: false, prechecks: false });
  const s = f.candidates[0].session;
  const phone = f.store.redeemPhonePairing(s.id, f.store.issuePairingToken(f.ctx, s.id).token);
  grantConsent(f.store, s.id, phone.device_credential_id);
  const attempt = f.start(s);
  f.store.unpairPhone(s.id, phone.device_credential_id);
  settleAssessments(f.store);
  assert.equal(attempt.gates?.phone_lost, undefined);
});

// ---------------------------------------------------------------- 7. pre-checks need media evidence (red team B)

test("#118.7 gaze_calibration and voice_sample wait for the worker's verdict on the media, else go to review", () => {
  const f = exam({ camera: true, microphone: true, phone_evidence: false, prechecks: true });
  const s = f.candidates[0].session;
  for (const [step, ms] of [["gaze_calibration", 9_000], ["voice_sample", 4_000]] as const) {
    const t = Date.now();
    startCheck(f.store, s, step, "laptop", t);
    const record = completeCheck(f.store, s, step, "laptop", {}, undefined, t + ms);
    assert.equal(record.state, "submitted", `${step} does not pass on its window alone`);
    assert.ok(workerChecks(s).filter((c) => c.step === step).length === 1, "listed once for the worker");
  }
  checksTick(f.store, Date.now() + 20_000 + WORKER_VERDICT_TIMEOUT_MS);
  assert.equal(checkRecord(s, "gaze_calibration").state, "needs_review");
  assert.equal(checkRecord(s, "voice_sample").state, "needs_review");
});

test("#118.7 the worker's verdict decides gaze_calibration and voice_sample", async () => {
  const f = exam({ camera: true, microphone: true, phone_evidence: false, prechecks: true });
  const s = f.candidates[0].session;
  const t = Date.now() - 10_000;
  startCheck(f.store, s, "voice_sample", "laptop", t);
  completeCheck(f.store, s, "voice_sample", "laptop", {}, undefined, t + 4_000);
  const { call, close } = await serve(f.store);
  try {
    const W = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}` };
    const r = await call("POST", `/exams/${f.exam.id}/worker/check-results`, W,
      { session_id: s.id, step: "voice_sample", verdict: "pass", reasons: ["speech_present", "speech_ms:2400"], detector_version: "t", attempt: 1, started_at: t });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(checkRecord(s, "voice_sample").state, "passed");
  } finally { await close(); }
});

test("#118.7 pair_phone passes on its own once the phone camera track is live; without media it needs review", async () => {
  const live = exam({ camera: true, phone_evidence: true, media_transport: "livekit", prechecks: true });
  const s = live.candidates[0].session;
  const phone = live.store.redeemPhonePairing(s.id, live.store.issuePairingToken(live.ctx, s.id).token);
  grantConsent(live.store, s.id, phone.device_credential_id);
  s.desired = "READY"; s.observed = "READY";
  applyWebhook(live.store, { event: "track_published", id: "EV_1", createdAt: Math.floor(Date.now() / 1000),
    room: { name: `exam-${live.exam.id}` }, participant: { identity: `${s.id}:${phone.device_credential_id}:phone`, sid: "PA_1" },
    track: { sid: "TR_1", source: "CAMERA" } } as never);
  assert.equal(checkRecord(s, "pair_phone").state, "passed", "the phone app does not need to call it");

  const preview = exam({ camera: true, phone_evidence: true, prechecks: true });
  const p = preview.candidates[0].session;
  const phone2 = preview.store.redeemPhonePairing(p.id, preview.store.issuePairingToken(preview.ctx, p.id).token);
  grantConsent(preview.store, p.id, phone2.device_credential_id);
  const { call, close } = await serve(preview.store);
  try {
    assert.equal((await call("POST", `/sessions/${p.id}/checks/pair_phone/start`, device(phone2))).status, 200);
    const done = await call("POST", `/sessions/${p.id}/checks/pair_phone/complete`, device(phone2), {});
    assert.equal(done.status, 200, "the phone call path still works");
    assert.equal(done.body.state, "needs_review", "no media evidence without LiveKit: a person checks");
  } finally { await close(); }
});

test("#118.7 beacon_sync never passes on the laptop's own BEACON_PLAYED", () => {
  const byDefault = exam({ camera: true, audio_beacon: true, phone_evidence: true, prechecks: true });
  assert.ok(!requiredSteps(byDefault.store, byDefault.exam.id).includes("beacon_sync"), "not required by default until the phone mic hears it");
  const listed = exam({ camera: true, audio_beacon: true, prechecks: { required: ["beacon_sync"] } });
  const s = listed.candidates[0].session;
  listed.store.ingestEvent(s.id, 1, randomUUID(), "a".repeat(64), { event_type: "BEACON_PLAYED", at: Date.now() });
  assert.equal(checkRecord(s, "beacon_sync").state, "needs_review");
});

// ---------------------------------------------------------------- 8. screen code (red team E)

test("#118.8 a screen code is valid for its own window plus a short skew, never the whole previous window", () => {
  const store = new Store("sc");
  const id = randomUUID();
  assert.ok(SCREEN_CODE_WINDOW_MS <= 6_000);
  assert.ok(SCREEN_CODE_SKEW_MS <= 2_000);
  const windowStart = Math.floor(Date.now() / SCREEN_CODE_WINDOW_MS) * SCREEN_CODE_WINDOW_MS;
  const previous = screenCode(store, id, windowStart - 1).code;
  assert.equal(verifyScreenCode(store, id, previous, windowStart + SCREEN_CODE_SKEW_MS - 1), true, "within the skew");
  assert.equal(verifyScreenCode(store, id, previous, windowStart + SCREEN_CODE_SKEW_MS), false, "after the skew");
  assert.equal(verifyScreenCode(store, id, screenCode(store, id, windowStart).code, windowStart + SCREEN_CODE_WINDOW_MS - 1), true);
  // A relay with ~10 s lag fails.
  assert.equal(verifyScreenCode(store, id, screenCode(store, id, windowStart).code, windowStart + 10_000), false);
});

test("#118.8 where the managed-desktop gateway is configured, the laptop credential alone cannot fetch the screen code", async () => {
  const f = exam({ camera: true, screen: true, phone_evidence: true, prechecks: false });
  const c = f.candidates[0];
  c.session.desired = "READY"; c.session.observed = "READY";
  const key = "g".repeat(32), fingerprint = "a".repeat(40);
  f.store.devices.get(c.laptop.device_credential_id)!.managedFingerprint = fingerprint;
  const { call, close } = await serve(f.store, { DESKTOP_GATEWAY_KEY: key });
  try {
    const bare = await call("GET", `/desktop/${c.session.id}/screen-code`, device(c.laptop));
    assert.equal(bare.status, 403, "plain HTTP with the laptop credential from any machine");
    const wrong = await call("GET", `/desktop/${c.session.id}/screen-code`, { ...device(c.laptop), "x-desktop-gateway-key": key, "x-desktop-client-fingerprint": "b".repeat(40) });
    assert.equal(wrong.status, 403, "another managed computer");
    const bound = await call("GET", `/desktop/${c.session.id}/screen-code`, { ...device(c.laptop), "x-desktop-gateway-key": key, "x-desktop-client-fingerprint": fingerprint });
    assert.equal(bound.status, 200);
    assert.equal(bound.body.window_ms, SCREEN_CODE_WINDOW_MS);
  } finally { await close(); }
});

// ---------------------------------------------------------------- 9. secure defaults (red team A)

test("#118.9 a policy without `prechecks` gets the secure default list; an exam created without a policy gets the secure default policy", async () => {
  const f = exam({ camera: true, screen: true, phone_evidence: true });
  assert.deepEqual(requiredSteps(f.store, f.exam.id), ["pair_phone", "id_face", "room_scan", "desk_sweep", "ear_check", "placement", "gaze_calibration"]);
  const off = exam({ camera: true, prechecks: false });
  assert.deepEqual(requiredSteps(off.store, off.exam.id), [], "`prechecks: false` still turns them off");
  assert.equal(policySchema.safeParse(SECURE_DEFAULT_POLICY).success, true);
  assert.equal(SECURE_DEFAULT_POLICY.phone_evidence, true);
  assert.equal(SECURE_DEFAULT_POLICY.audio_beacon, true);
  const { call, close } = await serve(f.store);
  try {
    const created = await call("POST", "/exams", f.staffHeaders, { code: "DEF-118", title: "Defaults" });
    assert.ok(created.status === 200 || created.status === 201, JSON.stringify(created.body));
    const policy = f.store.policies.get(f.store.exams.get(created.body.id)!.policyId!)!.body as Record<string, unknown>;
    assert.equal(policy.phone_evidence, true);
    assert.equal(policy.audio_beacon, true);
    assert.equal(policy.prechecks, true);
    assert.ok(requiredSteps(f.store, created.body.id).includes("room_scan"));
  } finally { await close(); }
});

// ---------------------------------------------------------------- deadline sanity

test("#118 an open unconfirmed outage still holds the deadline provisionally (nobody is submitted while offline)", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = Date.now();
  accrueClock(f.store, attempt, t0);
  s.connectivity = "offline";
  accrueClock(f.store, attempt, t0 + 1);
  assert.equal(effectiveDeadline(f.store, attempt, t0 + 1 + 10 * 60_000), attempt.deadline + 10 * 60_000);
  settleAssessments(f.store, attempt.deadline + ANSWER_GRACE_MS + 60_000);
  assert.equal(attempt.receipt, undefined);
});
