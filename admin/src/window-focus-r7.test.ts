import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BRIEF_FLUSH_MS, FOCUS_GRACE_MS, reportPageAway, watchWindowFocus, type ExamPageSignal, type SignalExtra } from "./window-focus";
import { collapseFindings, describeFinding, describeFindingDetails, findingLabel, problemCount, type QueueFinding } from "./queue";
import { describeServerEvent } from "./timeline";

/**
 * Round 7 (#139):
 * - J7-1: a minimise shorter than the focus grace is one leave (the hidden report), not also a brief
 *   blur: the page does not queue a blur that a hidden or fullscreen_left report covered.
 * - G4: the candidate view asks the page to report where it stands (`reportState`).
 * - Frequent and whole-exam flags are dated when crossed; the first leave's time is shown as a detail.
 * - One ongoing leave is not listed twice (a focus leave plus a whole-exam line for that same leave).
 * - A leave with no report after a resume (`no_report`) is worded as such.
 */

type Sent = { kind: ExamPageSignal; extra?: SignalExtra; at: number };

function harness() {
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let next = 0;
  const sent: Sent[] = [];
  const listeners = new Map<string, () => void>();
  const state = { focused: true };
  const target = {
    addEventListener: (type: string, fn: () => void) => { listeners.set(type, fn); },
    removeEventListener: (type: string) => { listeners.delete(type); },
    document: { hasFocus: () => state.focused },
  };
  const report = (kind: ExamPageSignal, extra?: SignalExtra) => { sent.push({ kind, extra, at: clock }); };
  const focus = watchWindowFocus(target, report, FOCUS_GRACE_MS, {
    set: (fn, ms) => { const id = ++next; timers.push({ at: clock + ms, fn, id }); return id; },
    clear: (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); },
    now: () => clock,
  });
  const away = reportPageAway(focus, report);
  const advance = (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock = Math.max(clock, due.at);
      timers.splice(timers.indexOf(due), 1);
      due.fn();
    }
    clock = end;
  };
  const fire = (type: "blur" | "focus") => { state.focused = type === "focus"; listeners.get(type)?.(); };
  return { sent, advance, fire, away, get clock() { return clock; } };
}
const briefs = (sent: Sent[]) => sent.filter((s) => s.kind === "focus_brief").flatMap((s) => s.extra?.leaves ?? []);

test("r7 a 1 s minimise is reported as hidden only, not also as a brief blur", () => {
  const h = harness();
  for (let i = 0; i < 3; i++) {
    h.fire("blur"); h.away.visibility(true, h.clock);
    h.advance(1_000);
    h.away.visibility(false, h.clock); h.fire("focus");
    h.advance(BRIEF_FLUSH_MS + 1_000);
  }
  assert.equal(briefs(h.sent).length, 0, JSON.stringify(h.sent));
  assert.equal(h.sent.filter((s) => s.kind === "hidden").length, 3);
});

test("r7 hidden before the blur (another event order) and a short trip out of full screen are not brief blurs either", () => {
  const h = harness();
  h.away.visibility(true, h.clock); h.fire("blur");
  h.advance(800);
  h.away.visibility(false, h.clock); h.fire("focus");
  h.fire("blur"); h.away.fullscreen(false, h.clock);
  h.advance(600);
  h.away.fullscreen(true, h.clock); h.fire("focus");
  h.advance(BRIEF_FLUSH_MS + 1_000);
  assert.equal(briefs(h.sent).length, 0, JSON.stringify(h.sent));
});

test("r7 a glance of its own after a minimise is still a brief blur", () => {
  const h = harness();
  h.fire("blur"); h.away.visibility(true, h.clock);
  h.advance(1_000);
  h.away.visibility(false, h.clock); h.fire("focus");
  h.advance(2_000);
  h.fire("blur"); h.advance(700); h.fire("focus");
  h.advance(BRIEF_FLUSH_MS + 1_000);
  assert.deepEqual(briefs(h.sent).map((b) => b.ms), [700]);
});

test("r7 the candidate page reports where it stands when the server asks (reportState)", () => {
  const page = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  assert.match(page, /view\?\.reportState/);
});

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

test("r7 frequent and whole-exam flags name their first leave; the timeline counts are as of the crossing", () => {
  const first = Date.UTC(2026, 10, 29, 9, 2);
  const frequent = describeFindingDetails("EXAM_WINDOW_LEFT", { reason: "frequent", leaves: 5, away_s: 20, first_at: first }, undefined, "by_then");
  assert.equal(frequent, `left 5 times within 5 minutes by then, the first at ${clock(first)}, 20 s away in total`);
  const event = describeServerEvent({ id: 1, at: first + 80_000, event_type: "AI_FLAG", details: { type: "EXAM_WINDOW_LEFT", phase: "start", source: "exam_page",
    details: { reason: "cumulative", leaves: 11, away_s: 45, first_at: first } } });
  assert.equal(event, `Exam page left again and again (left 11 times during the exam by then, the first at ${clock(first)}, 45 s away in total): started. Reported by the exam page.`);
  // Older flags without the detail read as before.
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { reason: "frequent", leaves: 5, away_s: 20 }, undefined, "so_far"),
    "left 5 times within 5 minutes so far, 20 s away in total");
});

test("r7 one ongoing leave is listed once, not as a focus leave and a whole-exam line for the same leave", () => {
  const now = 1_000_000;
  const findings: QueueFinding[] = [
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 90_000, ended_at: null, details: { how: ["focus_lost"] } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 25_000, ended_at: null, details: { reason: "cumulative", leaves: 1, away_s: 65, first_at: now - 90_000 } },
  ];
  const lines = collapseFindings(findings, now);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(describeFinding(lines[0], now),
    "Another window had the focus over the exam page · ongoing for 2 min · over the exam's limit for time away · reported by the exam page");
  assert.equal(problemCount({ findings }, now), 1);
  // Two leaves make the total its own cause: both lines stay.
  const two = [findings[0], { ...findings[1], details: { reason: "cumulative", leaves: 2, away_s: 70 } }];
  assert.equal(collapseFindings(two, now).length, 2);
  // The whole-exam line stays when the leave behind it has ended.
  assert.equal(collapseFindings([{ ...findings[0], ended_at: now - 1_000 }, findings[1]], now).length, 2);
});

test("r7 a leave with no report after the exam resumed is worded as such", () => {
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { how: ["no_report"] }), "Exam page did not report back after the exam resumed");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["no_report"] }), "");
});
