import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { noteExamWindowSignal, signalsDue, signalsTick } from "../src/signals.js";

/**
 * Round 8 (#140), the correctness judge:
 * - R8-1: a pause or reconnect within windowCloseAfterMs (10 s) of a leave's end marked the page
 *   silent while the ended leave was still closing; the silent marker revived it as `no_report`,
 *   dated from the old leave, and its time counted. The closing leave now ends at its own end first,
 *   and the silent wait starts fresh (its own grace plus resumeReportMs, dated from the resume).
 * - R8-2: a no_report leave opened by the clock was counted in the whole-exam total, but the
 *   frequent and whole-exam flags kept their old counts until the next page signal.
 */

function examWithCandidate(code: string) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, code, code, { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: code + "-s", display_name: "C" }]);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + code);
  const s = store.sessions.get(laptop.session_id)!;
  s.desired = s.observed = "IN_EXAM";
  s.connectivity = "online";
  return { store, s };
}
const tick = (store: Store, at: number) => { if (signalsDue(store, at)) signalsTick(store, at); };
type Episode = { type: string; startedAt: number; endedAt?: number; details?: Record<string, unknown> };
const left = (s: { ai?: { episodes: Episode[] } }) => (s.ai?.episodes ?? []).filter((e) => e.type === "EXAM_WINDOW_LEFT");
/** Leaves worded by how the page was left (no frequent, whole-exam or brief reason). */
const full = (s: { ai?: { episodes: Episode[] } }) => left(s).filter((e) => e.details?.reason === undefined);
const ALL_FINE = { state: { visible: true, focused: true, fullscreen: true } };

/** An 8 s hidden leave (+1 s to +9 s) that opened at +6 s; the episode is still closing at +9 s. */
function eightSecondLeave(code: string) {
  const { store, s } = examWithCandidate(code);
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, ALL_FINE);
  noteExamWindowSignal(store, s.id, "hidden", t0 + 1_000, { occurred_at: t0 + 1_000, sent_at: t0 + 1_000 });
  for (let t = t0 + 2_000; t <= t0 + 8_000; t += 1_000) tick(store, t);
  noteExamWindowSignal(store, s.id, "visible", t0 + 9_000, { occurred_at: t0 + 9_000, sent_at: t0 + 9_000 });
  return { store, s, t0 };
}

test("r8 a reconnect just after a leave ended does not reword it as no_report or add time away", () => {
  const { store, s, t0 } = eightSecondLeave("R8A");
  s.observed = "DEGRADED"; // a laptop reconnect
  tick(store, t0 + 10_000);
  s.observed = "IN_EXAM";
  tick(store, t0 + 13_000);
  // The ended leave is finished at its own end, as a hidden leave, on resume.
  assert.equal(full(s).length, 1);
  assert.equal(full(s)[0].endedAt, t0 + 9_000);
  assert.deepEqual(full(s)[0].details?.how, ["hidden"]);
  noteExamWindowSignal(store, s.id, "state", t0 + 18_000, ALL_FINE); // the honest page reports on its next poll
  for (let t = t0 + 19_000; t <= t0 + 60_000; t += 1_000) tick(store, t);
  const leaves = full(s);
  assert.equal(leaves.length, 1, JSON.stringify(leaves));
  assert.deepEqual(leaves[0].details?.how, ["hidden"]);
  assert.equal(leaves[0].startedAt, t0 + 1_000);
  assert.equal(leaves[0].endedAt, t0 + 9_000);
  assert.equal(s.signals!.window!.total!.awayMs, 8_000);
  assert.equal(s.signals!.window!.total!.leaves, 1);
});

test("r8 a short staff pause just after a leave ended: a silent page gets its own no_report leave, dated from the resume", () => {
  const { store, s, t0 } = eightSecondLeave("R8B");
  s.desired = "PAUSED"; tick(store, t0 + 10_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 13_000);
  // Fresh wait: the grace plus resumeReportMs from the resume (+28 s), not the old leave's clock.
  for (let t = t0 + 14_000; t <= t0 + 27_000; t += 1_000) tick(store, t);
  assert.equal(full(s).length, 1, "no no_report leave before its own wait is over");
  for (let t = t0 + 28_000; t <= t0 + 60_000; t += 1_000) tick(store, t);
  const leaves = full(s);
  assert.equal(leaves.length, 2, JSON.stringify(leaves));
  assert.deepEqual(leaves[0].details?.how, ["hidden"]);
  assert.equal(leaves[0].endedAt, t0 + 9_000);
  assert.deepEqual(leaves[1].details?.how, ["no_report"]);
  assert.equal(leaves[1].startedAt, t0 + 13_000);
  assert.equal(leaves[1].endedAt, undefined);
  // The silent span that opened counts: two leaves, and its time once it ends.
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 2);
  noteExamWindowSignal(store, s.id, "state", t0 + 61_000, ALL_FINE);
  assert.equal(w.total!.awayMs, 8_000 + 48_000);
});

test("r8 a no_report leave opened by the clock refreshes the whole-exam flag's count", () => {
  const { store, s } = examWithCandidate("R8C");
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, ALL_FINE);
  noteExamWindowSignal(store, s.id, "hidden", t0 + 1_000, { occurred_at: t0 + 1_000, sent_at: t0 + 1_000 });
  for (let t = t0 + 2_000; t <= t0 + 70_000; t += 1_000) tick(store, t); // 69 s away: whole-exam total crossed
  noteExamWindowSignal(store, s.id, "visible", t0 + 70_000, { occurred_at: t0 + 70_000, sent_at: t0 + 70_000 });
  for (let t = t0 + 71_000; t <= t0 + 90_000; t += 1_000) tick(store, t);
  const cum = () => s.signals!.conditions.EXAM_WINDOW_CUMULATIVE;
  assert.equal(cum().details.leaves, 1);
  s.desired = "PAUSED"; tick(store, t0 + 100_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 160_000);
  for (let t = t0 + 161_000; t <= t0 + 200_000; t += 1_000) tick(store, t); // silent page: no_report leave opens at +175 s
  assert.equal(s.signals!.window!.total!.leaves, 2);
  assert.equal(cum().details.leaves, 2, JSON.stringify(cum().details));
  assert.equal(cum().details.first_at, t0 + 1_000);
  // The stored whole-exam episode carries the same count (the console reads it).
  const episode = left(s).find((e) => e.details?.reason === "cumulative")!;
  assert.equal(episode.details?.leaves, 2);
});
