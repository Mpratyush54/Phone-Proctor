/**
 * Candidate submit (#154 item 3): in an end-of-exam burst the server may refuse a submit with
 * 503 OVERLOADED and Retry-After, or the network may drop it. The page retries it by itself, like
 * autosave (autosave.ts), and shows a calm "Submitting…" meanwhile. Retrying is safe: the server's
 * submit is idempotent (a stored receipt is returned again, also after the session or exam has
 * closed), and a refused submit changed nothing.
 */
import { classifySaveFailure, saveRetryDelay, SAVE_RETRY, type SaveFailure } from "./autosave";

export type SubmitFailure = SaveFailure & { retryAfterS?: number };

/** At most this many sends (about 6 minutes of backoff): by then the deadline has submitted the answers on the server. */
export const SUBMIT_RETRY = { maxAttempts: 30 };

/** Shown while a submit is being retried: nothing went wrong that the candidate must act on. */
export const SUBMITTING_SLOWLY = "Submitting… Many candidates are submitting at once. Your answers are saved — keep this page open and your receipt appears in a moment.";

/**
 * `retry`: refused under load (OVERLOADED, a full queue, rate limit), server unavailable or a network
 * failure. `stop`: the candidate must see it (answers changed in another window, access ended).
 */
export function classifySubmitFailure(failure: SubmitFailure): "retry" | "stop" {
  return classifySaveFailure(failure) === "retry" ? "retry" : "stop";
}

/** Wait before retry number `attempt` (0-based): at least Retry-After, else autosave's backoff; never above its cap. */
export function submitRetryDelay(attempt: number, retryAfterS?: number, random: () => number = Math.random): number {
  const after = retryAfterS !== undefined && Number.isFinite(retryAfterS) && retryAfterS > 0 ? retryAfterS * 1000 : 0;
  return Math.min(SAVE_RETRY.maxMs, Math.max(after, saveRetryDelay(attempt, random)));
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Send the submit until it succeeds, a failure needs the candidate, `stopped()` (the page went away)
 * or SUBMIT_RETRY.maxAttempts sends have failed; the last failure is thrown. `onRetry(n)` before the
 * n-th retry. One submit at a time: the caller holds its busy lock for the whole call.
 */
export async function submitWithRetry<T>(opts: {
  send: () => Promise<T>;
  failureOf: (err: unknown) => SubmitFailure;
  onRetry?: (attempt: number, delayMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
  stopped?: () => boolean;
  random?: () => number;
}): Promise<T> {
  const sleep = opts.sleep ?? pause;
  for (let attempt = 0; ; attempt++) {
    try {
      return await opts.send();
    } catch (err) {
      const failure = opts.failureOf(err);
      if (classifySubmitFailure(failure) === "stop" || attempt + 1 >= SUBMIT_RETRY.maxAttempts || opts.stopped?.()) throw err;
      const delay = submitRetryDelay(attempt, failure.retryAfterS, opts.random);
      opts.onRetry?.(attempt + 1, delay);
      await sleep(delay);
      if (opts.stopped?.()) throw err;
    }
  }
}
