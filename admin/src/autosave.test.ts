import assert from "node:assert/strict";
import test from "node:test";
import { classifySaveFailure, clearDraft, draftKey, loadDraft, saveLabel, saveRetryDelay, savedNote, storeDraft, SAVE_RETRY } from "./autosave.ts";

test("failed saves: transient errors retry, a version conflict asks the candidate, a pause waits, access problems stop", () => {
  assert.equal(classifySaveFailure({ status: 0, network: true }), "retry");
  assert.equal(classifySaveFailure({ status: 500 }), "retry");
  assert.equal(classifySaveFailure({ status: 503, code: "UNAVAILABLE" }), "retry");
  assert.equal(classifySaveFailure({ status: 503, code: "OVERLOADED" }), "retry", "a full or overloaded queue is retried");
  assert.equal(classifySaveFailure({ status: 429, code: "QUOTA" }), "retry");
  assert.equal(classifySaveFailure({ status: 409, code: "CONFLICT", message: "Answers changed in another view. Refresh before editing." }), "conflict");
  assert.equal(classifySaveFailure({ status: 409, code: "CONFLICT", message: "Answer editing is paused. Check your session status." }), "paused");
  assert.equal(classifySaveFailure({ status: 401, code: "AUTH_DENIED" }), "stop");
  assert.equal(classifySaveFailure({ status: 403, code: "CSRF_DENIED" }), "stop");
  assert.equal(classifySaveFailure({ status: 400, code: "VALIDATION" }), "stop");
});

test("retries back off from 1 s to at most 15 s, with jitter", () => {
  assert.equal(saveRetryDelay(0, () => 0.5), SAVE_RETRY.firstMs);
  assert.equal(saveRetryDelay(1, () => 0.5), 2_000);
  assert.equal(saveRetryDelay(3, () => 0.5), 8_000);
  assert.equal(saveRetryDelay(20, () => 0.5), SAVE_RETRY.maxMs);
  assert.equal(saveRetryDelay(0, () => 0), 800);
  assert.equal(saveRetryDelay(0, () => 1), 1_200);
});

test("the unsaved draft is kept per attempt in local storage and restored after a reload", () => {
  const items = new Map<string, string>();
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); }, removeItem: (k: string) => { items.delete(k); } };
  storeDraft(storage, "session-a", { number: 3, version: 7, value: "half an answer" }, 1000);
  assert.ok(items.has(draftKey("session-a")));
  assert.deepEqual(loadDraft(storage, "session-a"), { number: 3, version: 7, value: "half an answer", savedAt: 1000 });
  assert.equal(loadDraft(storage, "session-b"), undefined, "another attempt never sees it");
  items.set(draftKey("session-c"), "{not json");
  assert.equal(loadDraft(storage, "session-c"), undefined);
  items.set(draftKey("session-d"), JSON.stringify({ number: -1, value: "x" }));
  assert.equal(loadDraft(storage, "session-d"), undefined);
  clearDraft(storage, "session-a");
  assert.equal(loadDraft(storage, "session-a"), undefined);
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("blocked"); } };
  storeDraft(broken, "s", { number: 0, value: "v" });
  assert.equal(loadDraft(broken, "s"), undefined);
  clearDraft(broken, "s");
  storeDraft(undefined, "s", { number: 0, value: "v" });
});

test("save wording never claims a pending change is saved", () => {
  assert.equal(saveLabel({ saving: true, hasDraft: true, retrying: false, conflict: false, answered: true }), "Saving…");
  assert.equal(saveLabel({ saving: false, hasDraft: true, retrying: true, conflict: false, answered: true }), "Not saved yet — retrying");
  assert.equal(saveLabel({ saving: false, hasDraft: true, retrying: false, conflict: true, answered: true }), "Not saved — choose which answer to keep");
  assert.equal(saveLabel({ saving: false, hasDraft: true, retrying: false, conflict: false, answered: true }), "Not saved yet");
  assert.equal(saveLabel({ saving: false, hasDraft: false, retrying: false, conflict: false, answered: true }), "Saved");
  assert.equal(saveLabel({ saving: false, hasDraft: false, retrying: false, conflict: false, answered: false }), "Not answered");
  assert.match(savedNote(false), /answers are saved/);
  assert.doesNotMatch(savedNote(true), /answers are saved/);
  // #125: nothing saved yet is never "your answers are saved".
  assert.equal(savedNote(false, 0), "You haven't saved any answers yet.");
  assert.match(savedNote(false, 2), /answers are saved/);
});
