import assert from "node:assert/strict";
import test from "node:test";
import { CandidateStatusReads, shouldFlushDraft } from "./candidate-status.ts";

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
