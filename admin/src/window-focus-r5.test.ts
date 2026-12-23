import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BRIEF_BATCH_MAX, BRIEF_FLUSH_MS, FOCUS_BUDGET_MS, FOCUS_GRACE_MS, RETURN_MERGE_MS, watchWindowFocus, type ExamPageSignal, type SignalExtra } from "./window-focus";

/**
 * Round 5 (#135, #136): the exam page's focus watcher.
 * - Flicker: 1.4 s in another window and 0.1 s back, repeated, was never reported (every blur was
 *   under the 1.5 s grace). A rolling budget now counts every blur: once about 5 s in 60 s is spent,
 *   focus_lost goes out at once. Blurs under the grace are reported as brief leaves, in batches.
 * - Every report carries occurred_at, the blur (or return) time.
 * - A watcher started again after a pause reports focus_returned when a loss was reported before.
 */

type Sent = { kind: ExamPageSignal; extra?: SignalExtra; at: number };

function harness(focused = true, target = makeTarget(focused)) {
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let next = 0;
  const sent: Sent[] = [];
  const t = {
    set: (fn: () => void, ms: number) => { const id = ++next; timers.push({ at: clock + ms, fn, id }); return id; },
    clear: (id: unknown) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); },
    now: () => clock,
  };
  const start = () => watchWindowFocus(target, (kind, extra) => sent.push({ kind, extra, at: clock }), FOCUS_GRACE_MS, t);
  let stop = start();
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
  const fire = (type: "blur" | "focus") => { target.state.focused = type === "focus"; target.listeners.get(type)?.(); };
  return { sent, advance, fire, target, get clock() { return clock; }, stop: () => stop(), restart: () => { stop = start(); } };
}

function makeTarget(focused: boolean) {
  const listeners = new Map<string, () => void>();
  const state = { focused };
  return {
    listeners, state,
    addEventListener: (type: string, fn: () => void) => { listeners.set(type, fn); },
    removeEventListener: (type: string) => { listeners.delete(type); },
    document: { hasFocus: () => state.focused },
  };
}

test("r5 flicker: 1.4 s away and 0.1 s back is reported once the unfocused budget is spent, dated from the blur", () => {
  const h = harness();
  let away = 0;
  while (h.clock < 60 * 60_000) {
    h.fire("blur"); h.advance(FOCUS_GRACE_MS - 100); away += FOCUS_GRACE_MS - 100;
    h.fire("focus"); h.advance(100);
  }
  h.advance(RETURN_MERGE_MS); // the last return is reported once focus stayed back (#137 F4)
  const first = h.sent.find((s) => s.kind === "focus_lost");
  assert.ok(first, "focus_lost is reported");
  assert.ok(first.at <= FOCUS_BUDGET_MS + 2 * FOCUS_GRACE_MS, `first reported at ${first.at} ms`);
  assert.ok(first.extra?.occurred_at !== undefined && first.extra.occurred_at < first.at, "dated from the blur, before it was sent");
  // What the server sees as away: reported losses from blur to return, plus the brief leaves.
  let seen = 0, lostAt: number | undefined;
  for (const s of h.sent) {
    if (s.kind === "focus_lost") lostAt = s.extra!.occurred_at;
    if (s.kind === "focus_returned" && lostAt !== undefined) { seen += s.extra!.occurred_at! - lostAt; lostAt = undefined; }
    if (s.kind === "focus_brief") seen += s.extra!.leaves!.reduce((sum, leaf) => sum + leaf.ms, 0);
  }
  assert.ok(seen / away > 0.99, `the server sees ${(100 * seen / away).toFixed(1)} % of the time away`);
});

test("r5 blurs under the grace are reported as brief leaves, batched, with when and how long", () => {
  const h = harness();
  // Three 0.5 s blurs: far under the budget, none reported on its own.
  for (let i = 0; i < 3; i++) { h.fire("blur"); h.advance(500); h.fire("focus"); h.advance(1_000); }
  assert.equal(h.sent.length, 0, "a batch waits");
  h.advance(BRIEF_FLUSH_MS);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief"]);
  assert.deepEqual(h.sent[0].extra?.leaves, [{ at: 0, ms: 500 }, { at: 1_500, ms: 500 }, { at: 3_000, ms: 500 }]);
  // A full batch goes at once.
  h.sent.length = 0;
  for (let i = 0; i < BRIEF_BATCH_MAX; i++) { h.fire("blur"); h.advance(10); h.fire("focus"); if (i < BRIEF_BATCH_MAX - 1) h.advance(100); }
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief"], "sent as soon as the batch is full");
  assert.equal(h.sent[0].extra!.leaves!.length, BRIEF_BATCH_MAX);
  h.advance(BRIEF_FLUSH_MS);
  assert.equal(h.sent.length, 1, "nothing left to send");
});

test("r5 pending brief leaves are sent before a focus_lost, so the server gets them in order", () => {
  const h = harness();
  h.fire("blur"); h.advance(400); h.fire("focus"); h.advance(1_000);
  h.fire("blur"); h.advance(FOCUS_GRACE_MS);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief", "focus_lost"]);
  assert.equal(h.sent[1].extra?.occurred_at, 1_400);
  h.fire("focus"); h.advance(RETURN_MERGE_MS);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief", "focus_lost", "focus_returned"]);
  assert.equal(h.sent[2].extra?.occurred_at, 1_400 + FOCUS_GRACE_MS);
});

test("r5 the budget is rolling: unfocused time older than a minute no longer counts", () => {
  const h = harness();
  // 4.2 s spent in three 1.4 s blurs.
  for (let i = 0; i < 3; i++) { h.fire("blur"); h.advance(1_400); h.fire("focus"); h.advance(100); }
  h.advance(BRIEF_FLUSH_MS);
  h.sent.length = 0;
  // Within the minute, a 1 s blur passes the budget and is reported before the grace.
  h.advance(30_000);
  h.fire("blur"); h.advance(1_000);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost"], "the budget ran out during this blur");
  h.fire("focus"); h.advance(RETURN_MERGE_MS);
  h.sent.length = 0;
  // A minute later the budget is back: a 1 s blur is brief again.
  h.advance(61_000);
  h.fire("blur"); h.advance(1_000); h.fire("focus"); h.advance(BRIEF_FLUSH_MS);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief"]);
});

test("r5 only the part of an unfocused period inside the last minute counts toward the budget", () => {
  const h = harness();
  h.fire("blur"); h.advance(4_500); h.fire("focus"); h.advance(RETURN_MERGE_MS); // reported: 0 to 4.5 s
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost", "focus_returned"]);
  h.sent.length = 0;
  h.advance(62_000 - h.clock); // the window now starts at 2 s: 2.5 s of that loss still counts
  h.fire("blur"); h.advance(1_400); h.fire("focus"); h.advance(BRIEF_FLUSH_MS);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief"], "2.5 s + 1.4 s is under the budget");
});

test("r5 a loss reported before a pause is ended when the page watches again with focus back (judge5)", () => {
  const h = harness();
  h.fire("blur"); h.advance(FOCUS_GRACE_MS);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost"]);
  h.stop(); // the view leaves "active": the effect cleans up
  h.target.state.focused = true; // the candidate clicks back in during the pause: nobody listens
  h.restart();
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost", "focus_returned"]);
  // And a watcher that starts unfocused after a reported loss does not report it twice.
  h.fire("blur"); h.advance(FOCUS_GRACE_MS);
  h.stop();
  h.restart();
  h.advance(FOCUS_GRACE_MS * 2);
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_lost", "focus_returned", "focus_lost"]);
});

test("r5 brief leaves still pending when the watcher stops are sent, not lost", () => {
  const h = harness();
  h.fire("blur"); h.advance(300); h.fire("focus");
  h.stop();
  assert.deepEqual(h.sent.map((s) => s.kind), ["focus_brief"]);
});

test("r5 the candidate page reports its current state when it becomes active, and its notice mentions focus", () => {
  const page = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  assert.match(page, /report\("state", \{ state: \{ visible: !document\.hidden, focused: document\.hasFocus\(\), fullscreen: !!document\.fullscreenElement \} \}\)/);
  assert.match(page, /sent_at: Date\.now\(\)/, "every signal carries the page's send time");
  assert.match(page, /away\.visibility\(document\.hidden, Date\.now\(\)\)/, "visibility and full-screen changes are dated when they happen (#137: reportPageAway)");
  assert.match(page, /another window has the focus/i, "the candidate is told focus is reported");
});
