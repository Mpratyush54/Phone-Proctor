import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { accrueClock, ANSWER_GRACE_MS, decideClock, HOLD_REVIEW_AFTER_MS, MASS_OUTAGE, settleAssessments, startAssessmentForSession } from "../src/assessment.js";
import { installSupervision, SUPERVISION_GRACE_MS } from "../src/supervision.js";
import { tickDue } from "../src/worker.js";
import { mintWorkerCredential, triageTick } from "../src/triage.js";
import { SIGNAL_TIMING, signalsDue, signalsTick } from "../src/signals.js";
import express from "express";
import pg from "pg";
import { DurableStore, isCheckpointedRequest } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";

/**
 * Follow-ups of #121: the exam clock past the time-back limit when live supervision is lost
 * (item 1) and laptop-reported interruptions credited only when confirmed (item 2).
 */

const PAPER = { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
  questions: [{ type: "written" as const, prompt: "Q-A" }, { type: "written" as const, prompt: "Q-B" }, { type: "written" as const, prompt: "Q-C" }] };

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
  // Merged with #125: numeric facts for the console, and which hold it is.
  assert.equal(items[0].review?.holdReason, "supervision_lost");
  assert.equal(items[0].review?.capMs, 60_000);
  assert.equal(items[0].review?.pausedSince, attempt.hold?.since);
  assert.doesNotMatch(items[0].reason ?? "", /\d+ s\b|about \d+ min/, "no prose durations in the reason");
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
  // Merged with #125: the interrupted time is a number the console words; no offline time is claimed.
  assert.ok((clockItems(f.store, s.id)[0].review?.interruptedMs ?? 0) >= HOLD_REVIEW_AFTER_MS);
  assert.equal(clockItems(f.store, s.id)[0].review?.offlineMs, undefined);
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

// Merged with #124: confirmation is gateway-wide (MASS_OUTAGE: at least 20 started candidates and half
// of them), never one exam's few candidates, for interruptions as for outages.
test("#121.2 a few laptops of a small exam interrupted together are not confirmed (#124): reviewed per session", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 }, 4);
  const attempts = f.candidates.map((c) => f.start(c.session));
  const t0 = Date.now();
  for (const a of attempts) accrueClock(f.store, a, t0);
  for (const c of f.candidates.slice(0, 3)) { c.session.observed = "DEGRADED"; f.store.syncExamClock(c.session.id, t0 + 1000); }
  assert.ok(attempts.slice(0, 3).every((a) => a.hold?.reason === "device_interrupted" && a.hold?.confirmed === undefined), "3 of 4 is not a gateway-wide drop");
});

test("#121.2 a gateway-wide interruption (at least 20 laptops and half of them) is confirmed server-side and credited automatically", () => {
  const n = MASS_OUTAGE.minSessions;
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 }, n + 4);
  const attempts = f.candidates.map((c) => f.start(c.session));
  const t0 = Date.now();
  for (const a of attempts) accrueClock(f.store, a, t0);
  for (const c of f.candidates.slice(0, n)) { c.session.observed = "DEGRADED"; f.store.syncExamClock(c.session.id, t0 + 1000); }
  assert.ok(attempts.slice(0, n).every((a) => a.hold?.reason === "device_interrupted" && a.hold?.confirmed === true), `${n} of ${n + 4} interrupted together`);
  const before = attempts[0].deadline;
  for (const c of f.candidates.slice(0, n)) { c.session.observed = "IN_EXAM"; f.store.syncExamClock(c.session.id, t0 + 121_000); }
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

// ---------------------------------------------------------------- round-2 judge J1: laptop offline under another hold

function passChecks(s: Session) {
  for (const step of ["room_scan", "placement"] as const) {
    ((s as { checks?: Record<string, unknown> }).checks ??= {})[step] = { state: "passed", attempt: 1, decidedAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000 };
  }
}

test("J1 a lone laptop outage pre-empted by a phone_lost gate is not auto-credited and still requires the re-scan", () => {
  const f = exam({ camera: true, phone_evidence: true, prechecks: { required: ["room_scan", "placement"] }, rescan_after_offline_seconds: 120 });
  const s = f.candidates[0].session;
  const phone = f.store.redeemPhonePairing(s.id, f.store.issuePairingToken(f.ctx, s.id).token);
  const attempt = f.start(s);
  passChecks(s);
  const t0 = Date.now();
  const deadline0 = attempt.deadline;
  f.store.notePhoneSeen(s.id, phone.device_credential_id, t0);
  accrueClock(f.store, attempt, t0);
  // One candidate pulls the laptop's network (unconfirmed) and silences the phone.
  s.connectivity = "offline"; settleAssessments(f.store, t0 + 1_000);
  assert.equal(attempt.hold?.reason, "device_offline");
  settleAssessments(f.store, t0 + 25_000); // the phone silent > 20 s: the phone_lost gate pre-empts the offline hold
  assert.equal(attempt.hold?.reason, "phone_lost");
  // 15 minutes later the phone is back and staff accept its placement; the laptop a moment later.
  const t1 = t0 + 15 * 60_000;
  f.store.notePhoneSeen(s.id, phone.device_credential_id, t1);
  s.placementAcceptedAt = t1 + 1;
  settleAssessments(f.store, t1 + 2);
  s.connectivity = "online"; settleAssessments(f.store, t1 + 5_000);
  const credited = attempt.deadline - deadline0;
  assert.ok(credited < 60_000, `unconfirmed offline time auto-credited: ${Math.round(credited / 1000)} s`);
  const pending = (attempt.pendingCredits ?? []).reduce((sum, row) => sum + row.ms, 0);
  assert.ok(pending >= 15 * 60_000, `the offline time waits for staff approval (${Math.round(pending / 1000)} s pending)`);
  assert.ok(attempt.gates?.rescan_required !== undefined, "15 min offline requires a room re-scan, measured from the loss of connectivity");
});

test("J1 a staff pause over a lone laptop outage credits only the online part; approving the outage credits the rest", async () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = Date.now();
  const deadline0 = attempt.deadline;
  accrueClock(f.store, attempt, t0);
  s.connectivity = "offline"; settleAssessments(f.store, t0 + 1_000);
  s.desired = "PAUSED"; settleAssessments(f.store, t0 + 2_000);
  assert.equal(attempt.hold?.reason, "paused_by_staff");
  s.connectivity = "online"; settleAssessments(f.store, t0 + 5 * 60_000 + 2_000); // 5 min offline while paused
  s.desired = "IN_EXAM"; settleAssessments(f.store, t0 + 6 * 60_000 + 2_000); // then 1 min paused online
  assert.equal(attempt.hold, undefined);
  assert.equal(attempt.deadline - deadline0, 60_000, "only the minute paused while online is credited");
  const decided = decideClock(f.store, attempt, "approve_credit", "staff", t0 + 7 * 60_000);
  assert.ok(decided.pending_ms >= 5 * 60_000);
  assert.equal(attempt.deadline - deadline0, 60_000 + decided.pending_ms, "approval credits the offline part");
});

test("J1 approving an outage still in progress under a staff pause credits the offline stretch when it ends", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const s = f.candidates[0].session;
  const attempt = f.start(s);
  const t0 = Date.now();
  const deadline0 = attempt.deadline;
  accrueClock(f.store, attempt, t0);
  s.desired = "PAUSED"; settleAssessments(f.store, t0 + 1_000);
  s.connectivity = "offline"; settleAssessments(f.store, t0 + 2_000);
  decideClock(f.store, attempt, "approve_credit", "staff", t0 + 3_000);
  s.connectivity = "online"; settleAssessments(f.store, t0 + 5 * 60_000 + 2_000);
  s.desired = "IN_EXAM"; settleAssessments(f.store, t0 + 5 * 60_000 + 3_000);
  assert.equal(attempt.deadline - deadline0, 5 * 60_000 + 2_000, "paused online, then offline (approved), then online again: all credited");
  assert.equal((attempt.pendingCredits ?? []).length, 0);
});

test("J1 a confirmed (gateway-wide, #124) outage under a staff pause is credited in full", () => {
  const f = exam({ camera: true, prechecks: false, rescan_after_offline_seconds: 0 }, MASS_OUTAGE.minSessions);
  const attempts = f.candidates.map((c) => f.start(c.session));
  const t0 = Date.now();
  for (const a of attempts) accrueClock(f.store, a, t0);
  for (const c of f.candidates) { c.session.connectivity = "offline"; settleAssessments(f.store, t0 + 1_000); }
  const s = f.candidates[0].session;
  s.desired = "PAUSED"; settleAssessments(f.store, t0 + 2_000);
  for (const c of f.candidates) c.session.connectivity = "online";
  settleAssessments(f.store, t0 + 5 * 60_000 + 2_000);
  s.desired = "IN_EXAM"; settleAssessments(f.store, t0 + 6 * 60_000 + 2_000);
  assert.equal(attempts[0].creditedMs, 6 * 60_000 + 1_000, "offline, then paused while offline, then paused online: all credited");
  assert.equal((attempts[0].pendingCredits ?? []).length, 0);
});

// ---------------------------------------------------------------- round-2 judge J3: the furthest question reached is durable

test("J3 reading the paper never writes; opening a question is a checkpointed write that records it", async () => {
  assert.equal(isCheckpointedRequest("GET", "/api/v1/candidate/assessment"), false, "status polls stay on the read path");
  assert.equal(isCheckpointedRequest("POST", "/api/v1/candidate/open"), true);
  const f = exam({ camera: true, prechecks: false });
  const attempt = f.start(f.candidates[0].session);
  const { call, close } = await serve(f.store);
  try {
    const headers = await join(f, call);
    const read = await call("GET", "/candidate/assessment?number=1", headers);
    assert.equal(read.status, 409, "a read cannot open the next question");
    assert.equal(attempt.reached ?? 0, 0, "a read writes nothing");
    const opened = await call("POST", "/candidate/open", headers, { number: 1 });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.question.number, 1);
    assert.equal(attempt.reached, 1);
    assert.equal((await call("POST", "/candidate/open", headers, { number: 3 })).status, 409, "still one ahead at most");
    assert.equal((await call("POST", "/candidate/open", { ...headers, "x-candidate-csrf": "nope" }, { number: 2 })).status, 403, "a write needs the CSRF token");
    const again = await call("GET", "/candidate/assessment?number=1", headers);
    assert.equal(again.status, 200, "a reached question can be read again");
    const saved = await call("PATCH", "/candidate/answer", headers, { number: 1, value: "x", version: attempt.version });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    // Even where a read may serve a question (answered before: restored state), it records nothing.
    attempt.answers[attempt.order[2]] = "restored";
    const before = attempt.reached;
    assert.equal((await call("GET", "/candidate/assessment?number=2", headers)).status, 200);
    assert.equal(attempt.reached, before, "a read never writes the furthest question reached");
  } finally { await close(); }
});

test("J3 a question opened through the checkpoint survives an unrelated failed write", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  await runMigrations(url);
  // Start from an empty checkpoint: initialize() would otherwise restore another test's state over this one.
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { await client.query("DELETE FROM control_checkpoint"); } finally { await client.end(); }
  const f = exam({ camera: true, prechecks: false });
  const attempt = f.start(f.candidates[0].session);
  const durable = new DurableStore(f.store, url, "test-encryption-key", { watchdogMs: 0 });
  await durable.initialize();
  const live = new LiveDesk(f.store);
  const app = express();
  app.use(express.json());
  app.use(durable.middleware());
  app.use(createApp(loadConfig({ NODE_ENV: "test" }), f.store, live, { mutate: (work) => durable.run(work), inspect: (work) => durable.read(work) }));
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const call = async (method: string, url: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + url, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
  };
  try {
    const headers = await join(f, call);
    // The durable store starts every laptop offline until its gateway connection is back: connect it.
    await durable.run(() => { f.store.sessions.get(f.candidates[0].session.id)!.connectivity = "online"; });
    const first = await call("POST", "/candidate/open", headers, { number: 1 });
    assert.equal(first.status, 200);
    assert.equal(first.body.question?.number, 1, JSON.stringify(first.body.state));
    assert.equal((await call("POST", "/candidate/open", headers, { number: 2 })).status, 200);
    await assert.rejects(durable.run(() => { throw new Error("unrelated failure"); }));
    const current = f.store.examAttempts.get(attempt.enrollmentId)!;
    assert.equal(current.reached, 2, "the furthest question reached is committed");
    const saved = await call("PATCH", "/candidate/answer", headers, { number: 2, value: "kept", version: current.version });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  } finally {
    live.close(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await durable.close();
  }
});
