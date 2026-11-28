import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { FINDING_LABELS, actionsFor, ago, canClaim, describeEvidence, describeFinding, describeFindingDetails, flaggedFirst, severityChip } from "./queue";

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
  assert.deepEqual(lines, ["Phone – desk view 1–9", "Webcam 2–3"]);
  // #115: the phone's room view is its own stream.
  assert.deepEqual(describeEvidence([{ track_sid: "TR_f", stream: "phone:front", from: 1000, to: 2000 }], (ms) => String(ms / 1000)), ["Phone – room view 1–2"]);
});

test("every server finding type has a plain console label (#115)", () => {
  const source = readFileSync(new URL("../../server/src/triage.ts", import.meta.url), "utf8");
  const types = [...source.matchAll(/(?:WORKER|SIGNAL)_FINDING_TYPES = \[([^\]]+)\]/g)].flatMap((m) => [...m[1].matchAll(/"([A-Z_]+)"/g)].map((t) => t[1]));
  assert.ok(types.length >= 24, "found the server's finding types");
  for (const type of types) assert.ok(FINDING_LABELS[type], `${type} has a label`);
});

test("findings read as plain sentences with their details, never raw JSON", () => {
  const now = 1_000_000;
  const overlay = describeFinding({ type: "HIDDEN_OVERLAY", source: "laptop", started_at: now - 90_000, ended_at: null,
    details: { windows: ["overlay.exe: Notes", "helper.exe"] } }, now);
  assert.equal(overlay, "Laptop reports a window hidden from screen capture: windows: overlay.exe: Notes; helper.exe · ongoing · reported by the candidate's laptop");
  assert.equal(describeFinding({ type: "MULTI_MONITOR", source: "laptop", started_at: now - 30_000, ended_at: now, details: { monitors: 2 } }, now),
    "Laptop reports more than one display: 2 displays connected · for 30 seconds · reported by the candidate's laptop");
  assert.equal(describeFindingDetails("REMOTE_CONTROL", { tools: ["anydesk.exe"], remote_session: true }), "remote desktop session; running: anydesk.exe");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["hidden", "fullscreen_left"] }), "page hidden or another window in front and left full screen");
  assert.equal(describeFindingDetails("CLIPBOARD_ATTEMPT", { attempts: 3 }), "3 attempts");
  assert.equal(describeFindingDetails("HINTS_UNAVAILABLE", { reason: "stopped" }), "reports stopped arriving while the laptop was online");
  assert.equal(describeFindingDetails("HINTS_INCONSISTENT", { fields: ["monitor_count", "remote_tools"] }), "about number of displays, remote-access apps");
  assert.equal(describeFindingDetails("STREAM_LOST", { stream: "laptop:screen_share" }), "Screen share");
  assert.equal(describeFinding({ type: "PHONE_UNPAIRED", source: "server", started_at: now, ended_at: null }, now), "Phone unpaired during the exam · ongoing");
  for (const type of Object.keys(FINDING_LABELS)) {
    const line = describeFinding({ type, source: "laptop", started_at: now, ended_at: now, details: { monitors: 2, tools: ["x"], how: ["hidden"], reason: "stopped", fields: ["hints"] } }, now);
    assert.doesNotMatch(line, /[{}[\]"]/, `${type} has no raw JSON`);
    assert.doesNotMatch(line, /cheat|suspicious|violation/i, "neutral wording");
  }
});

test("an exam-wide item can only be acknowledged or escalated, and says it is about the whole exam", () => {
  const lead = (p: string) => ["session.warn", "session.command", "queue.handle"].includes(p);
  assert.deepEqual(actionsFor({ kind: "system", types: [], escalated: false }, lead).map((a) => [a.action, a.button, !!a.needsReason]),
    [["dismiss", "Acknowledge", false], ["escalated", "Escalate", false]]);
  assert.deepEqual(severityChip({ severity: "high", kind: "system", escalated: false }), { label: "Whole exam", tone: "bad" });
});
