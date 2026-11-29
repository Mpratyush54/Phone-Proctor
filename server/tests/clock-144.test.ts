// #144 round-9 availability: exam clock credit on a gateway-wide drop (C1), the reconnect window
// after a restart (C2), and the write queue's full answer (Q1). The PostgreSQL stall (C3) is in
// availability.test.ts.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Store } from "../src/store.js";
import { checkpointMiddleware } from "../src/db/checkpoint.js";
import { decideClock, settleAssessments, settleDue, HOLD_REVIEW_AFTER_MS, MASS_OUTAGE, RECONNECT_WINDOW_MS, type ExamAttempt } from "../src/assessment.js";

function fleet(n: number, startedAt: number, policy: Record<string, unknown> = { camera: true, prechecks: false, rescan_after_offline_seconds: 0, max_clock_extension_minutes: 240 }) {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "J" + Math.random().toString(36).slice(2, 7), "Judge", policy);
  store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
  store.openExam(ctx, exam.id);
  const rows = [...store.enrollments.values()].map((enrollment, i) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "device" + i);
    const session = store.sessions.get(laptop.session_id)!;
    Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
    const attempt: ExamAttempt = { id: "a" + i, enrollmentId: enrollment.id, sessionId: session.id, startedAt, deadline: startedAt + 3600_000, version: 0,
      answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: startedAt };
    store.examAttempts.set(enrollment.id, attempt);
    return { session, attempt };
  });
  return { store, rows };
}
const pendingMs = (attempt: ExamAttempt) => (attempt.pendingCredits ?? []).reduce((s, r) => s + r.ms, 0);
const reviewed = (store: Store, sid: string) => [...store.triageItems.values()].some((i) => i.sessionId === sid && i.types.includes("CLOCK_HOLD_REVIEW") && i.status === "open");

/** What a checkpoint restore does: fresh attempt objects (unseen), every laptop offline, serverAliveAt = last heartbeat. */
function restart(store: Store, aliveAt: number) {
  const fresh = [...store.examAttempts.values()].map((attempt) => structuredClone(attempt));
  for (const attempt of fresh) store.examAttempts.set(attempt.enrollmentId, attempt);
  store.serverAliveAt = aliveAt;
  for (const s of store.sessions.values()) s.connectivity = "offline";
  return fresh;
}

test("C1: a later gateway-wide drop credits a candidate's own earlier outage only from the drop; the rest waits for staff", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions * 2;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  // Candidate 0 pulls the cable alone (unconfirmed; would need staff approval).
  rows[0].session.connectivity = "offline";
  settleAssessments(store, t0 + 1_000);
  assert.equal(rows[0].attempt.hold?.reason, "device_offline");
  assert.notEqual(rows[0].attempt.offline?.confirmed, true);
  // 20 minutes later a real gateway drop takes down half the fleet for 30 s.
  const drop = t0 + 20 * 60_000;
  for (const r of rows.slice(1, n / 2 + 1)) r.session.connectivity = "offline";
  settleAssessments(store, drop);
  assert.equal(rows[0].attempt.offline?.confirmed, true, "from the drop on the outage is the gateway's");
  for (const r of rows) r.session.connectivity = "online";
  settleAssessments(store, drop + 30_000);
  const a0 = rows[0].attempt;
  assert.equal(a0.creditedMs, 30_000, "only the 30 s of the shared outage are credited automatically");
  assert.equal(a0.deadline, t0 + 3600_000 + 30_000);
  assert.equal(pendingMs(a0), drop - (t0 + 1_000), "the candidate's own 20 minutes before the drop wait for staff approval");
  assert.ok(reviewed(store, rows[0].session.id), "the candidate's own outage raises the usual review");
  // Staff approve the candidate's own time: then it is credited too.
  decideClock(store, a0, "approve_credit", "staff", drop + 31_000);
  assert.equal(a0.creditedMs, 30_000 + (drop - (t0 + 1_000)));
  // The candidates the gateway took down are credited in full, with nothing pending.
  for (const r of rows.slice(1, n / 2 + 1)) {
    assert.equal(r.attempt.creditedMs, 30_000);
    assert.equal(pendingMs(r.attempt), 0);
  }
});

test("C1: a drop whose disconnects are spread over the heartbeat timeout is credited in full to everyone in it", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions * 2;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  const drop = t0 + 5 * 60_000;
  // Heartbeats expire one after another: one laptop a second, from the drop on.
  const down = rows.slice(0, n / 2);
  down.forEach((r, i) => { r.session.connectivity = "offline"; settleAssessments(store, drop + i * 1_000); });
  const end = drop + 2 * 60_000;
  for (const r of rows) r.session.connectivity = "online";
  settleAssessments(store, end);
  down.forEach((r, i) => {
    assert.equal(r.attempt.creditedMs, end - (drop + i * 1_000), `candidate ${i} credited from its own disconnect`);
    assert.equal(pendingMs(r.attempt), 0);
  });
});

test("C1: a device hold pre-empted by a staff pause is split at the drop too", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions * 2;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  rows[0].session.connectivity = "offline";
  settleAssessments(store, t0 + 1_000);
  rows[0].session.desired = "PAUSED";
  settleAssessments(store, t0 + 2_000);
  assert.equal(rows[0].attempt.hold?.reason, "paused_by_staff");
  assert.equal(rows[0].attempt.hold?.offline, true);
  const drop = t0 + 10 * 60_000;
  for (const r of rows.slice(1, n / 2 + 1)) r.session.connectivity = "offline";
  settleAssessments(store, drop);
  for (const r of rows) r.session.connectivity = "online";
  rows[0].session.desired = "IN_EXAM";
  settleAssessments(store, drop + 30_000);
  const a0 = rows[0].attempt;
  assert.equal(a0.creditedMs, 30_000);
  assert.equal(pendingMs(a0), drop - (t0 + 1_000));
});

test("C2: after a restart a laptop that stays offline is confirmed only for the reconnect window, then reviewed", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  const { session } = rows[0];
  settleAssessments(store, t0);
  const [a] = restart(store, t0 + 1_000);
  const up = t0 + 21_000;
  settleAssessments(store, up);
  assert.equal(a.offline?.confirmed, true, "offline while the server comes back: part of its outage");
  // Everyone else reconnects in seconds; this candidate keeps the laptop offline for 25 minutes.
  for (let t = up + 10_000; t <= up + 25 * 60_000; t += 10_000) settleAssessments(store, t);
  assert.notEqual(a.offline?.confirmed, true, "past the reconnect window the outage is the candidate's own");
  assert.ok(reviewed(store, session.id), "the usual review is raised");
  session.connectivity = "online";
  const back = up + 25 * 60_000 + 1_000;
  settleAssessments(store, back);
  // The server's outage (20 s) and the reconnect window are credited; the rest waits for staff.
  assert.equal(a.creditedMs, 20_000 + RECONNECT_WINDOW_MS);
  assert.equal(pendingMs(a), back - (up + RECONNECT_WINDOW_MS));
});

test("C2: the review waits for a minute of unconfirmed time after the window, and the worker tick is due when the window ends", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  const [a] = restart(store, t0 + 1_000);
  const up = t0 + 21_000;
  settleAssessments(store, up);
  const end = up + RECONNECT_WINDOW_MS;
  assert.equal(settleDue(store, a, end - 1), false);
  assert.equal(settleDue(store, a, end), true, "the window's end changes the clock: the worker must tick");
  settleAssessments(store, end);
  assert.equal(reviewed(store, rows[0].session.id), false, "no review the moment the window ends");
  settleAssessments(store, end + HOLD_REVIEW_AFTER_MS - 1_000);
  assert.equal(reviewed(store, rows[0].session.id), false);
  settleAssessments(store, end + HOLD_REVIEW_AFTER_MS);
  assert.equal(reviewed(store, rows[0].session.id), true);
});

test("C2: a laptop that reconnects within the window is credited automatically, with no review", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  const [a] = restart(store, t0 + 1_000);
  const up = t0 + 21_000;
  settleAssessments(store, up);
  rows[0].session.connectivity = "online";
  settleAssessments(store, up + 90_000);
  assert.equal(a.creditedMs, 20_000 + 90_000);
  assert.equal(pendingMs(a), 0);
  assert.equal(reviewed(store, rows[0].session.id), false);
});

test("C2: a laptop already offline before the restart is confirmed from the server's outage only for the window", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  rows[0].session.connectivity = "offline";
  settleAssessments(store, t0 + 1_000);
  const [a] = restart(store, t0 + 5_000);
  const up = t0 + 25_000;
  settleAssessments(store, up);
  rows[0].session.connectivity = "offline";
  const back = up + 10 * 60_000;
  for (let t = up + 10_000; t < back; t += 10_000) settleAssessments(store, t);
  rows[0].session.connectivity = "online";
  settleAssessments(store, back);
  // Own 4 s before the server went down: pending. Server outage 20 s + window: credited. Rest: pending.
  assert.equal(a.creditedMs, 20_000 + RECONNECT_WINDOW_MS);
  assert.equal(pendingMs(a), 4_000 + (back - (up + RECONNECT_WINDOW_MS)));
});

test("C2: a self-reported interruption still open after a restart is confirmed only for the window too", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  const [a] = restart(store, t0 + 1_000);
  rows[0].session.connectivity = "online";
  rows[0].session.observed = "DEGRADED";
  const up = t0 + 21_000;
  settleAssessments(store, up);
  assert.equal(a.hold?.reason, "device_interrupted");
  assert.equal(a.hold?.confirmed, true);
  const back = up + 5 * 60_000;
  for (let t = up + 10_000; t < back; t += 10_000) settleAssessments(store, t);
  rows[0].session.observed = "IN_EXAM";
  settleAssessments(store, back);
  assert.equal(a.creditedMs, 20_000 + RECONNECT_WINDOW_MS);
  assert.equal(pendingMs(a), back - (up + RECONNECT_WINDOW_MS));
});

test("Q1: a full write queue answers 503 OVERLOADED with Retry-After through the queue middleware", async () => {
  const gate = { run: () => Promise.reject(new Error("control-plane mutation queue is full")), read: (w: () => unknown) => Promise.resolve(w()) };
  const app = express();
  app.use(checkpointMiddleware(gate as never));
  app.patch("/api/v1/candidate/answer", (_req, res) => { res.json({ ok: true }); });
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/candidate/answer`, { method: "PATCH" });
    const body = await res.json() as { code?: string };
    assert.equal(res.status, 503);
    assert.equal(body.code, "OVERLOADED");
    assert.equal(res.headers.get("retry-after"), "2");
  } finally { server.close(); }
});
