import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { accrueClock, ANSWER_GRACE_MS, decideClock, HOLD_REVIEW_AFTER_MS, settleAssessments, startAssessmentForSession } from "../src/assessment.js";
import { installSupervision, SUPERVISION_GRACE_MS } from "../src/supervision.js";
import { tickDue } from "../src/worker.js";
import { mintWorkerCredential, triageTick } from "../src/triage.js";
import { SIGNAL_TIMING, signalsDue, signalsTick } from "../src/signals.js";

/**
 * Follow-ups of #121: the exam clock past the time-back limit when live supervision is lost
 * (item 1) and laptop-reported interruptions credited only when confirmed (item 2).
 */

const PAPER = { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
  questions: [{ type: "written" as const, prompt: "Q-A" }, { type: "written" as const, prompt: "Q-B" }] };

type Session = NonNullable<ReturnType<Store["sessions"]["get"]>>;

function exam(policy: Record<string, unknown>, count = 1) {
  const store = new Store("followups-121");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const created = store.createExam(ctx, "F121-" + randomUUID().slice(0, 8), "Follow-ups", policy);
  store.assessments.set(created.id, PAPER);
  store.importRoster(ctx, created.id, Array.from({ length: count }, (_, i) => ({ student_external_id: `s${i}`, display_name: `Cand ${i}` })));
  store.openExam(ctx, created.id);
  const candidates = [...store.enrollments.values()].filter((e) => e.examId === created.id).map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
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

async function serve(store: Store) {
  const live = new LiveDesk(store);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store, live));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const call = async (method: string, url: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + url, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
  };
  const close = async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); };
  return { call, close };
}

const device = (c: { refresh_token: string; device_credential_id: string }) => ({ authorization: `Bearer ${c.refresh_token}`, "x-device-credential-id": c.device_credential_id });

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

// ---------------------------------------------------------------- 1. supervision lost past the cap

test("#121.1 supervision lost past the time-back limit is never auto-submitted; staff get a CLOCK_HOLD_REVIEW item", () => {
  const f = exam({ camera: true, max_clock_extension_minutes: 1, prechecks: false });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = attempt.startedAt;
  let covered = true;
  installSupervision(f.store, () => covered, { now: t0 });
  settleAssessments(f.store, t0 + 1_000);
  covered = false;
  const lapse = t0 + 1_000 + SUPERVISION_GRACE_MS;
  settleAssessments(f.store, lapse);
  assert.equal(attempt.hold?.reason, "supervision_lost");
  assert.equal(clockItems(f.store, s.id).length, 0, "nothing for staff while inside the limit");
  // Long past the original deadline plus the 1-minute limit: still not submitted.
  const late = attempt.deadline + 60_000 + ANSWER_GRACE_MS + 10 * 60_000;
  settleAssessments(f.store, late);
  assert.equal(attempt.receipt, undefined, "a candidate locked out by lost coverage is not submitted on time");
  assert.equal(attempt.hold?.reason, "supervision_lost", "the clock stays stopped");
  const items = clockItems(f.store, s.id);
  assert.equal(items.length, 1, "staff get a queue item at the limit");
  assert.equal(items[0].severity, "high");
  assert.match(items[0].reason ?? "", /supervision/i);
  assert.equal(tickDue(f.store, late + 5_000), false, "not due every tick while it stays held");
  // Staff end it: the receipt says the invigilator ended it, never "time ran out".
  s.desired = "ENDED"; s.observed = "ENDED";
  settleAssessments(f.store, late + 10_000);
  assert.equal(attempt.receipt?.reason, "session_ended");
  assert.equal(attempt.creditedMs, 60_000, "only the time-back limit was credited");
});

test("#121.1 the candidate page past the limit stays 'awaiting supervision' with the limit reached, never 'closing'", async () => {
  const f = exam({ camera: true, max_clock_extension_minutes: 1, prechecks: false });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const { call, close } = await serve(f.store);
  try {
    const headers = await join(f, call);
    // The attempt ran out long ago, but supervision was lost before its deadline (and the 1-minute limit is used up).
    const now = Date.now();
    attempt.startedAt = now - 60 * 60_000;
    attempt.deadline = now - 30 * 60_000;
    attempt.lastAccruedAt = now - 1_000;
    attempt.hold = { since: now - 40 * 60_000, reason: "supervision_lost", capAt: now - 39 * 60_000 };
    installSupervision(f.store, () => false, { now: now - 50 * 60_000 });
    const view = await call("GET", "/candidate/assessment", headers);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.equal(view.body.state, "awaiting_supervision");
    assert.equal(view.body.clockStopped, true);
    assert.equal(view.body.clockCapReached, true);
    assert.equal(view.body.receipt, undefined);
  } finally { await close(); }
});

test("#121.1 a staff pause past the limit shows 'paused' with the limit reached, never 'closing'", async () => {
  const f = exam({ camera: true, max_clock_extension_minutes: 1, prechecks: false });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const { call, close } = await serve(f.store);
  try {
    const headers = await join(f, call);
    const now = Date.now();
    attempt.startedAt = now - 60 * 60_000;
    attempt.deadline = now - 30 * 60_000;
    attempt.lastAccruedAt = now - 1_000;
    attempt.hold = { since: now - 40 * 60_000, reason: "paused_by_staff", capAt: now - 39 * 60_000 };
    s.desired = "PAUSED"; s.observed = "PAUSED";
    const view = await call("GET", "/candidate/assessment", headers);
    assert.equal(view.body.state, "paused");
    assert.equal(view.body.clockCapReached, true);
  } finally { await close(); }
});

// ---------------------------------------------------------------- 2. device_interrupted (self-reported)

test("#121.2 a lone laptop reporting itself interrupted is not credited automatically: queued after 60 s, credited on staff approval", async () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = Date.now();
  const deadline = attempt.deadline;
  accrueClock(f.store, attempt, t0);
  s.observed = "DEGRADED";
  accrueClock(f.store, attempt, t0 + 1_000);
  assert.equal(attempt.hold?.reason, "device_interrupted");
  assert.equal(attempt.hold?.confirmed, undefined, "the laptop's own report is not server-confirmed");
  // Held provisionally while it lasts: nobody is submitted while interrupted.
  settleAssessments(f.store, attempt.deadline + ANSWER_GRACE_MS + 60_000);
  assert.equal(attempt.receipt, undefined);
  assert.equal(clockItems(f.store, s.id).length, 1, "an unapproved interruption over 60 s is queued");
  assert.match(clockItems(f.store, s.id)[0].reason ?? "", /interrupt/i);
  s.observed = "IN_EXAM";
  const back = t0 + 1_000 + 10 * 60_000;
  accrueClock(f.store, attempt, back);
  assert.equal(attempt.deadline, deadline, "ten interrupted minutes are not added back on their own");
  assert.equal(attempt.creditedMs ?? 0, 0);
  assert.equal(attempt.pendingCredits?.length, 1);
  assert.equal(attempt.pendingCredits![0].reason, "device_interrupted");
  const { call, close } = await serve(f.store);
  try {
    const approved = await call("POST", `/sessions/${s.id}/exam-clock`, f.staffHeaders, { action: "approve_credit", reason: "Laptop crash confirmed" });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(attempt.deadline, deadline + 10 * 60_000, "approved time is added back");
    assert.equal(attempt.adjustments?.at(-1)?.reason, "device_interrupted");
  } finally { await close(); }
});

test("#121.2 an open interruption approved by staff is credited when it ends; a denied one is not", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 }, 2);
  const [a, b] = f.candidates.map((c) => f.start(c.session));
  const t0 = Date.now();
  for (const attempt of [a, b]) accrueClock(f.store, attempt, t0);
  for (const c of f.candidates) c.session.observed = "DEGRADED";
  settleAssessments(f.store, t0 + 1_000);
  settleAssessments(f.store, t0 + 1_000 + HOLD_REVIEW_AFTER_MS);
  // Approve a's interruption while it is still in progress; deny b's.
  assert.equal(clockItems(f.store, f.candidates[0].session.id).length, 1);
  decideClock(f.store, a, "approve_credit", "staff", t0 + 2_000 + HOLD_REVIEW_AFTER_MS);
  decideClock(f.store, b, "deny_credit", "staff", t0 + 2_000 + HOLD_REVIEW_AFTER_MS);
  const before = [a.deadline, b.deadline];
  for (const c of f.candidates) c.session.observed = "IN_EXAM";
  settleAssessments(f.store, t0 + 1_000 + 5 * 60_000);
  assert.equal(a.deadline, before[0] + 5 * 60_000, "approved: credited when it ends");
  assert.equal(b.deadline, before[1], "denied: not credited");
});

test("#121.2 many laptops of one exam interrupted together is confirmed server-side and credited automatically", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 }, 4);
  const attempts = f.candidates.map((c) => f.start(c.session));
  const t0 = Date.now();
  for (const a of attempts) accrueClock(f.store, a, t0);
  for (const c of f.candidates.slice(0, 3)) { c.session.observed = "DEGRADED"; f.store.syncExamClock(c.session.id, t0 + 1000); }
  assert.ok(attempts.slice(0, 3).every((a) => a.hold?.reason === "device_interrupted" && a.hold?.confirmed === true), "3 of 4 interrupted together");
  const before = attempts[0].deadline;
  for (const c of f.candidates.slice(0, 3)) { c.session.observed = "IN_EXAM"; f.store.syncExamClock(c.session.id, t0 + 121_000); }
  assert.equal(attempts[0].deadline, before + 120_000, "a confirmed interruption is credited");
  assert.equal(clockItems(f.store, f.candidates[0].session.id).length, 0, "nothing for staff to approve");
});

test("#121.2 a laptop still interrupted after a server outage is part of that outage and credited", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = Date.now();
  attempt.lastAccruedAt = t0;
  const restarted = new Store("followups-121");
  Object.assign(restarted, f.store);
  restarted.serverAliveAt = t0;
  s.observed = "DEGRADED";
  accrueClock(restarted, attempt, t0 + 60_000);
  assert.equal(attempt.hold?.reason, "device_interrupted");
  assert.equal(attempt.hold?.confirmed, true);
});

// ---------------------------------------------------------------- 2b. a DEGRADED laptop is still watched (round-2 red team)

const findingBody = (sessionId: string, type = "SECOND_PERSON") => ({ finding_id: "f-" + randomUUID(), episode_id: "e-" + randomUUID(), session_id: sessionId,
  type, phase: "start", confidence: 0.95, started_at: Date.now() - 1000, evidence: [], detector: { name: "t", version: "0" } });

test("#121 a laptop reporting DEGRADED mid-exam does not blind the AI: findings are accepted and the worker keeps analysing", async () => {
  const f = exam({ camera: true, prechecks: false });
  const s = f.candidates[0].session;
  f.start(s);
  s.observed = "DEGRADED";
  const W = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}` };
  const { call, close } = await serve(f.store);
  try {
    const state = await call("GET", `/exams/${f.exam.id}/worker/state`, W);
    assert.equal(state.status, 200);
    assert.equal(state.body.sessions[0].in_exam, true, "the worker keeps running detectors while DEGRADED");
    for (const type of ["SECOND_PERSON", "PHONE_ON_DESK", "SCREEN_CODE_MISMATCH"]) {
      const r = await call("POST", `/exams/${f.exam.id}/worker/findings`, W, findingBody(s.id, type));
      assert.equal(r.status, 200, `${type}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.status, "accepted");
    }
    // Staff pausing still stops analysis: only an exam in progress counts.
    s.desired = "PAUSED";
    const paused = await call("POST", `/exams/${f.exam.id}/worker/findings`, W, findingBody(s.id));
    assert.equal(paused.status, 409);
    assert.equal(paused.body.code, "SESSION_NOT_IN_EXAM");
    const pausedState = await call("GET", `/exams/${f.exam.id}/worker/state`, W);
    assert.equal(pausedState.body.sessions[0].in_exam, false);
  } finally { await close(); }
});

test("#121 a laptop DEGRADED for more than 30 s raises a queue item; a short blip does not", () => {
  const f = exam({ camera: true, prechecks: false }, 2);
  const [s, blip] = f.candidates.map((c) => c.session);
  for (const c of f.candidates) f.start(c.session);
  const t = Date.now();
  s.observed = "DEGRADED"; blip.observed = "DEGRADED";
  signalsTick(f.store, t); triageTick(f.store, t);
  assert.equal(signalsDue(f.store, t + SIGNAL_TIMING.degradedGraceMs - 1), false, "nothing due inside the grace");
  blip.observed = "IN_EXAM";
  signalsTick(f.store, t + 5_000);
  assert.equal(signalsDue(f.store, t + SIGNAL_TIMING.degradedGraceMs), true);
  signalsTick(f.store, t + SIGNAL_TIMING.degradedGraceMs); triageTick(f.store, t + SIGNAL_TIMING.degradedGraceMs);
  const degraded = (row: Session) => (row.ai?.episodes ?? []).filter((e) => e.type === "LAPTOP_DEGRADED");
  assert.equal(degraded(s).length, 1);
  assert.equal(degraded(s)[0].startedAt, t);
  const items = [...f.store.triageItems.values()].filter((i) => i.sessionId === s.id && i.status === "open" && i.types.includes("LAPTOP_DEGRADED" as never));
  assert.equal(items.length, 1, "staff get a queue item");
  assert.equal(degraded(blip).length, 0, "a short blip is not a finding");
  assert.equal([...f.store.triageItems.values()].filter((i) => i.sessionId === blip.id).length, 0);
  s.observed = "IN_EXAM";
  signalsTick(f.store, t + 60_000);
  assert.equal(degraded(s)[0].endedAt, t + 60_000, "the episode ends when the laptop recovers");
});
