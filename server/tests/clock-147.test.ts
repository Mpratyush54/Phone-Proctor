// #147 / #148 round-10 exam clock: a gateway-wide drop is outages that started together (#147 item 2),
// and its confirmation ends with the drop (#148 item 1). The stalled-database credit (#147 item 1) is
// in availability.test.ts beside #144 C3.
import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { triageTick } from "../src/triage.js";
import { tickDue } from "../src/worker.js";
import { settleAssessments, MASS_OUTAGE, RECONNECT_WINDOW_MS, type ExamAttempt } from "../src/assessment.js";

function fleet(n: number, startedAt: number) {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "J" + Math.random().toString(36).slice(2, 7), "Judge",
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
const events = (store: Store, type: string, sessionId?: string) => [...store.sessions.values()]
  .filter((s) => sessionId === undefined || s.id === sessionId).flatMap((s) => s.timeline ?? []).filter((e) => e.event_type === type);

test("#147-1: an API or gateway clock check after an uncredited stall credits it before accruing past it", () => {
  const t0 = 10_000_000;
  const { store, rows: [row] } = fleet(1, t0);
  settleAssessments(store, t0);
  // The worker publishes when durable work last completed; nothing committed for 25 s since.
  store.lastDurableAt = t0 + 5_000;
  const deadline0 = row.attempt.deadline;
  store.syncExamClock(row.session.id, t0 + 30_000);
  const outages = (row.attempt.adjustments ?? []).filter((a) => a.reason === "server_unavailable");
  assert.deepEqual(outages.map((a) => [a.from, a.to, a.creditedMs]), [[t0 + 5_000, t0 + 30_000, 25_000]]);
  assert.equal(row.attempt.deadline, deadline0 + 25_000);
  // The tail of the same stall, after a check that already credited up to its own time, is credited however short.
  store.syncExamClock(row.session.id, t0 + 32_000);
  assert.equal(row.attempt.creditedMs, 27_000);
  // Durable work again: a check shortly after accrues as usual.
  store.lastDurableAt = t0 + 33_000;
  store.syncExamClock(row.session.id, t0 + 40_000);
  assert.equal(row.attempt.creditedMs, 27_000);
});

test("#147-2: individual outages minutes apart are not a gateway drop, even once enough of them add up", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions * 2;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  // Each goes offline on their own, 3 minutes apart: never more than one disconnect within a heartbeat timeout.
  const down = rows.slice(0, MASS_OUTAGE.minSessions);
  down.forEach((r, i) => { r.session.connectivity = "offline"; settleAssessments(store, t0 + 1_000 + i * 180_000); });
  const last = t0 + 1_000 + (down.length - 1) * 180_000;
  assert.equal(down.filter((r) => r.attempt.offline?.confirmed === true).length, 0, "staggered outages were confirmed as a gateway drop");
  assert.equal(events(store, "EXAM_OUTAGE_CONFIRMED").length, 0);
  for (const r of rows) r.session.connectivity = "online";
  const back = last + 20 * 60_000;
  settleAssessments(store, back);
  down.forEach((r, i) => {
    assert.equal(r.attempt.creditedMs ?? 0, 0, `candidate ${i} was credited automatically`);
    assert.equal(pendingMs(r.attempt), back - (t0 + 1_000 + i * 180_000), `candidate ${i}'s outage waits for staff approval`);
  });
});

test("#147-2: a drop on top of earlier staggered outages still confirms, laptops detected one by one within the heartbeat timeout", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions * 3;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  // A few candidates went offline on their own earlier, minutes apart.
  const own = rows.slice(0, 5);
  const ownSince = own.map((_, i) => t0 + 1_000 + i * 120_000);
  own.forEach((r, i) => { r.session.connectivity = "offline"; settleAssessments(store, ownSince[i]); });
  // Then a real drop: the laptops it takes down are detected one by one over 29 s.
  const drop = t0 + 20 * 60_000;
  const needed = Math.max(MASS_OUTAGE.minSessions, Math.ceil(MASS_OUTAGE.fraction * n));
  const hit = rows.slice(5, 5 + needed);
  const hitSince = hit.map((_, i) => drop + Math.floor(i * 29_000 / (needed - 1)));
  hit.forEach((r, i) => { r.session.connectivity = "offline"; settleAssessments(store, hitSince[i]); });
  assert.ok(hit.every((r) => r.attempt.offline?.confirmed === true), "the drop was not confirmed");
  assert.ok(own.every((r) => r.attempt.offline?.confirmed === true), "from the drop on, the earlier outages are the gateway's too");
  for (const r of rows) r.session.connectivity = "online";
  const end = drop + 60_000;
  settleAssessments(store, end);
  own.forEach((r, i) => {
    assert.equal(r.attempt.creditedMs, end - drop, "only the time from the drop on is credited automatically");
    assert.equal(pendingMs(r.attempt), drop - ownSince[i], "the candidate's own time before the drop waits for staff");
  });
  hit.forEach((r, i) => {
    assert.equal(r.attempt.creditedMs, end - hitSince[i], `candidate ${i} credited from its own disconnect`);
    assert.equal(pendingMs(r.attempt), 0);
  });
});

test("#148-1: once a gateway drop is over, a candidate still offline gets only the reconnect window, then the usual review", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions + 5;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  const drop = t0 + 60_000;
  for (const r of rows) r.session.connectivity = "offline";
  for (let t = drop; t < drop + 90_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const [cheat, ...honest] = rows;
  assert.equal(cheat.attempt.offline?.confirmed, true, "confirmed while the drop lasts");
  // The gateway comes back: everyone else reconnects 90 s after the drop.
  const over = drop + 90_000;
  for (const r of honest) { r.session.connectivity = "online"; store.syncExamClock(r.session.id, over); }
  // Reconnects are applied by the gateway; the end of the drop is the worker's next tick, which is due work.
  assert.equal(tickDue(store, over), true, "the end of the drop does not wake the worker");
  settleAssessments(store, over);
  for (const r of honest) assert.equal(r.attempt.creditedMs, 90_000);
  assert.equal(cheat.attempt.offline?.confirmed, true, "still confirmed for the reconnect window");
  assert.equal(cheat.attempt.offline?.confirmedUntil, over + RECONNECT_WINDOW_MS, "the drop is over: only a reconnect window remains");
  const back = drop + 25 * 60_000;
  for (let t = over + 5_000; t < back; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  assert.notEqual(cheat.attempt.offline?.confirmed, true, "still confirmed long after the drop ended");
  assert.equal(events(store, "EXAM_RECONNECT_WINDOW_ENDED", cheat.session.id).length, 1);
  const reviews = [...store.triageItems.values()].filter((i) => i.sessionId === cheat.session.id && i.types.includes("CLOCK_HOLD_REVIEW"));
  assert.equal(reviews.length, 1, "the candidate's own outage is raised for review");
  cheat.session.connectivity = "online";
  settleAssessments(store, back);
  assert.equal(cheat.attempt.creditedMs, 90_000 + RECONNECT_WINDOW_MS, "credited automatically: the drop and the reconnect window only");
  assert.equal(pendingMs(cheat.attempt), back - (over + RECONNECT_WINDOW_MS), "the rest waits for staff approval");
});

test("#148-1: a drop that is still going on stays confirmed while a few recover", () => {
  const t0 = 10_000_000;
  const n = MASS_OUTAGE.minSessions + 5;
  const { store, rows } = fleet(n, t0);
  settleAssessments(store, t0);
  const drop = t0 + 60_000;
  for (const r of rows) r.session.connectivity = "offline";
  for (let t = drop; t <= drop + 10 * 60_000; t += 5_000) {
    // Two candidates recover after a minute; the rest are still down together.
    if (t === drop + 60_000) for (const r of rows.slice(0, 2)) r.session.connectivity = "online";
    settleAssessments(store, t);
  }
  for (const r of rows.slice(2)) {
    assert.equal(r.attempt.offline?.confirmed, true);
    assert.equal(r.attempt.offline?.confirmedUntil, undefined);
  }
  for (const r of rows) r.session.connectivity = "online";
  const end = drop + 10 * 60_000 + 5_000;
  settleAssessments(store, end);
  for (const r of rows.slice(2)) { assert.equal(r.attempt.creditedMs, end - drop); assert.equal(pendingMs(r.attempt), 0); }
});
