// node --test e2e/leave-recovery.test.mjs
// What the lockdown phase does after the apps forced to the front: a leave the laptop registered
// interrupts the exam (DEGRADED) until an invigilator resumes it, as staff would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { leaveRecovery, sinceSeq } from "./leave-recovery.mjs";

const session = (observed, controlGen = 1, desired = "IN_EXAM") => ({ desired, observed, controlGen });
const event = (seq, payload) => ({ seq_no: seq, payload });
const workspaceLeave = (seq) => event(seq, { event_type: "OBSERVATION_UNAVAILABLE", capability: "workspace" });

test("no leave registered: the exam carries on", () => {
  assert.deepEqual(leaveRecovery(session("IN_EXAM"), []), { action: "done", leave: false });
});

test("a registered workspace leave is resumed by the invigilator with the current control generation", () => {
  const step = leaveRecovery(session("DEGRADED", 3), [workspaceLeave(40)]);
  assert.deepEqual(step, { action: "resume", leave: true, generation: 3 });
});

test("the resume is sent once per control generation", () => {
  assert.equal(leaveRecovery(session("DEGRADED", 3), [workspaceLeave(40)], 3).action, "wait");
  assert.equal(leaveRecovery(session("DEGRADED", 4), [workspaceLeave(40)], 3).action, "resume");
});

test("back in the exam after the resume", () => {
  assert.deepEqual(leaveRecovery(session("IN_EXAM", 2), [workspaceLeave(40)], 1), { action: "done", leave: true });
});

test("DEGRADED without a workspace leave is not ours to resume (a dropped connection resumes by itself)", () => {
  const dropped = event(41, { event_type: "OBSERVATION_UNAVAILABLE", capability: "connection" });
  assert.equal(leaveRecovery(session("DEGRADED"), [dropped]).action, "wait");
  assert.equal(leaveRecovery(session("DEGRADED"), []).action, "wait");
});

test("a paused or ended session is never resumed here", () => {
  assert.equal(leaveRecovery(session("PAUSED", 1, "PAUSED"), [workspaceLeave(40)]).action, "wait");
  assert.equal(leaveRecovery(session("ENDED", 1, "ENDED"), [workspaceLeave(40)]).action, "wait");
  // Mid-transition: staff paused (or ended) a session the laptop still reports as running or DEGRADED.
  assert.equal(leaveRecovery(session("IN_EXAM", 2, "PAUSED"), [workspaceLeave(40)]).action, "wait");
  assert.equal(leaveRecovery(session("DEGRADED", 2, "ENDED"), [workspaceLeave(40)]).action, "wait");
});

test("only events after the attack started count", () => {
  const events = [workspaceLeave(5), workspaceLeave(8), event(9, { event_type: "LOCKDOWN", action: "returned" })];
  assert.deepEqual(sinceSeq(events, 8).map((e) => e.seq_no), [9]);
  assert.equal(leaveRecovery(session("DEGRADED"), sinceSeq(events, 8)).action, "wait");
  // The server's event rows carry the sequence as seq_no (or seq) and the body as payload (or flat).
  assert.deepEqual(sinceSeq([{ seq: 12, event_type: "X" }], 8).map((e) => e.seq), [12]);
});
