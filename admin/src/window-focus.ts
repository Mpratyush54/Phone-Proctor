/** Exam-page signals the candidate page reports (server: signals.ts `EXAM_WINDOW_SIGNALS`). */
export type ExamPageSignal = "hidden" | "visible" | "fullscreen_left" | "fullscreen_entered" | "focus_lost" | "focus_returned" | "clipboard_blocked";

/** Focus may be away this long before the page reports it: its own file pickers, dialogs and frames come back sooner. */
export const FOCUS_GRACE_MS = 1_500;

type FocusTarget = {
  addEventListener(type: "blur" | "focus", listener: () => void): void;
  removeEventListener(type: "blur" | "focus", listener: () => void): void;
  document: { hasFocus(): boolean };
};
type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
const defaultTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/**
 * Report the exam window losing focus to another window (#133): an always-on-top window over the
 * full-screen page neither hides the page nor leaves full screen, so only focus shows it. A blur
 * becomes `focus_lost` once focus has stayed away for `graceMs` (the page's own frames keep
 * `document.hasFocus()`); `focus_returned` follows only a reported loss. Returns the cleanup.
 */
export function watchWindowFocus(target: FocusTarget, report: (kind: ExamPageSignal) => void, graceMs = FOCUS_GRACE_MS, timers: Timers = defaultTimers) {
  let pending: unknown;
  let lost = false;
  const cancel = () => { if (pending !== undefined) { timers.clear(pending); pending = undefined; } };
  const blur = () => {
    cancel();
    pending = timers.set(() => {
      pending = undefined;
      if (lost || target.document.hasFocus()) return;
      lost = true;
      report("focus_lost");
    }, graceMs);
  };
  const focus = () => {
    cancel();
    if (!lost) return;
    lost = false;
    report("focus_returned");
  };
  target.addEventListener("blur", blur);
  target.addEventListener("focus", focus);
  // Already unfocused when the exam starts (opened behind another window): same rule.
  if (!target.document.hasFocus()) blur();
  return () => {
    cancel();
    target.removeEventListener("blur", blur);
    target.removeEventListener("focus", focus);
  };
}
