/** Orders status reads and invalidates them across an answer action or page cleanup. */
export class CandidateStatusReads {
  private epoch = 0;

  begin(): number {
    return ++this.epoch;
  }

  invalidate(): void {
    this.epoch += 1;
  }

  isCurrent(ticket: number): boolean {
    return ticket === this.epoch;
  }
}

/**
 * Released-result checks after submission (#113): first after 15 s, then twice as long each time, up to every 5 minutes.
 * While a released result is shown, every `releasedMs` (#121), so a result staff reopen is withdrawn from the page.
 */
export const RESULT_POLL = { firstMs: 15_000, maxMs: 300_000, releasedMs: 300_000 };

/** Delay before check number `attempt` (0-based), with ±10% jitter so a room of candidates doesn't check in step. */
export function resultPollDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(RESULT_POLL.maxMs, RESULT_POLL.firstMs * 2 ** Math.max(0, Math.min(attempt, 10)));
  return Math.round(base * (0.9 + 0.2 * random()));
}

export type ResultPollFailure = { status: number; network?: boolean };

/**
 * What to do after one check: keep checking while submitted with no result; `released` once a result is
 * shown (check slowly, since staff may reopen it: #121); stop when there is no receipt; `closed` when the
 * candidate's access has ended (exam closed or session credentials revoked: 401/403).
 * Network and server errors keep checking with the same backoff.
 */
export function resultPollStep(input: { receipt: boolean; result: boolean; failure?: ResultPollFailure }): "continue" | "released" | "stop" | "closed" {
  if (input.failure && !input.failure.network && (input.failure.status === 401 || input.failure.status === 403)) return "closed";
  if (input.failure) return "continue";
  if (!input.receipt) return "stop";
  return input.result ? "released" : "continue";
}

/**
 * Check for a released result until access ends. `onView` receives each submitted view (with or
 * without a result). While a result is shown it is checked every `RESULT_POLL.releasedMs`; once it is
 * withdrawn (staff reopened it, #121) checks start again from the short backoff. A failed check keeps
 * the pace it had. Returns a function that stops checking.
 */
export function watchReleasedResult<V extends { receipt?: unknown; result?: unknown }>(opts: {
  read: () => Promise<V>;
  failureOf: (error: unknown) => ResultPollFailure;
  onView: (view: V) => void;
  onClosed: () => void;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  random?: () => number;
}): () => void {
  const schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = opts.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let attempt = 0;
  let stopped = false;
  let shown = false;
  let handle: unknown;
  const slow = () => Math.round(RESULT_POLL.releasedMs * (0.9 + 0.2 * (opts.random ?? Math.random)()));
  const check = async () => {
    let view: V | undefined;
    let failure: ResultPollFailure | undefined;
    try { view = await opts.read(); } catch (error) { failure = opts.failureOf(error); }
    if (stopped) return;
    if (view?.receipt) opts.onView(view);
    const step = resultPollStep({ receipt: !!view?.receipt, result: !!view?.result, failure });
    if (step === "closed") return opts.onClosed();
    if (step === "stop") return;
    if (step === "released") {
      shown = true;
      handle = schedule(() => void check(), slow());
    } else if (shown && !failure) {
      // Withdrawn: watch for the next release from the short backoff again.
      shown = false;
      attempt = 0;
      handle = schedule(() => void check(), resultPollDelay(0, opts.random));
    } else {
      handle = schedule(() => void check(), shown ? slow() : resultPollDelay(++attempt, opts.random));
    }
  };
  handle = schedule(() => void check(), resultPollDelay(0, opts.random));
  return () => { stopped = true; cancel(handle); };
}

/** The question and server version a pending draft belongs to, kept apart from whichever view is current. */
export type DraftTarget = { number: number; version?: number };

/**
 * Whether a pending draft must be sent now because time is up. A `closing` response omits the
 * question, so this deliberately does not depend on one: the server accepts the draft in its grace window.
 */
export function shouldFlushDraft(input: { hasDraft: boolean; busy: boolean; connectionLost: boolean; error: boolean; receipt: boolean; state?: string; remaining?: number }): boolean {
  if (!input.hasDraft || input.busy || input.connectionLost || input.error || input.receipt) return false;
  return input.state === "closing" || input.remaining === 0;
}
