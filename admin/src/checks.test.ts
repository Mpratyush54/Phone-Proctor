import assert from "node:assert/strict";
import test from "node:test";
import { canApprove, canRedo, checkState, counts, describeReasons, reviewFirst, stepName, tileChecks, windowText, type SessionChecks } from "./checks";
import { describeOutcome } from "./bulk";
import { ApiError, errorMessage } from "./api/client";
import { startUnavailableReason } from "./desk-status";

test("a start refused for a missing phone reads plainly: bulk outcome, single error and the start hint", () => {
  const text = describeOutcome("Start", { accepted: 0, total: 1, rejected: [{ session_id: "b", ok: false, error: "PHONE_NOT_PAIRED" }] }, new Map([["b", "Ben"]]));
  assert.match(text.failures, /Ben: phone not paired/);
  assert.match(errorMessage(new ApiError(409, "PHONE_NOT_PAIRED", "Phone not paired.")), /^Phone not paired\. Ask the candidate to scan the code shown in the desktop app/);
  const facts = { connected: true, examStatus: "OPEN", joined: 3, ready: 0, startable: 0, liveRequired: false };
  assert.match(startUnavailableReason({ ...facts, phoneMissing: 2 })!, /^Phone not paired for 2 candidates\./);
  assert.match(startUnavailableReason({ ...facts, phoneMissing: 1 })!, /^Phone not paired for 1 candidate\./);
  assert.match(startUnavailableReason(facts)!, /No candidate is ready yet/);
});

const session = (id: string, candidate: string, states: string[], ready = false): SessionChecks =>
  ({ session_id: id, candidate, ready, steps: states.map((state, i) => ({ step: `s${i}`, state: state as never, attempt: 1, required: true })) });

test("live desk tile: x/y passed, attention only when a person must look", () => {
  assert.equal(tileChecks(undefined), undefined);
  assert.equal(tileChecks({ required: 0, passed: 0, review: 0, ready: true }), undefined, "exams without checks show nothing");
  assert.deepEqual(tileChecks({ required: 8, passed: 3, review: 0, ready: false }),
    { text: "3/8", label: "Checks before the exam: 3 of 8 passed", attention: false });
  assert.equal(tileChecks({ required: 8, passed: 3, review: 2, ready: false })!.attention, true);
  assert.equal(tileChecks({ required: 2, passed: 2, review: 0, ready: true })!.label, "Checks before the exam passed");
});

test("checks page: sessions needing review come first", () => {
  const rows = [session("a", "Ada", ["passed"], true), session("b", "Ben", ["pending"]), session("c", "Cy", ["needs_review"]),
    session("d", "Di", ["failed"]), session("e", "Ed", ["submitted"])];
  assert.deepEqual(reviewFirst(rows).map((r) => r.session_id), ["c", "d", "e", "b", "a"]);
  assert.deepEqual(counts(session("x", "X", ["passed", "needs_review", "failed", "pending"])), { passed: 1, total: 4, review: 2 });
});

test("wording is plain and server reasons are translated", () => {
  assert.equal(stepName("id_face"), "ID card and face");
  assert.equal(checkState("passed", "staff").label, "Approved");
  assert.equal(checkState("passed", "worker").label, "Passed");
  assert.equal(checkState("needs_review").tone, "warning");
  assert.deepEqual(describeReasons(["coverage_deg:212", "coverage_low", "screen_code_and_face", "weird_new"]),
    ["About 212° of the room covered", "The room scan did not cover the whole room", "Screen code and face seen together", "weird new"]);
  // #151: a scan the flow counted as a full turn that never came back to its first view.
  assert.deepEqual(describeReasons(["coverage_deg:334", "no_loop_closure"]),
    ["About 334° of the room covered", "The scan did not come back to where it started (the phone may have been moved, not turned) — watch the recording"]);
  assert.equal(describeReasons(["sparse_frames"])[0], "Too few frames to measure the turn — watch the recording");
  assert.deepEqual(describeReasons(["id_match_low","id_match:0.214", "selfie_frames:6"]),
    ["ID photo may not match the face — compare them", "ID photo similarity 0.21 (match from 0.36)", "6 face frames compared"]);
  assert.match(windowText({ started_at: Date.UTC(2026, 0, 1, 10, 2, 5), ended_at: Date.UTC(2026, 0, 1, 10, 2, 41) }, "en-GB"), /\(36 s\)$/);
  assert.equal(windowText({ started_at: null, ended_at: null }), "");
});

test("approve any step not yet passed; ask to redo only below three attempts", () => {
  const step = { step: "room_scan", state: "failed" as const, attempt: 2 };
  assert.equal(canApprove(step), true);
  assert.equal(canRedo(step), true);
  assert.equal(canRedo({ ...step, attempt: 3 }), false);
  assert.equal(canRedo({ ...step, state: "pending" }), false);
  assert.equal(canApprove({ ...step, state: "passed" }), false);
});

test("a bulk start refused for unfinished checks reads plainly", () => {
  const text = describeOutcome("Start", { accepted: 1, total: 2, rejected: [{ session_id: "b", ok: false, error: "PRECHECK_INCOMPLETE" }] }, new Map([["b", "Ben"]]));
  assert.match(text.failures, /Ben: checks before the exam not finished/);
});
