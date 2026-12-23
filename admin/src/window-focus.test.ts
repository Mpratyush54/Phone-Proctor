import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FOCUS_GRACE_MS, RETURN_MERGE_MS, watchWindowFocus, type ExamPageSignal } from "./window-focus";

function harness(focused = true) {
  const listeners = new Map<string, () => void>();
  let clock = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let next = 0;
  const state = { focused };
  const target = {
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
    document: { hasFocus: () => state.focused },
  };
  const sent: ExamPageSignal[] = [];
  const stop = watchWindowFocus(target, (kind) => sent.push(kind), FOCUS_GRACE_MS, {
    set: (fn, ms) => { const id = ++next; timers.push({ at: clock + ms, fn, id }); return id; },
    clear: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const t of timers.filter((t) => t.at <= clock)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
  };
  const fire = (type: "blur" | "focus") => { state.focused = type === "focus"; listeners.get(type)?.(); };
  return { sent, advance, fire, stop, listeners, state };
}

test("#133 focus lost to another window is reported after the grace period, and its return after a reported loss", () => {
  const h = harness();
  h.fire("blur");
  h.advance(FOCUS_GRACE_MS - 1);
  assert.deepEqual(h.sent, []);
  h.advance(1);
  assert.deepEqual(h.sent, ["focus_lost"]);
  h.fire("focus");
  h.advance(RETURN_MERGE_MS); // reported once focus stayed back (#137 F4)
  assert.deepEqual(h.sent, ["focus_lost", "focus_returned"]);
});

test("#133 a blur shorter than the grace period, or one into the page's own frame, reports nothing", () => {
  const h = harness();
  h.fire("blur");
  h.advance(500);
  h.fire("focus");
  h.advance(5_000);
  assert.deepEqual(h.sent, []);
  // Focus moved into an embedded frame of the page: the document still has focus.
  h.listeners.get("blur")!();
  h.advance(FOCUS_GRACE_MS);
  assert.deepEqual(h.sent, []);
});

test("#133 a page that starts unfocused reports it; cleanup stops listening", () => {
  const h = harness(false);
  h.advance(FOCUS_GRACE_MS);
  assert.deepEqual(h.sent, ["focus_lost"]);
  h.stop();
  assert.equal(h.listeners.size, 0);
});

test("#133 the candidate page wires window focus into its exam-page signals", () => {
  const page = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  assert.match(page, /watchWindowFocus\(window, report\)/);
  assert.match(page, /function report\(kind: ExamPageSignal, extra: SignalExtra = \{\}\)/);
});
