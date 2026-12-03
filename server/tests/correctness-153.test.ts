// #153 (round-11 correctness) regression tests.
// Item 1: one stall, then a store whose commits are slow but work, must not keep crediting the clock.
// Item 2 (S1): staff approving offline time is not a server confirmation.
// Item 3 (S4): a staff pause during a gateway drop keeps the held LAPTOP_DISCONNECTED.
// S2, S3 and S4 without a pause guard the behaviour around them.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../src/store.js";
import { startWorker, tickDue } from "../src/worker.js";
import { triageTick } from "../src/triage.js";
import { settleAssessments, decideClock, MASS_OUTAGE, RECONNECT_WINDOW_MS, type ExamAttempt } from "../src/assessment.js";

test("item 1: after one stall, a store whose commits take 1.1 s credits only the stall and its tail", async () => {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "SLOW", "Slow", { camera: true, prechecks: false, rescan_after_offline_seconds: 0, max_clock_extension_minutes: 240 });
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "S" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "d1");
  const session = store.sessions.get(laptop.session_id)!;
  Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
  const now = Date.now();
  const attempt: ExamAttempt = { id: "a1", enrollmentId: enrollment.id, sessionId: session.id, startedAt: now, deadline: now + 3600_000, version: 0,
    answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: now };
  store.examAttempts.set(enrollment.id, attempt);
  let n = 0;
  let stallEnd = 0;
  const worker = startWorker(store, { listen: false, available: () => true, pending: () => true,
    mutate: async <T>(work: () => T | Promise<T>) => {
      n += 1;
      if (n <= 3) return work();
      if (n === 4) { const r = await work(); await delay(11_000); stallEnd = Date.now(); return r; } // one real stall: the commit waits 11 s
      const r = await work();
      await delay(1_100); // healthy but slow commit
      return r;
    } });
  try {
    while (!stallEnd) await delay(200);
    await delay(1_500);
    const credited0 = attempt.creditedMs ?? 0;
    const t0 = Date.now();
    await delay(15_000);
    const grew = (attempt.creditedMs ?? 0) - credited0;
    const wall = Date.now() - t0;
    const rows = (attempt.adjustments ?? []).filter((a) => a.reason === "server_unavailable").length;
    assert.ok(credited0 >= 10_000, `the 11 s stall itself is credited (${credited0} ms)`);
    assert.ok(grew < 3_000, `the store works again (slowly) yet ${grew} ms of ${wall} ms wall time was credited as server outage, in ${rows} rows`);
  } finally { worker.close(); }
});

function room(n: number) {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "GW" + Math.random().toString(36).slice(2, 6), "GW", { camera: true, prechecks: false, rescan_after_offline_seconds: 0, max_clock_extension_minutes: 240 });
  store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
  store.openExam(ctx, exam.id);
  const t0 = Date.now() - 60 * 60_000;
  const rows = [...store.enrollments.values()].map((enrollment, i) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "d" + i);
    const session = store.sessions.get(laptop.session_id)!;
    Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
    const attempt: ExamAttempt = { id: "a" + i, enrollmentId: enrollment.id, sessionId: session.id, startedAt: t0, deadline: t0 + 3 * 3600_000, version: 0,
      answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: t0 };
    store.examAttempts.set(enrollment.id, attempt);
    return { session, attempt };
  });
  settleAssessments(store, t0);
  return { store, rows, t0 };
}
const disc = (s: { ai?: { episodes: { type: string; startedAt: number; endedAt?: number; details?: Record<string, unknown> }[] } }) =>
  (s.ai?.episodes ?? []).filter((e) => e.type === "LAPTOP_DISCONNECTED");
const off = (store: Store, r: { session: any }, at: number) => { r.session.connectivity = "offline"; store.recordServerEvent(r.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, at); };
const on = (store: Store, r: { session: any }, at: number) => { r.session.connectivity = "online"; store.recordServerEvent(r.session.id, "RECONNECTED", {}, at); };

test("S1 (item 2): staff approving a lone candidate's offline time keeps the LAPTOP_DISCONNECTED risk and does not label it a gateway outage", () => {
  const { store, rows: [cheat], t0 } = room(1);
  const own = t0 + 60_000;
  off(store, cheat, own);
  for (let t = own; t <= own + 5 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const risk0 = cheat.session.risk?.score ?? 0;
  assert.ok(risk0 > 0, "flagged before the approval");
  const creditedBefore = cheat.attempt.creditedMs ?? 0;
  decideClock(store, cheat.attempt, "approve_credit", "staff", own + 5 * 60_000 + 1_000);
  for (let t = own + 5 * 60_000 + 2_000; t <= own + 8 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const eps = disc(cheat.session);
  assert.ok(!eps.some((e) => e.details?.outage === "gateway"), "approving the time back relabelled the candidate's own disconnect as a gateway outage");
  assert.ok((cheat.session.risk?.score ?? 0) > 0, "approving the time back erased the disconnect's risk");
  // Still dark: the episode stays open.
  assert.equal(eps.filter((e) => e.endedAt === undefined).length, 1, "the approved outage's episode stays open while the laptop is dark");
  // The approval still credits the clock when the outage ends.
  on(store, cheat, own + 8 * 60_000 + 1_000);
  settleAssessments(store, own + 8 * 60_000 + 1_000);
  assert.ok((cheat.attempt.creditedMs ?? 0) > creditedBefore, "the approved outage is credited when it ends");
});

test("S2: a drop ends, one laptop stays dark: one own episode from the window's end, no double opening", () => {
  const n = MASS_OUTAGE.minSessions + 5;
  const { store, rows, t0 } = room(n);
  const drop = t0 + 60_000;
  for (const r of rows) off(store, r, drop);
  for (let t = drop; t <= drop + 90_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const [cheat, ...honest] = rows;
  const over = drop + 95_000;
  for (const r of honest) on(store, r, over);
  for (let t = over; t <= over + 10 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  on(store, cheat, over + 10 * 60_000 + 1_000);
  for (let t = over + 10 * 60_000 + 1_000; t <= over + 11 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const eps = disc(cheat.session);
  const own = eps.filter((e) => e.details?.outage === undefined);
  assert.equal(own.length, 1);
  assert.equal(own[0].startedAt, over + RECONNECT_WINDOW_MS);
  assert.equal(honest.filter((r) => disc(r.session).length).length, 0);
});

function scenario(restartAt?: number, aliveGap = 1_000) {
  const n = MASS_OUTAGE.minSessions + 5;
  const { store, rows, t0 } = room(n);
  const drop = t0 + 60_000;
  for (const r of rows) off(store, r, drop);
  const end = drop + 30 * 60_000;
  for (let t = drop; t <= end; t += 5_000) {
    if (restartAt !== undefined && t === drop + restartAt) {
      // restart: every attempt is a fresh object (the process lost its in-memory clock state)
      for (const r of rows) { const fresh = structuredClone(r.attempt); store.examAttempts.set(fresh.enrollmentId, fresh); r.attempt = fresh; }
      store.serverAliveAt = t - aliveGap;
    }
    if (t === drop + 5 * 60_000) for (const r of rows.slice(1)) on(store, r, t);
    if (t === drop + 8 * 60_000) { rows[1].session.desired = "PAUSED"; }
    if (t === drop + 9 * 60_000) { rows[1].session.desired = "IN_EXAM"; }
    settleAssessments(store, t); triageTick(store, t);
  }
  on(store, rows[0], end + 1_000);
  settleAssessments(store, end + 1_000); triageTick(store, end + 1_000);
  return rows.slice(0, 2).map((r) => ({ credited: r.attempt.creditedMs ?? 0, pending: (r.attempt.pendingCredits ?? []).reduce((s, x) => s + x.ms, 0),
    eps: disc(r.session).map((e) => [e.startedAt - drop, (e.endedAt ?? 0) - drop, e.details?.outage ?? null]) }));
}

test("S3: a restart with no real downtime in the middle of a drop changes nothing", () => {
  const base = scenario();
  for (const at of [60_000, 4 * 60_000 + 55_000, 5 * 60_000 + 60_000, 6 * 60_000 + 60_000]) {
    assert.deepEqual(scenario(at), base, `restart at +${at}`);
  }
});

for (const paused of [false, true]) test(`S4 (item 3): staff pause and resume the room during a drop (${paused}); a laptop that stays dark after it is flagged once`, () => {
  const n = MASS_OUTAGE.minSessions + 5;
  const { store, rows, t0 } = room(n);
  const drop = t0 + 60_000;
  for (const r of rows) off(store, r, drop);
  for (let t = drop; t <= drop + 4 * 60_000; t += 5_000) {
    if (paused && t === drop + 2 * 60_000) for (const r of rows) r.session.desired = "PAUSED";
    if (paused && t === drop + 3 * 60_000) for (const r of rows) r.session.desired = "IN_EXAM";
    settleAssessments(store, t); triageTick(store, t);
  }
  const [cheat, ...honest] = rows;
  const over = drop + 4 * 60_000 + 5_000;
  for (const r of honest) on(store, r, over);
  for (let t = over; t <= over + 20 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const own = disc(cheat.session).filter((e) => e.details?.outage === undefined);
  assert.equal(own.length, 1, "20 minutes dark after the drop ended, flagged exactly once");
  assert.ok(own[0].startedAt >= over, "dated after the drop ended (the lapse or the resume), not from the drop");
  assert.equal(honest.filter((r) => disc(r.session).some((e) => e.details?.outage === undefined)).length, 0, "the laptops that came back are not flagged");
});

test("S5 (item 3): the reconnect window ends during a staff pause; the dark laptop is flagged once on resume, and the pause is not a write every tick", () => {
  const n = MASS_OUTAGE.minSessions + 5;
  const { store, rows, t0 } = room(n);
  const drop = t0 + 60_000;
  for (const r of rows) off(store, r, drop);
  for (let t = drop; t <= drop + 90_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const [cheat, ...honest] = rows;
  const over = drop + 95_000;
  for (const r of honest) on(store, r, over);
  const pauseAt = over + 30_000;
  const resumeAt = over + RECONNECT_WINDOW_MS + 5 * 60_000;
  let dueWhilePaused = 0;
  for (let t = over; t <= resumeAt + 10 * 60_000; t += 5_000) {
    if (t === pauseAt) cheat.session.desired = "PAUSED";
    if (t === resumeAt) cheat.session.desired = "IN_EXAM";
    settleAssessments(store, t); triageTick(store, t);
    if (t > pauseAt + 60_000 && t < resumeAt && tickDue(store, t)) dueWhilePaused += 1;
    if (t < resumeAt) assert.equal(disc(cheat.session).filter((e) => e.details?.outage === undefined).length, 0, "not flagged while paused");
  }
  const own = disc(cheat.session).filter((e) => e.details?.outage === undefined);
  assert.equal(own.length, 1, "dark after the drop and the pause: flagged exactly once");
  assert.ok(own[0].startedAt >= over + RECONNECT_WINDOW_MS, "dated from the lapse or the resume");
  assert.equal(dueWhilePaused, 0, "the held disconnect makes no tick due while the exam is paused");
});
