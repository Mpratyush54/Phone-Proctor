import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FOCUS_GRACE_MS, RETURN_MERGE_MS, reportPageAway, watchWindowFocus, type ExamPageSignal, type SignalExtra } from "./window-focus";

/**
 * Round 6 (#137): the exam page's focus watcher and visibility reporter.
 * - Brief glances waiting in a batch are sent before `hidden` or `fullscreen_left`: the server
 *   then has them before it learns the page is away.
 * - A fast focus flicker after the budget is spent is one loss, not a signal per blur (judge F4):
 *   a return is reported only once focus has stayed back RETURN_MERGE_MS.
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
  return { sent, advance, fire, focus, report, get clock() { return clock; } };
}

test("r6 glances waiting in a batch are sent before the page reports itself hidden", () => {
  const h = harness();
  const away = reportPageAway(h.focus, h.report);
  for (let i = 0; i < 3; i++) { h.fire("blur"); h.advance(600); h.fire("focus"); h.advance(500); }
  assert.equal(h.sent.length, 0, "the batch waits");
  h.fire("blur");
  away.visibility(true, h.clock);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief", "hidden"]);
  assert.equal(h.sent[0].extra?.leaves?.length, 3);
  assert.equal(h.sent[1].extra?.occurred_at, h.clock);
  // Back: visible is reported at once; nothing is waiting to go first.
  away.visibility(false, h.clock + 2_000);
  assert.equal(h.sent.at(-1)?.kind, "visible");
});

test("r6 glances waiting in a batch are sent before the page reports leaving full screen", () => {
  const h = harness();
  const away = reportPageAway(h.focus, h.report);
  h.fire("blur"); h.advance(700); h.fire("focus"); h.advance(500);
  away.fullscreen(false, h.clock);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief", "fullscreen_left"]);
  away.fullscreen(true, h.clock + 1_000);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief", "fullscreen_left", "fullscreen_entered"]);
});

test("r6 the candidate page reports visibility and full screen through reportPageAway", () => {
  const page = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  assert.match(page, /const away = reportPageAway\(focus, report\)/);
  assert.match(page, /away\.visibility\(document\.hidden, Date\.now\(\)\)/);
  assert.match(page, /away\.fullscreen\(!!document\.fullscreenElement, Date\.now\(\)\)/);
});

test("r6 F4 a fast focus flicker does not make the page send unbounded signals", () => {
  const h = harness();
  // 60 s of a window stealing focus for 90 ms every 100 ms.
  for (let i = 0; i < 600; i++) { h.fire("blur"); h.advance(90); h.fire("focus"); h.advance(10); }
  const perSecond = h.sent.length / 60;
  assert.ok(perSecond <= 2, `${perSecond.toFixed(1)} signals/s from one page`);
  assert.ok(h.sent.some((s) => s.kind === "focus_lost"), "the flicker is still reported");
  // Focus back for good: the return is reported once, dated from the last return.
  const back = h.clock - 10;
  h.advance(RETURN_MERGE_MS + 100);
  const returned = h.sent.filter((s) => s.kind === "focus_returned");
  assert.equal(returned.length, 1);
  assert.equal(returned[0].extra?.occurred_at, back);
});

test("r6 F4 a return is reported once focus has stayed back; a blur within it continues the loss", () => {
  const h = harness();
  h.fire("blur"); h.advance(3_000); // past the grace: focus_lost
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost"]);
  h.fire("focus"); h.advance(RETURN_MERGE_MS - 200);
  h.fire("blur"); h.advance(2_000);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost"], "one loss");
  h.fire("focus");
  const back = h.clock;
  h.advance(RETURN_MERGE_MS);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost", "focus_returned"]);
  assert.equal(h.sent[1].extra?.occurred_at, back);
});

test("r6 F4 stopping the watcher with a return waiting reports the return", () => {
  const h = harness();
  h.fire("blur"); h.advance(3_000);
  h.fire("focus");
  const back = h.clock;
  h.focus();
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost", "focus_returned"]);
  assert.equal(h.sent[1].extra?.occurred_at, back);
});
