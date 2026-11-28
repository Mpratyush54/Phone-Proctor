import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CandidateStatusReads, RESULT_POLL, resultPollDelay, resultPollStep, shouldFlushDraft, watchReleasedResult } from "./candidate-status.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("a slow active response cannot restore questions after a newer supervision or pause state", async () => {
  for (const failSafeState of ["paused", "awaiting_supervision", "reconnecting", "blocked", "submitted"]) {
    const reads = new CandidateStatusReads();
    let displayed = "active";
    const read = async (response: Promise<string>) => {
      const ticket = reads.begin();
      const next = await response;
      if (reads.isCurrent(ticket)) displayed = next;
    };
    const old = deferred<string>();
    const fresh = deferred<string>();
    const oldRead = read(old.promise);
    const freshRead = read(fresh.promise);
    fresh.resolve(failSafeState);
    await freshRead;
    old.resolve("active");
    await oldRead;
    assert.equal(displayed, failSafeState);
  }
});

test("a late failed status read cannot replace a newer successful connection state", async () => {
  const reads = new CandidateStatusReads();
  let disconnected = false;
  const read = async (response: Promise<void>) => {
    const ticket = reads.begin();
    try { await response; if (reads.isCurrent(ticket)) disconnected = false; }
    catch { if (reads.isCurrent(ticket)) disconnected = true; }
  };
  const old = deferred<void>();
  const fresh = deferred<void>();
  const oldRead = read(old.promise);
  const freshRead = read(fresh.promise);
  fresh.resolve();
  await freshRead;
  old.reject(new Error("old request timed out"));
  await oldRead;
  assert.equal(disconnected, false);
});

test("an answer or submit action invalidates reads begun before that action", () => {
  const reads = new CandidateStatusReads();
  const beforeSubmit = reads.begin();
  reads.invalidate();
  assert.equal(reads.isCurrent(beforeSubmit), false);
  const authoritativeReceipt = reads.begin();
  assert.equal(reads.isCurrent(authoritativeReceipt), true);
});

test("effect cleanup invalidates old reads and allows a fresh setup or native reload", () => {
  const reads = new CandidateStatusReads();
  const firstSetup = reads.begin();
  reads.invalidate();
  const strictModeSetup = reads.begin();
  assert.equal(reads.isCurrent(firstSetup), false);
  assert.equal(reads.isCurrent(strictModeSetup), true);
  reads.invalidate();
  const newPage = new CandidateStatusReads();
  const nativeReload = newPage.begin();
  assert.equal(reads.isCurrent(strictModeSetup), false);
  assert.equal(newPage.isCurrent(nativeReload), true);
});

test("a draft is flushed when a closing response arrives without a question", () => {
  const base = { hasDraft: true, busy: false, connectionLost: false, error: false, receipt: false };
  assert.equal(shouldFlushDraft({ ...base, state: "closing", remaining: 3 }), true);
  assert.equal(shouldFlushDraft({ ...base, state: "active", remaining: 0 }), true);
  assert.equal(shouldFlushDraft({ ...base, state: "active", remaining: 40 }), false);
  assert.equal(shouldFlushDraft({ ...base, hasDraft: false, state: "closing" }), false);
  assert.equal(shouldFlushDraft({ ...base, receipt: true, state: "closing" }), false);
  assert.equal(shouldFlushDraft({ ...base, busy: true, state: "closing" }), false);
});

test("released-result checks back off from 15 seconds to every 5 minutes", () => {
  const mid = () => 0.5;
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map((n) => resultPollDelay(n, mid)), [15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
  assert.equal(resultPollDelay(0, () => 0), 13_500);
  assert.equal(resultPollDelay(0, () => 1), 16_500);
  assert.equal(resultPollDelay(-3, mid), RESULT_POLL.firstMs);
});

test("result checks slow down on a result, stop on ended access, and ride out network errors", () => {
  assert.equal(resultPollStep({ receipt: true, result: false }), "continue");
  assert.equal(resultPollStep({ receipt: true, result: true }), "released", "#121: a shown result is still checked, slowly, so a reopen is noticed");
  assert.equal(resultPollStep({ receipt: false, result: false }), "stop");
  assert.equal(resultPollStep({ receipt: true, result: false, failure: { status: 401 } }), "closed");
  assert.equal(resultPollStep({ receipt: true, result: false, failure: { status: 403 } }), "closed");
  assert.equal(resultPollStep({ receipt: true, result: false, failure: { status: 0, network: true } }), "continue");
  assert.equal(resultPollStep({ receipt: true, result: false, failure: { status: 503 } }), "continue");
});

/** A fake clock for watchReleasedResult: run the next scheduled check and wait for it. */
function fakeTimers() {
  const queue: { fn: () => void; ms: number; id: number }[] = [];
  let next = 0;
  return {
    delays: [] as number[],
    schedule(fn: () => void, ms: number) { this.delays.push(ms); const id = ++next; queue.push({ fn, ms, id }); return id; },
    cancel(id: unknown) { const at = queue.findIndex((t) => t.id === id); if (at >= 0) queue.splice(at, 1); },
    pending: () => queue.length,
    async tick() { const timer = queue.shift(); assert.ok(timer, "a check is scheduled"); timer.fn(); for (let i = 0; i < 5; i++) await Promise.resolve(); },
  };
}

test("watching for a result: keeps checking with backoff, shows the result without a reload, then checks every 5 minutes", async () => {
  const timers = fakeTimers();
  const replies: Array<{ receipt?: string; result?: { points: number } } | Error> = [{ receipt: "r" }, new Error("offline"), { receipt: "r" }, { receipt: "r", result: { points: 7 } }];
  const seen: unknown[] = [];
  let closed = false;
  watchReleasedResult({
    read: async () => { const reply = replies.shift()!; if (reply instanceof Error) throw reply; return reply; },
    failureOf: () => ({ status: 0, network: true }), onView: (view) => seen.push(view), onClosed: () => { closed = true; },
    schedule: (fn, ms) => timers.schedule(fn, ms), cancel: (id) => timers.cancel(id), random: () => 0.5,
  });
  for (let i = 0; i < 4; i++) await timers.tick();
  assert.deepEqual(timers.delays, [15_000, 30_000, 60_000, 120_000, RESULT_POLL.releasedMs]);
  assert.deepEqual(seen.at(-1), { receipt: "r", result: { points: 7 } });
  assert.equal(timers.pending(), 1, "#121: one slow check stays scheduled while the result is shown");
  assert.equal(RESULT_POLL.releasedMs, 300_000);
  assert.equal(closed, false);
});

test("#121 a released result that staff reopen is withdrawn from the page, then watched for again", async () => {
  const timers = fakeTimers();
  const shown = { receipt: "r", result: { points: 7 } };
  const replies: Array<{ receipt?: string; result?: { points: number } }> = [{ receipt: "r" }, { receipt: "r" }, shown, shown, { receipt: "r" }, { receipt: "r" }, { receipt: "r", result: { points: 8 } }];
  const seen: Array<{ result?: unknown }> = [];
  watchReleasedResult({
    read: async () => replies.shift()!, failureOf: () => ({ status: 0, network: true }), onView: (view) => seen.push(view),
    onClosed: () => undefined, schedule: (fn, ms) => timers.schedule(fn, ms), cancel: (id) => timers.cancel(id), random: () => 0.5,
  });
  for (let i = 0; i < 7; i++) await timers.tick();
  assert.deepEqual(seen.map((view) => !!view.result), [false, false, true, true, false, false, true], "the withdrawn result reaches the page");
  // Slow while shown, back to the short backoff from the start once withdrawn, slow again on the new release.
  assert.deepEqual(timers.delays, [15_000, 30_000, 60_000, RESULT_POLL.releasedMs, RESULT_POLL.releasedMs, 15_000, 30_000, RESULT_POLL.releasedMs]);
});

test("#121 the candidate page keeps watching while a result is shown and says when it was withdrawn", () => {
  const page = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  const effect = /return watchReleasedResult<View>\([\s\S]*?\}, \[([^\]]*)\]\);/.exec(page);
  assert.ok(effect, "the watcher effect is found");
  assert.doesNotMatch(effect[1], /hasResult/, "showing a result does not stop the watcher");
  assert.doesNotMatch(page, /if \(!receiptId \|\| hasResult/);
  assert.match(page, /Your result has been withdrawn for review/);
});

test("watching for a result: stops when the exam closes access, and when the page stops it", async () => {
  const timers = fakeTimers();
  let closed = false;
  watchReleasedResult({
    read: async () => { throw Object.assign(new Error("closed"), { status: 403 }); },
    failureOf: (error) => ({ status: (error as { status: number }).status }), onView: () => undefined, onClosed: () => { closed = true; },
    schedule: (fn, ms) => timers.schedule(fn, ms), cancel: (id) => timers.cancel(id),
  });
  await timers.tick();
  assert.equal(closed, true);
  assert.equal(timers.pending(), 0);

  const other = fakeTimers();
  let reads = 0;
  const stop = watchReleasedResult({ read: async () => { reads++; return { receipt: "r" }; }, failureOf: () => ({ status: 0 }), onView: () => undefined,
    onClosed: () => undefined, schedule: (fn, ms) => other.schedule(fn, ms), cancel: (id) => other.cancel(id) });
  stop();
  assert.equal(other.pending(), 0);
  assert.equal(reads, 0);
});
