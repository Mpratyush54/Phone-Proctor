import assert from "node:assert/strict";
import test from "node:test";
import { actionsFor, ago, canClaim, describeEvidence, flaggedFirst, severityChip } from "./queue";

test("#118 a clock-hold review item lets a lead add the offline time back or keep it, with a reason", () => {
  const lead = (p: string) => ["session.warn", "session.command", "queue.handle"].includes(p);
  const invigilator = (p: string) => ["session.warn", "queue.handle"].includes(p);
  const specs = actionsFor({ types: ["CLOCK_HOLD_REVIEW"], escalated: false }, lead);
  const approve = specs.find((s) => s.clock === "approve_credit")!;
  const deny = specs.find((s) => s.clock === "deny_credit")!;
  assert.ok(approve && deny);
  assert.equal(approve.needsReason, true);
  assert.equal(new Set(specs.map((s) => s.button)).size, specs.length, "buttons are distinct (they key the list)");
  assert.ok(!actionsFor({ types: ["CLOCK_HOLD_REVIEW"], escalated: false }, invigilator).some((s) => s.clock), "deciding time needs session.command");
  assert.ok(!actionsFor({ types: ["FACE_ABSENT"], escalated: false }, lead).some((s) => s.clock));
});

test("escalated items can be claimed only by a lead invigilator (#111)", () => {
  const invigilator = (p: string) => ["session.warn", "queue.handle"].includes(p);
  const lead = (p: string) => ["session.warn", "session.command", "queue.handle"].includes(p);
  assert.equal(canClaim({ escalated: true, claimed_by: null }, invigilator), false);
  assert.equal(canClaim({ escalated: true, claimed_by: null }, lead), true);
  assert.equal(canClaim({ escalated: false, claimed_by: null }, invigilator), true);
  assert.equal(canClaim({ escalated: false, claimed_by: "someone" }, lead), false);
});

test("the live wall puts flagged candidates first and keeps roster order otherwise", () => {
  const rows = [{ id: "a", risk: 0 }, { id: "b", risk: 3.9 }, { id: "c", risk: 5 }, { id: "d" }, { id: "e", risk: 9 }];
  assert.deepEqual(flaggedFirst(rows).map((r) => r.id), ["e", "c", "a", "b", "d"]);
});

test("queue severity chips: escalated first, spot checks are informational", () => {
  assert.deepEqual(severityChip({ severity: "high", kind: "alert", escalated: false }), { label: "High", tone: "bad" });
  assert.deepEqual(severityChip({ severity: "medium", kind: "alert", escalated: false }), { label: "Medium", tone: "warning" });
  assert.deepEqual(severityChip({ severity: "low", kind: "spot_check", escalated: false }), { label: "Spot check", tone: "info" });
  assert.deepEqual(severityChip({ severity: "medium", kind: "alert", escalated: true }), { label: "Escalated", tone: "bad" });
});

test("queue actions follow the finding types and the invigilator's permissions", () => {
  const invigilator = (p: string) => ["session.warn", "queue.handle"].includes(p);
  const lead = (p: string) => ["session.warn", "session.command", "queue.handle"].includes(p);
  const face = actionsFor({ types: ["FACE_ABSENT"], escalated: false }, invigilator).map((a) => a.action);
  assert.deepEqual(face, ["dismiss", "warned", "escalated"]);
  const phone = actionsFor({ types: ["PHONE_VIEW_CHANGED"], escalated: false }, lead).map((a) => a.action);
  assert.deepEqual(phone, ["dismiss", "warned", "redo_placement", "placement_accepted", "paused", "escalated"]);
  assert.equal(actionsFor({ types: [], escalated: true }, lead).some((a) => a.action === "escalated"), false);
  const dismiss = actionsFor({ types: [], escalated: false }, invigilator)[0];
  assert.equal(dismiss.needsReason, true, "a dismissal records what the invigilator saw");
  assert.equal(actionsFor({ types: [], escalated: false }, lead).find((a) => a.action === "paused")?.danger, true);
});

test("queue times and evidence read plainly", () => {
  const now = 10_000_000;
  assert.equal(ago(now - 10_000, now), "just now");
  assert.equal(ago(now - 3 * 60_000, now), "3 min ago");
  assert.equal(ago(now - 65 * 60_000, now), "1 h 5 min ago");
  const lines = describeEvidence([
    { track_sid: "TR_a", stream: "phone:camera", from: 1000, to: 5000 },
    { track_sid: "TR_a", stream: "phone:camera", from: 4000, to: 9000 },
    { track_sid: "TR_b", stream: "laptop:camera", from: 2000, to: 3000 },
  ], (ms) => String(ms / 1000));
  assert.deepEqual(lines, ["Phone camera 1–9", "Webcam 2–3"]);
});
