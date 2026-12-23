/** Exam-page signals the candidate page reports (server: signals.ts `EXAM_WINDOW_SIGNALS`). */
export type ExamPageSignal = "hidden" | "visible" | "fullscreen_left" | "fullscreen_entered" | "focus_lost" | "focus_returned" | "clipboard_blocked"
  | "state" | "focus_brief";

/** What a signal carries besides its kind (server: signals.ts `ExamWindowExtra`). Times are this page's clock (ms). */
export type SignalExtra = {
  /** When it happened: the blur, the return, the visibility change. */
  occurred_at?: number;
  /** `state`: where the page stands now. */
  state?: { visible: boolean; focused: boolean; fullscreen: boolean };
  /** `focus_brief`: blurs under the grace, each from `at` for `ms`. */
  leaves?: Array<{ at: number; ms: number }>;
};

/** Focus may be away this long before the page reports it: its own file pickers, dialogs and frames come back sooner. */
export const FOCUS_GRACE_MS = 1_500;
/** Unfocused time allowed within FOCUS_BUDGET_WINDOW_MS, counting every blur (#136, like the phone's LeaveDetector #14). */
export const FOCUS_BUDGET_MS = 5_000;
export const FOCUS_BUDGET_WINDOW_MS = 60_000;
/** Brief blurs are sent in batches: at most this long after the first one waits, or once this many wait. */
export const BRIEF_FLUSH_MS = 10_000;
export const BRIEF_BATCH_MAX = 20;
/**
 * A return is reported once focus has stayed back this long (#137 F4): a window flickering over the page
 * after the budget is spent is one loss, not two signals per blur.
 */
export const RETURN_MERGE_MS = 1_000;

type FocusTarget = {
  addEventListener(type: "blur" | "focus", listener: () => void): void;
  removeEventListener(type: "blur" | "focus", listener: () => void): void;
  document: { hasFocus(): boolean };
};
type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void; now?: () => number };
const defaultTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>), now: () => Date.now() };

/**
 * Whether a loss reported to the server is still open, per window (#135). It outlives one watcher:
 * the page stops watching while the exam is paused, and the next watcher must end that loss.
 */
const reported = new WeakMap<object, { lost: boolean }>();

/**
 * The watcher's cleanup, which can also send the brief leaves waiting now (`flush`). `away` tells it
 * whether the page is reported away by other means (hidden, out of full screen, #139): a blur that
 * report covers is part of that leave, not a brief one as well.
 */
export type FocusWatch = (() => void) & { flush: () => void; away: (isAway: boolean) => void };

/**
 * Report the exam window losing focus to another window (#133): an always-on-top window over the
 * full-screen page neither hides the page nor leaves full screen, so only focus shows it.
 *
 * - A blur becomes `focus_lost` once focus has stayed away for `graceMs` (the page's own frames keep
 *   `document.hasFocus()`), or at once when the rolling budget runs out (#136): every blur's
 *   unfocused time counts, and more than FOCUS_BUDGET_MS within FOCUS_BUDGET_WINDOW_MS is reported
 *   however short each blur is. `focus_returned` follows only a reported loss.
 * - A blur shorter than the grace is a brief leave: sent in batches (`focus_brief`), never on its own.
 *   Not when the page reported itself hidden or out of full screen during it, or was so when it began
 *   (#139 J7-1, `away`): a short minimise is that one leave, not a leave and a glance.
 * - Every report says when it happened (`occurred_at`): a loss is dated from its blur.
 * - Starting again (after a pause) with focus back ends a loss reported before (#135).
 * - A return is reported once focus has stayed back RETURN_MERGE_MS (#137 F4), dated from the return:
 *   a blur within that time continues the loss.
 *
 * Returns the cleanup, which sends brief leaves still waiting (and a return still waiting); its `flush`
 * sends the brief leaves now (before the page reports itself hidden or out of full screen, #137).
 */
export function watchWindowFocus(target: FocusTarget, report: (kind: ExamPageSignal, extra?: SignalExtra) => void, graceMs = FOCUS_GRACE_MS,
  timers: Timers = defaultTimers): FocusWatch {
  const now = timers.now ?? (() => Date.now());
  const memo = reported.get(target) ?? { lost: false };
  reported.set(target, memo);
  let pending: unknown;
  let flushTimer: unknown;
  let blurAt: number | undefined;
  let returnTimer: unknown;
  let returnAt = 0;
  /** Unfocused periods within the budget window. */
  const history: Array<{ from: number; to: number }> = [];
  let brief: Array<{ at: number; ms: number }> = [];
  /** Reported away by other means now (`away`), and whether that covered the current blur. */
  let awayNow = false;
  let covered = false;

  const cancel = () => { if (pending !== undefined) { timers.clear(pending); pending = undefined; } };
  const cancelReturn = () => { if (returnTimer !== undefined) { timers.clear(returnTimer); returnTimer = undefined; } };
  const returned = () => {
    returnTimer = undefined;
    memo.lost = false;
    report("focus_returned", { occurred_at: returnAt });
  };
  const budgetLeft = (at: number) => {
    const from = at - FOCUS_BUDGET_WINDOW_MS;
    while (history.length && history[0].to <= from) history.shift();
    return FOCUS_BUDGET_MS - history.reduce((sum, span) => sum + Math.max(0, span.to - Math.max(span.from, from)), 0);
  };
  const flush = () => {
    if (flushTimer !== undefined) { timers.clear(flushTimer); flushTimer = undefined; }
    if (!brief.length) return;
    const leaves = brief;
    brief = [];
    report("focus_brief", { leaves });
  };
  const lose = (at: number) => {
    if (memo.lost) return;
    memo.lost = true;
    flush(); // earlier brief leaves first, so the server gets them in order
    report("focus_lost", { occurred_at: at });
  };
  const blur = () => {
    cancel();
    // Focus moved into the page's own frame: the document still has it.
    if (target.document.hasFocus()) return;
    // Away again before a return was reported: the same loss goes on.
    cancelReturn();
    if (memo.lost) return;
    const at = now();
    blurAt = at;
    covered = awayNow;
    pending = timers.set(() => {
      pending = undefined;
      if (target.document.hasFocus()) return;
      lose(at);
    }, Math.max(0, Math.min(graceMs, budgetLeft(at))));
  };
  const focus = () => {
    cancel();
    const at = now();
    if (blurAt !== undefined) {
      history.push({ from: blurAt, to: at });
      if (!memo.lost && at > blurAt && !covered) {
        brief.push({ at: blurAt, ms: at - blurAt });
        if (brief.length >= BRIEF_BATCH_MAX) flush();
        else flushTimer ??= timers.set(() => { flushTimer = undefined; flush(); }, BRIEF_FLUSH_MS);
      }
      blurAt = undefined;
    }
    if (!memo.lost) return;
    returnAt = at;
    cancelReturn();
    returnTimer = timers.set(returned, RETURN_MERGE_MS);
  };
  target.addEventListener("blur", blur);
  target.addEventListener("focus", focus);
  if (target.document.hasFocus()) {
    // Back while nobody was watching (a pause): end the loss reported before.
    if (memo.lost) { memo.lost = false; report("focus_returned", { occurred_at: now() }); }
  } else if (!memo.lost) blur(); // Already unfocused when the exam starts (opened behind another window): same rule.
  const stop = () => {
    cancel();
    if (returnTimer !== undefined) { timers.clear(returnTimer); returned(); }
    flush();
    target.removeEventListener("blur", blur);
    target.removeEventListener("focus", focus);
  };
  const away = (isAway: boolean) => {
    awayNow = isAway;
    if (isAway && blurAt !== undefined) covered = true;
  };
  return Object.assign(stop, { flush, away });
}

/**
 * The page's visibility and full-screen reports (Candidate.tsx). Going away sends the brief leaves
 * waiting in the focus watcher first (#137): the server then has them before it learns the page is away.
 */
export function reportPageAway(focus: Pick<FocusWatch, "flush" | "away">, report: (kind: ExamPageSignal, extra?: SignalExtra) => void) {
  const st = { hidden: false, outOfFullscreen: false };
  return {
    visibility(hidden: boolean, at: number) {
      if (hidden) focus.flush();
      st.hidden = hidden;
      focus.away(st.hidden || st.outOfFullscreen);
      report(hidden ? "hidden" : "visible", { occurred_at: at });
    },
    fullscreen(inFullscreen: boolean, at: number) {
      if (!inFullscreen) focus.flush();
      st.outOfFullscreen = !inFullscreen;
      focus.away(st.hidden || st.outOfFullscreen);
      report(inFullscreen ? "fullscreen_entered" : "fullscreen_left", { occurred_at: at });
    },
  };
}
