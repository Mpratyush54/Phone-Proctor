import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { noteExamWindowSignal, signalsDue, signalsTick } from "../src/signals.js";
import { collapseFindings, type QueueFinding } from "../../admin/src/queue.js";

/**
 * Round 9 (#141), the correctness judge:
 * - J9-1: a leave carried through a staff pause (its episode already open) restarts on resume, but the
 *   page has not reported yet. Its first report says it is back: the time between the resume and that
 *   report is not time away, the unreported span does not count toward the frequent or whole-exam rules
 *   until it is confirmed (a report that it is away, or resumeReportMs past its grace with no report),
 *   and the episode ends at the pause. The same for a no_report leave opened by the clock and paused.
 * - J9-2: a report arriving after the clock should already have opened a no_report leave (ticks lagging)
 *   gives the same result as on-time ticks: one leave, counted.
 * - J9-3: a single leave paused under its grace restarts at the resume; the whole-exam total it reaches
 *   alone still merges into its line (the leave carries its first live start, `left_at`).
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
const ticks = (store: Store, from: number, to: number) => { for (let t = from; t <= to; t += 1_000) tick(store, t); };
type Episode = { type: string; startedAt: number; endedAt?: number; details?: Record<string, unknown> };
type WithEpisodes = { ai?: { episodes: Episode[] } };
const left = (s: WithEpisodes) => (s.ai?.episodes ?? []).filter((e) => e.type === "EXAM_WINDOW_LEFT");
const full = (s: WithEpisodes) => left(s).filter((e) => e.details?.reason === undefined);
const cumulative = (s: WithEpisodes) => left(s).filter((e) => e.details?.reason === "cumulative");
const ALL_FINE = { state: { visible: true, focused: true, fullscreen: true } };

/** Hidden from +1 s, 49 s on the clock, paused at +51 s (episode open), resumed at +100 s; ticks to +111 s. */
function carriedLeave(code: string) {
  const { store, s } = examWithCandidate(code);
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, ALL_FINE);
  noteExamWindowSignal(store, s.id, "hidden", t0 + 1_000, { occurred_at: t0 + 1_000, sent_at: t0 + 1_000 });
  ticks(store, t0 + 2_000, t0 + 50_000);
  s.desired = "PAUSED"; tick(store, t0 + 51_000);
  assert.equal(s.signals!.window!.total!.awayMs, 50_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 100_000);
  ticks(store, t0 + 101_000, t0 + 111_000);
  return { store, s, t0 };
}

test("J9-1 a carried leave whose first report after the resume says back: no resumed time, no whole-exam flag", () => {
  const { store, s, t0 } = carriedLeave("J91a");
  assert.equal(cumulative(s).length, 0, "the unreported resumed span does not count toward the whole-exam rule");
  noteExamWindowSignal(store, s.id, "state", t0 + 112_000, ALL_FINE);
  ticks(store, t0 + 113_000, t0 + 140_000);
  assert.equal(s.signals!.window!.total!.awayMs, 50_000, "time away excludes the resumed span");
  assert.equal(s.signals!.window!.total!.leaves, 1);
  assert.equal(cumulative(s).length, 0, JSON.stringify(left(s)));
  const leaves = full(s);
  assert.equal(leaves.length, 1, JSON.stringify(leaves));
  assert.equal(leaves[0].startedAt, t0 + 1_000);
  assert.equal(leaves[0].endedAt, t0 + 51_000, "the leave ends at the pause, not at the report");
});

test("J9-1 a carried leave with no report past its grace plus resumeReportMs counts from the resume", () => {
  const { store, s, t0 } = carriedLeave("J91b");
  ticks(store, t0 + 112_000, t0 + 129_000);
  // Confirmed at +115 s (grace 5 s + resumeReportMs 10 s): 50 s + 15 s is over the whole-exam limit.
  const cum = cumulative(s);
  assert.equal(cum.length, 1, JSON.stringify(left(s)));
  assert.equal(cum[0].startedAt, t0 + 115_000);
  noteExamWindowSignal(store, s.id, "state", t0 + 130_000, ALL_FINE);
  ticks(store, t0 + 131_000, t0 + 150_000);
  assert.equal(s.signals!.window!.total!.awayMs, 80_000, "50 s before the pause, 30 s after the resume");
  const leaves = full(s);
  assert.equal(leaves.length, 1, JSON.stringify(leaves));
  assert.equal(leaves[0].endedAt, t0 + 130_000);
});

test("J9-1 a carried leave whose first report says still away counts from the resume", () => {
  const { store, s, t0 } = carriedLeave("J91c");
  noteExamWindowSignal(store, s.id, "state", t0 + 112_000, { state: { visible: false } });
  ticks(store, t0 + 113_000, t0 + 120_000);
  assert.equal(cumulative(s).length, 1, "50 s + 20 s away");
  noteExamWindowSignal(store, s.id, "visible", t0 + 120_000);
  ticks(store, t0 + 121_000, t0 + 140_000);
  assert.equal(s.signals!.window!.total!.awayMs, 70_000);
  assert.equal(full(s)[0].endedAt, t0 + 120_000);
});

test("J9-1 a no_report leave opened by the clock and paused: a later back report adds nothing and ends it at the pause", () => {
  const { store, s } = examWithCandidate("J91d");
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, ALL_FINE);
  s.desired = "PAUSED"; tick(store, t0 + 10_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 20_000);         // silent resume
  ticks(store, t0 + 21_000, t0 + 69_000);                  // no_report opens at +35 s
  assert.equal(full(s).length, 1);
  assert.deepEqual(full(s)[0].details?.how, ["no_report"]);
  s.desired = "PAUSED"; tick(store, t0 + 70_000);          // 50 s counted
  assert.equal(s.signals!.window!.total!.awayMs, 50_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 120_000);
  ticks(store, t0 + 121_000, t0 + 131_000);
  assert.equal(cumulative(s).length, 0, "the unreported resumed span does not count toward the whole-exam rule");
  noteExamWindowSignal(store, s.id, "state", t0 + 132_000, ALL_FINE);
  ticks(store, t0 + 133_000, t0 + 160_000);
  assert.equal(s.signals!.window!.total!.awayMs, 50_000);
  assert.equal(s.signals!.window!.total!.leaves, 1);
  assert.equal(cumulative(s).length, 0, JSON.stringify(left(s)));
  assert.equal(full(s).length, 1, JSON.stringify(left(s)));
  assert.equal(full(s)[0].endedAt, t0 + 70_000, "the leave ends at the pause");
});

test("J9-1 an unreported resumed span does not count toward the frequent rule before it is confirmed", () => {
  const { store, s } = examWithCandidate("J91e");
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, ALL_FINE);
  // Three short counted leaves (2 s each), then a fourth carried through a pause: 6 s + 24 s = 30 s, at the limit.
  for (const at of [1_000, 11_000, 21_000]) {
    noteExamWindowSignal(store, s.id, "hidden", t0 + at, { occurred_at: t0 + at, sent_at: t0 + at });
    noteExamWindowSignal(store, s.id, "visible", t0 + at + 2_000, { occurred_at: t0 + at + 2_000, sent_at: t0 + at + 2_000 });
  }
  noteExamWindowSignal(store, s.id, "hidden", t0 + 31_000, { occurred_at: t0 + 31_000, sent_at: t0 + 31_000 });
  ticks(store, t0 + 32_000, t0 + 54_000);
  s.desired = "PAUSED"; tick(store, t0 + 55_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 60_000);
  ticks(store, t0 + 61_000, t0 + 73_000);
  const frequent = left(s).filter((e) => e.details?.reason === "frequent");
  assert.equal(frequent.length, 0, JSON.stringify(left(s)));
  noteExamWindowSignal(store, s.id, "state", t0 + 74_000, ALL_FINE);
  ticks(store, t0 + 75_000, t0 + 90_000);
  assert.equal(left(s).filter((e) => e.details?.reason === "frequent").length, 0, JSON.stringify(left(s)));
});

test("J9-1 paused again before the page reported: no time for the unreported span, and the leave still ends at the first pause", () => {
  const { store, s, t0 } = carriedLeave("J91f");
  s.desired = "PAUSED"; tick(store, t0 + 112_000);
  assert.equal(s.signals!.window!.total!.awayMs, 50_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 150_000);
  ticks(store, t0 + 151_000, t0 + 155_000);
  noteExamWindowSignal(store, s.id, "state", t0 + 156_000, ALL_FINE);
  ticks(store, t0 + 157_000, t0 + 180_000);
  assert.equal(s.signals!.window!.total!.awayMs, 50_000);
  assert.equal(cumulative(s).length, 0, JSON.stringify(left(s)));
  assert.equal(full(s).length, 1, JSON.stringify(left(s)));
  assert.equal(full(s)[0].endedAt, t0 + 51_000);
});

/** A silent resume at +20 s; the page's first report (all fine) arrives at +40 s, dated +40 s. */
function lateReport(code: string, onTime: boolean) {
  const { store, s } = examWithCandidate(code);
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, ALL_FINE);
  s.desired = "PAUSED"; tick(store, t0 + 10_000);
  s.desired = "IN_EXAM"; tick(store, t0 + 20_000);
  if (onTime) ticks(store, t0 + 21_000, t0 + 39_000);
  noteExamWindowSignal(store, s.id, "state", t0 + 40_000, ALL_FINE);
  ticks(store, t0 + 41_000, t0 + 70_000);
  const w = s.signals!.window!;
  return { total: w.total, leaves: left(s).map((e) => [e.startedAt - t0, e.endedAt === undefined ? null : e.endedAt - t0, e.details]) };
}

test("J9-2 a late 'all fine' report after the clock should have opened a no_report leave: one counted leave", () => {
  const late = lateReport("J92a", false);
  assert.equal(late.leaves.length, 1, JSON.stringify(late));
  assert.equal(late.total?.leaves, 1, JSON.stringify(late));
  assert.equal(late.total?.awayMs, 20_000, JSON.stringify(late));
});

test("J9-2 the result does not depend on tick timing", () => {
  const late = lateReport("J92b", false);
  const onTime = lateReport("J92c", true);
  assert.deepEqual({ ...late.total, first: 0 }, { ...onTime.total, first: 0 });
  assert.deepEqual(late.leaves, onTime.leaves);
});

test("J9-3 a single leave paused under its grace: the whole-exam total merges into its line", () => {
  const { store, s } = examWithCandidate("J93");
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, ALL_FINE);
  noteExamWindowSignal(store, s.id, "hidden", t0 + 1_000, { occurred_at: t0 + 1_000, sent_at: t0 + 1_000 });
  tick(store, t0 + 2_000);
  s.desired = "PAUSED"; tick(store, t0 + 3_000);          // paused 2 s into the leave (under its grace)
  s.desired = "IN_EXAM"; tick(store, t0 + 60_000);        // resumed
  noteExamWindowSignal(store, s.id, "state", t0 + 66_000, { state: { visible: false } }); // still away
  ticks(store, t0 + 67_000, t0 + 140_000);
  assert.equal(s.signals!.window!.total!.leaves, 1);
  const eps = left(s);
  assert.equal(cumulative(s).length, 1);
  const leave = full(s)[0];
  assert.equal(leave.startedAt, t0 + 60_000, "the leave's episode starts at the resume");
  assert.equal(leave.details?.left_at, t0 + 1_000, "it carries its first live start");
  const findings = eps.map((e) => ({ type: e.type, source: "exam_page", started_at: e.startedAt, ended_at: e.endedAt ?? null, details: e.details })) as QueueFinding[];
  const lines = collapseFindings(findings, t0 + 140_000);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].overExamTotal, true);
});
