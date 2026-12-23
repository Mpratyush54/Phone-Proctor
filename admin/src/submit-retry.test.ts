import assert from "node:assert/strict";
import test from "node:test";
import { classifySubmitFailure, submitRetryDelay, submitWithRetry, SUBMIT_RETRY, SUBMITTING_SLOWLY, type SubmitFailure } from "./submit-retry.ts";
import { SAVE_RETRY } from "./autosave.ts";

class Failure extends Error {
  constructor(readonly failure: SubmitFailure) { super(failure.message ?? "failed"); }
}
const failureOf = (err: unknown): SubmitFailure => err instanceof Failure ? err.failure : { status: 0, network: true };

test("#154: a submit refused under load or lost on the network is retried; anything that needs the candidate is not", () => {
  assert.equal(classifySubmitFailure({ status: 503, code: "OVERLOADED", retryAfterS: 2 }), "retry");
  assert.equal(classifySubmitFailure({ status: 503, code: "UNAVAILABLE" }), "retry");
  assert.equal(classifySubmitFailure({ status: 0, network: true }), "retry");
  assert.equal(classifySubmitFailure({ status: 429, code: "QUOTA" }), "retry");
  // A version mismatch, an ended exam or a lost session is shown to the candidate, never retried blindly.
  assert.equal(classifySubmitFailure({ status: 409, code: "CONFLICT", message: "Refresh after the last answer saves before submitting." }), "stop");
  assert.equal(classifySubmitFailure({ status: 403, code: "DESKTOP_REQUIRED" }), "stop");
  assert.equal(classifySubmitFailure({ status: 401, code: "AUTH_DENIED" }), "stop");
});

test("#154: the wait before a retry honours Retry-After and otherwise backs off like autosave", () => {
  assert.equal(submitRetryDelay(0, 2, () => 0.5), 2_000, "Retry-After: 2 waits at least 2 s");
  assert.equal(submitRetryDelay(0, undefined, () => 0.5), SAVE_RETRY.firstMs);
  assert.equal(submitRetryDelay(3, 2, () => 0.5), 8_000, "the backoff wins once it is longer than Retry-After");
  assert.equal(submitRetryDelay(20, undefined, () => 0.5), SAVE_RETRY.maxMs);
  assert.equal(submitRetryDelay(0, 60, () => 0.5), SAVE_RETRY.maxMs, "an absurd Retry-After is capped");
});

test("#154: an end-of-exam burst: 503 OVERLOADED twice, then the receipt; the page waits and calls back calmly", async () => {
  const answers: Array<() => Promise<{ receipt: string }>> = [
    () => Promise.reject(new Failure({ status: 503, code: "OVERLOADED", retryAfterS: 2 })),
    () => Promise.reject(new Failure({ status: 0, network: true })),
    () => Promise.resolve({ receipt: "r1" }),
  ];
  let sends = 0;
  const waits: number[] = [];
  const retries: number[] = [];
  const result = await submitWithRetry({
    send: () => answers[sends++](), failureOf, random: () => 0.5,
    sleep: async (ms) => { waits.push(ms); },
    onRetry: (attempt) => { retries.push(attempt); },
  });
  assert.deepEqual(result, { receipt: "r1" });
  assert.equal(sends, 3);
  assert.deepEqual(waits, [2_000, 2_000]);
  assert.deepEqual(retries, [1, 2]);
});

test("#154: a failure that needs the candidate is thrown at once, with no retry", async () => {
  let sends = 0;
  const conflict = new Failure({ status: 409, code: "CONFLICT", message: "Refresh after the last answer saves before submitting." });
  await assert.rejects(submitWithRetry({ send: () => { sends++; return Promise.reject(conflict); }, failureOf, sleep: async () => undefined }), (err) => err === conflict);
  assert.equal(sends, 1);
});

test("#154: retries stop after SUBMIT_RETRY.maxAttempts sends; the last failure is thrown", async () => {
  let sends = 0;
  const busy = new Failure({ status: 503, code: "OVERLOADED", retryAfterS: 2 });
  await assert.rejects(submitWithRetry({ send: () => { sends++; return Promise.reject(busy); }, failureOf, sleep: async () => undefined }), (err) => err === busy);
  assert.equal(sends, SUBMIT_RETRY.maxAttempts);
});

test("#154: a retry can be abandoned (the page went away) without another send", async () => {
  let sends = 0;
  let stopped = false;
  const busy = new Failure({ status: 503, code: "OVERLOADED", retryAfterS: 2 });
  await assert.rejects(submitWithRetry({ send: () => { sends++; return Promise.reject(busy); }, failureOf,
    sleep: async () => { stopped = true; }, stopped: () => stopped }), (err) => err === busy);
  assert.equal(sends, 1);
});

test("#154: the retrying wording is calm: no error, no failure, says the answers are safe", () => {
  assert.match(SUBMITTING_SLOWLY, /Submitting/);
  assert.doesNotMatch(SUBMITTING_SLOWLY, /error|fail|could not|couldn't|unable/i);
  assert.match(SUBMITTING_SLOWLY, /saved/i);
});
