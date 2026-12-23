// #154 item 2: after a control-plane restart every laptop is offline at once. Each laptop that
// reconnects within the restart's reconnect window is credited automatically, for its offline time
// and for the DEGRADED stretch between its reconnect and the resume, whether or not a gateway-wide
// drop (MASS_OUTAGE) is still on when it comes back, and however short the restart was.
import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { accrueClock, settleAssessments, MASS_OUTAGE, OUTAGE_GAP_MS, RECONNECT_WINDOW_MS, type ExamAttempt } from "../src/assessment.js";

function fleet(n: number, startedAt: number) {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "R" + Math.random().toString(36).slice(2, 7), "Restart",
    { camera: true, prechecks: false, rescan_after_offline_seconds: 0, max_clock_extension_minutes: 240 });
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

/**
 * What the checkpoint does when the process starts (db/checkpoint.ts): fresh attempt objects, every
 * laptop offline, serverAliveAt = the last durable heartbeat, the restart noted, then one clock check
 * per attempt.
 */
function restart(store: Store, aliveAt: number, up: number) {
  const fresh = [...store.examAttempts.values()].map((attempt) => structuredClone(attempt));
  for (const attempt of fresh) store.examAttempts.set(attempt.enrollmentId, attempt);
  store.serverAliveAt = aliveAt;
  store.restartedAt = up;
  for (const s of store.sessions.values()) s.connectivity = "offline";
  for (const attempt of fresh) accrueClock(store, attempt, up);
  return fresh;
}

/** The gateway's reconnect (resume: DEGRADED and online in one mutation), then the automatic resume. */
function reconnect(store: Store, row: { session: { id: string; connectivity: string; observed: string }; attempt: ExamAttempt }, at: number) {
  Object.assign(row.session, { connectivity: "online", observed: "DEGRADED" });
  store.syncExamClock(row.session.id, at);
}
function resume(store: Store, row: { session: { id: string; observed: string } }, at: number) {
  row.session.observed = "IN_EXAM";
  store.syncExamClock(row.session.id, at);
}

/**
 * Runs the room through reconnects at the given offsets after `up` (each resumed `degradedMs` later),
 * with worker ticks every second in between, as in AWS run cf60.
 */
function replay(store: Store, rows: ReturnType<typeof fleet>["rows"], up: number, offsets: number[], degradedMs: number) {
  const events: { at: number; run: () => void }[] = [];
  rows.forEach((row, i) => {
    events.push({ at: up + offsets[i], run: () => reconnect(store, row, up + offsets[i]) });
    events.push({ at: up + offsets[i] + degradedMs, run: () => resume(store, row, up + offsets[i] + degradedMs) });
  });
  const end = up + Math.max(...offsets) + degradedMs + 5_000;
  for (let t = up + 1_000; t <= end; t += 1_000) events.push({ at: t, run: () => settleAssessments(store, t) });
  events.sort((a, b) => a.at - b.at).forEach((e) => e.run());
  return end;
}

test("#154: a short restart (under OUTAGE_GAP_MS) with staggered reconnects across the half-room line credits every laptop's offline and DEGRADED time", () => {
  const t0 = 10_000_000;
  const n = 60;
  assert.ok(n >= MASS_OUTAGE.minSessions);
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  const aliveAt = t0 + 60_000;
  const up = aliveAt + 4_000;
  assert.ok(up - aliveAt < OUTAGE_GAP_MS, "the restart is shorter than a server outage");
  const fresh = restart(store, aliveAt, up);
  rows.forEach((row, i) => { row.attempt = fresh[i]; });
  // 33 laptops back within 1.1 s, the other 27 (slow networks among them) over the next 3.3 s, as in cf60.
  const offsets = rows.map((_, i) => i < 33 ? 600 + i * 15 : 1_130 + (i - 33) * 125);
  replay(store, rows, up, offsets, 400);
  rows.forEach((row, i) => {
    assert.equal(pendingMs(row.attempt), 0, `laptop ${i} (back at +${offsets[i]} ms): nothing waits for staff`);
    assert.equal(row.attempt.creditedMs, offsets[i] + 400, `laptop ${i}: offline and DEGRADED time credited`);
    assert.equal(row.attempt.hold, undefined);
  });
});

test("#154: a short restart of a room below the gateway-drop floor still credits every reconnect within the window", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(3, t0);
  settleAssessments(store, t0);
  const up = t0 + 60_000 + 3_000;
  const fresh = restart(store, t0 + 60_000, up);
  rows.forEach((row, i) => { row.attempt = fresh[i]; });
  const offsets = [2_000, 30_000, RECONNECT_WINDOW_MS - 10_000];
  replay(store, rows, up, offsets, 5_000);
  rows.forEach((row, i) => {
    assert.equal(pendingMs(row.attempt), 0, `laptop ${i}: nothing waits for staff`);
    assert.equal(row.attempt.creditedMs, offsets[i] + 5_000, `laptop ${i}: offline and DEGRADED time credited`);
  });
});

test("#154: after a long restart (server_unavailable), the DEGRADED stretch of a laptop back within the window is credited too", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  const aliveAt = t0 + 1_000;
  const up = t0 + 21_000;
  const [a] = restart(store, aliveAt, up);
  rows[0].attempt = a;
  replay(store, rows, up, [30_000], 2_000);
  assert.equal(pendingMs(a), 0);
  assert.equal(a.creditedMs, 20_000 + 30_000 + 2_000);
});

test("#154: the DEGRADED stretch is confirmed only up to the end of the restart's window", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  const up = t0 + 64_000;
  const [a] = restart(store, t0 + 60_000, up);
  rows[0].attempt = a;
  // Back 10 s before the window ends, but DEGRADED for 40 s: the last 30 s are the candidate's own.
  replay(store, rows, up, [RECONNECT_WINDOW_MS - 10_000], 40_000);
  assert.equal(a.creditedMs, RECONNECT_WINDOW_MS);
  assert.equal(pendingMs(a), 30_000);
});

test("#154: a laptop back after the restart's window gets its window credited and the rest (DEGRADED included) waits for staff", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  const up = t0 + 64_000;
  const [a] = restart(store, t0 + 60_000, up);
  rows[0].attempt = a;
  const back = RECONNECT_WINDOW_MS + 60_000;
  replay(store, rows, up, [back], 2_000);
  assert.equal(a.creditedMs, RECONNECT_WINDOW_MS);
  assert.equal(pendingMs(a), back - RECONNECT_WINDOW_MS + 2_000);
});

test("#154: a candidate's own disconnect and DEGRADED reconnect, with no restart and no drop, still wait for staff", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(3, t0);
  settleAssessments(store, t0);
  rows[0].session.connectivity = "offline";
  store.syncExamClock(rows[0].session.id, t0 + 1_000);
  // A later in-process clone of the attempt (a rolled-back write) is not a restart.
  const clone = structuredClone(rows[0].attempt);
  store.examAttempts.set(clone.enrollmentId, clone);
  rows[0].attempt = clone;
  store.serverAliveAt = t0 + 3_000;
  reconnect(store, rows[0], t0 + 4_000);
  resume(store, rows[0], t0 + 5_000);
  assert.equal(clone.creditedMs ?? 0, 0);
  assert.equal(pendingMs(clone), 4_000);
});

test("#154: a laptop already offline before a short restart keeps its own time pending; from the restart on it is credited for the window", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(1, t0);
  settleAssessments(store, t0);
  rows[0].session.connectivity = "offline";
  store.syncExamClock(rows[0].session.id, t0 + 1_000);
  const up = t0 + 64_000;
  const [a] = restart(store, t0 + 60_000, up);
  rows[0].attempt = a;
  replay(store, rows, up, [20_000], 1_000);
  assert.equal(a.creditedMs, 20_000 + 1_000, "from the restart on: the server's");
  assert.equal(pendingMs(a), up - (t0 + 1_000), "before the restart: the candidate's own");
});

test("#154: after a gateway-wide drop has ended, a laptop back within the window has its DEGRADED stretch credited too", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions * 2;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  const drop = t0 + 5 * 60_000;
  const down = rows.slice(0, n / 2 + 2);
  for (const r of down) r.session.connectivity = "offline";
  settleAssessments(store, drop);
  // Most come back; the drop ends with fewer than half the room down; the last two come back later.
  const offsets = down.map((_, i) => i < down.length - 2 ? 10_000 + i * 100 : 40_000 + i * 100);
  replay(store, down, drop, offsets, 1_000);
  down.forEach((row, i) => {
    assert.equal(pendingMs(row.attempt), 0, `laptop ${i}: nothing waits for staff`);
    assert.equal(row.attempt.creditedMs, offsets[i] + 1_000, `laptop ${i}`);
  });
});

test("#154: after the restart has been accounted for, a candidate's own later disconnect still waits for staff", () => {
  const t0 = 10_000_000;
  const { store, rows } = fleet(3, t0);
  settleAssessments(store, t0);
  const up = t0 + 64_000;
  const fresh = restart(store, t0 + 60_000, up);
  rows.forEach((row, i) => { row.attempt = fresh[i]; });
  replay(store, rows, up, [1_000, 1_000, 1_000], 500);
  const a = rows[0].attempt;
  const credited = a.creditedMs;
  // Five minutes later the candidate pulls the cable alone, then reconnects DEGRADED.
  const own = up + 5 * 60_000;
  rows[0].session.connectivity = "offline";
  store.syncExamClock(rows[0].session.id, own);
  reconnect(store, rows[0], own + 20_000);
  resume(store, rows[0], own + 21_000);
  assert.equal(a.creditedMs, credited, "nothing more credited automatically");
  assert.equal(pendingMs(a), 21_000);
});
