import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { FINDING_LABELS, findingLabel, actionsFor, ago, aiAlarmText, canClaim, describeEvidence, describeFinding, describeFindingDetails, flaggedFirst, handledLabel, itemSummary, severityChip } from "./queue";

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
  assert.equal(overlay, "Laptop reports a window hidden from screen capture: windows: overlay.exe: Notes; helper.exe · ongoing for 2 min · reported by the candidate's laptop");
  assert.equal(describeFinding({ type: "MULTI_MONITOR", source: "laptop", started_at: now - 30_000, ended_at: now, details: { monitors: 2 } }, now),
    "Laptop reports more than one display: 2 displays connected · for 30 s · reported by the candidate's laptop");
  assert.equal(describeFindingDetails("REMOTE_CONTROL", { tools: ["anydesk.exe"], remote_session: true }), "remote desktop session; running: anydesk.exe");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["hidden", "fullscreen_left"] }), "page hidden or another window in front and left full screen");
  assert.equal(describeFindingDetails("CLIPBOARD_ATTEMPT", { attempts: 3 }), "3 attempts");
  // Windows exam lockdown (server signals.ts noteLockdownEvent).
  assert.equal(describeFindingDetails("LOCKDOWN_ATTEMPT", { attempts: 3, keys: ["alt_tab", "windows_key"], returns: 1, secure_desktop: 1, ctrl_alt_del: 1 }),
    "3 shortcuts blocked (Alt+Tab, Windows key); another app brought forward 1 time, exam window brought back; Ctrl+Alt+Del or lock screen 1 time");
  assert.equal(describeFindingDetails("LOCKDOWN_ATTEMPT", { attempts: 1, keys: [], returns: 0, secure_desktop: 0, ctrl_alt_del: 0 }), "1 shortcut blocked");
  assert.equal(describeFindingDetails("LOCKDOWN_UNAVAILABLE", { reason: "hook_refused" }), "Windows refused the keyboard lock");
  assert.equal(describeFindingDetails("LOCKDOWN_UNAVAILABLE", { reason: "other" }), "");
  assert.equal(describeFindingDetails("LOCKDOWN_ATTEMPT", { attempts: 0, keys: [], returns: 2, secure_desktop: 0, ctrl_alt_del: 0, virtual_desktop: 1 }),
    "another app brought forward 2 times, exam window brought back; switched to another virtual desktop 1 time, exam window moved there");
  assert.equal(describeFindingDetails("APPS_LEFT_OPEN", { apps: ["Teams", "tool"] }), "still open: Teams, tool");
  assert.equal(describeFindingDetails("HINTS_UNAVAILABLE", { reason: "stopped" }), "reports stopped arriving while the laptop was online");
  assert.equal(describeFindingDetails("HINTS_INCONSISTENT", { fields: ["monitor_count", "remote_tools"] }), "about number of displays, remote-access apps");
  assert.equal(describeFindingDetails("STREAM_LOST", { stream: "laptop:screen_share" }), "Screen share");
  // #128: toggling, short losses, consent withdrawn, short page leaves.
  assert.equal(describeFindingDetails("STREAM_LOST", { stream: "laptop:camera", reason: "intermittent", losses: 4 }), "Webcam, lost again and again, each time briefly (4 losses in 5 minutes)");
  assert.equal(describeFindingDetails("STREAM_LOST", { stream: "laptop:microphone", reason: "brief" }), "Microphone, back within 15 s");
  assert.equal(describeFindingDetails("CONSENT_WITHDRAWN", { device: "laptop", capability: "integrity" }), "laptop integrity checks");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { reason: "frequent", leaves: 6, away_s: 29 }), "left 6 times within 5 minutes, 29 s away in total");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["hidden"], reason: "brief" }), "page hidden or another window in front, back within 5 s");
  // #151: the phone's desk view turned away again and again says so, with the share of the last 2 minutes.
  assert.equal(findingLabel("PHONE_VIEW_CHANGED", { reason: "changed_often", changed_share: 0.75 }), "Phone camera turned away from its accepted view again and again");
  assert.equal(findingLabel("PHONE_VIEW_CHANGED"), FINDING_LABELS.PHONE_VIEW_CHANGED);
  assert.equal(describeFindingDetails("PHONE_VIEW_CHANGED", { reason: "changed_often", changed_share: 0.75 }), "away from it 75% of the last 2 minutes");
  assert.equal(describeFindingDetails("PHONE_VIEW_CHANGED", {}), "");
  assert.equal(describeFinding({ type: "PHONE_VIEW_CHANGED", source: "worker", started_at: now, ended_at: null, details: { reason: "changed_often", changed_share: 0.42 } }, now),
    "Phone camera turned away from its accepted view again and again: away from it 42% of the last 2 minutes · ongoing");
  // #134: a stall's whole sentence is its label (findingLabel), so the details add nothing.
  assert.equal(describeFindingDetails("STREAM_STALLED", { reason: "silent" }), "");
  assert.equal(describeFinding({ type: "STREAM_STALLED", source: "worker", started_at: now, ended_at: null, details: { reason: "missing", stream: "laptop:screen_share" } }, now),
    "Screen share not shared: the device isn't sending it · ongoing");
  // #133: whole-exam totals and window focus.
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { reason: "cumulative", leaves: 11, away_s: 54 }), "left 11 times during the exam, 54 s away in total");
  // #136: the headline names a focus loss ("Another window had the focus over the exam page"), so the details add nothing.
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["focus_lost"] }), "");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["fullscreen_left", "focus_lost"], reason: "brief" }), "left full screen and another window had the focus, back within 5 s");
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

test("#125 an open flag is ongoing whether the server sends null or omits the end, with a readable duration", () => {
  const now = 10_000_000;
  const omitted = { type: "FACE_ABSENT", source: "worker", started_at: now - 6_094_000 } as unknown as Parameters<typeof describeFinding>[0];
  assert.equal(describeFinding(omitted, now), "Face not visible · ongoing for 1 h 42 min");
  assert.equal(describeFinding({ type: "FACE_ABSENT", source: "worker", started_at: now - 45_000, ended_at: null }, now), "Face not visible · ongoing for 45 s");
  assert.equal(describeFinding({ type: "FACE_ABSENT", source: "worker", started_at: now - 600_000, ended_at: now - 300_000 }, now), "Face not visible · for 5 min");
  assert.doesNotMatch(describeFinding(omitted, now), /\d{3,} s/, "never raw seconds");
});

test("#125 item summaries are worded from data at view time; flag lists are not repeated in the reason", () => {
  const now = Date.UTC(2026, 10, 28, 10, 0, 0);
  const base = { kind: "alert" as const, types: [] as string[], findings: [], reason: "" };
  // The worker alarm counts from its start, like the banner, instead of freezing at "30 s".
  const alarm = itemSummary({ ...base, kind: "system", reason: "Automatic checks have stopped.", alarm: { kind: "worker_silent", since: now - 101 * 60_000, recovered_at: null } }, now)!;
  assert.match(alarm, /have not run for 1 h 41 min/);
  assert.equal(aiAlarmText(101 * 60), "Automatic checks have not run for 1 h 41 min. Nothing new will be flagged until they are back: watch candidates directly.");
  const back = itemSummary({ ...base, kind: "system", reason: "", alarm: { kind: "worker_silent", since: now - 600_000, recovered_at: now - 300_000 } }, now)!;
  assert.match(back, /running again after 5 min without them/);
  // Flags are listed under the item, so the old "(6094 s, ongoing)" reason line is not shown.
  const flagged = { ...base, reason: "More than one face visible (6094 s, ongoing)", findings: [{ type: "MULTIPLE_FACES", source: "worker" as const, started_at: now - 6_094_000, ended_at: null }] };
  assert.equal(itemSummary(flagged, now), null);
  // Without flags, legacy durations are stripped from older stored text.
  assert.equal(itemSummary({ ...base, reason: "Face not visible (61 s, ongoing) · Speech detected" }, now), "Face not visible · Speech detected");
  assert.equal(itemSummary({ ...base, kind: "spot_check", reason: "Random spot check: watch this candidate for a minute" }, now), "Random spot check: watch this candidate for a minute");
  const offline = itemSummary({ ...base, types: ["CLOCK_HOLD_REVIEW"], reason: "x", review: { offline_ms: 125_000, paused_since: null, cap_ms: null } }, now)!;
  assert.match(offline, /^Laptop offline for at least 2 min with no wider outage/);
  const cap = itemSummary({ ...base, types: ["CLOCK_HOLD_REVIEW"], reason: "x", review: { offline_ms: null, paused_since: now - 20 * 60_000, cap_ms: 10 * 60_000 } }, now)!;
  assert.match(cap, /past the 10 min time-back limit/);
  assert.match(cap, /Resume or end the exam/);
});

test("#125 a pause past the time-back limit offers Resume and End; clock items can't be dismissed or warned", () => {
  const lead = (p: string) => ["session.warn", "session.command", "queue.handle", "exam.end"].includes(p);
  const capItem = { types: ["CLOCK_HOLD_REVIEW"], escalated: false, reason: "", review: { offline_ms: null, paused_since: 1, cap_ms: 600_000 } };
  const cap = actionsFor(capItem, lead);
  assert.deepEqual(cap.map((s) => s.button), ["Resume exam", "End exam", "Escalate"]);
  assert.equal(cap[0].command, "EXAM_RESUME");
  assert.equal(cap[1].command, "EXAM_END");
  assert.equal(cap[1].danger, true);
  assert.ok(cap.filter((s) => s.command).every((s) => s.needsReason));
  const offline = actionsFor({ types: ["CLOCK_HOLD_REVIEW"], escalated: false, reason: "", review: { offline_ms: 90_000, paused_since: null, cap_ms: null } }, lead);
  assert.deepEqual(offline.map((s) => s.button), ["Add the time back", "Don't add time", "Escalate"]);
  for (const specs of [cap, offline]) {
    assert.ok(!specs.some((s) => s.button === "Dismiss" || s.action === "warned"), "every way out is a clock decision");
  }
  // Older items without facts are recognised by their wording.
  assert.equal(actionsFor({ types: ["CLOCK_HOLD_REVIEW"], escalated: false, reason: "Paused past the 10-minute time-back limit: ..." }, lead)[0].command, "EXAM_RESUME");
  // Without the end permission, End is not offered.
  const noEnd = (p: string) => ["session.command", "queue.handle"].includes(p);
  assert.deepEqual(actionsFor(capItem, noEnd).map((s) => s.button), ["Resume exam", "Escalate"]);
  assert.equal(handledLabel({ types: ["CLOCK_HOLD_REVIEW"], action: "dismiss", kind: "alert" }), "Clock decision recorded");
});

test("#121 with #125: lost supervision past the cap and interrupted laptops render from facts with fitting actions", () => {
  const lead = (p: string) => ["session.warn", "session.command", "queue.handle", "exam.end"].includes(p);
  const now = Date.now();
  const base = { kind: "alert" as const, findings: [], types: ["CLOCK_HOLD_REVIEW"], reason: "x" };
  const supervision = { offline_ms: null, interrupted_ms: null, paused_since: now - 20 * 60_000, cap_ms: 10 * 60_000, hold_reason: "supervision_lost" };
  const text = itemSummary({ ...base, review: supervision }, now)!;
  assert.match(text, /^Live supervision lost since .*past the 10 min time-back limit/);
  assert.match(text, /not submitted automatically/);
  assert.deepEqual(actionsFor({ ...base, escalated: false, review: supervision }, lead).map((s) => s.button), ["Resume exam", "End exam", "Escalate"]);
  const interrupted = { offline_ms: null, interrupted_ms: 125_000, paused_since: null, cap_ms: null };
  assert.match(itemSummary({ ...base, review: interrupted }, now)!, /^Laptop reported itself interrupted for at least 2 min with no wider outage/);
  const specs = actionsFor({ ...base, escalated: false, review: interrupted }, lead);
  assert.deepEqual(specs.map((s) => s.button), ["Add the time back", "Don't add time", "Escalate"]);
  assert.equal(specs[0].title, "Add the interrupted time back?");
  const both = { offline_ms: 60_000, interrupted_ms: 60_000, paused_since: null, cap_ms: null };
  assert.match(itemSummary({ ...base, review: both }, now)!, /^Laptop offline for at least 1 min and reported itself interrupted for at least 1 min/);
  // Older items without facts are recognised by their wording.
  assert.equal(actionsFor({ ...base, escalated: false, reason: "Laptop reported itself interrupted for about 2 min with no wider outage" }, lead)[0].clock, "approve_credit");
  assert.equal(findingLabel("STREAM_STALLED", { reason: "frozen" }, "laptop:camera"), "Webcam picture frozen: nothing in it changes");
  assert.equal(findingLabel("STREAM_STALLED", { reason: "dark" }), "Camera picture dark");
  assert.ok(FINDING_LABELS.LAPTOP_DEGRADED && FINDING_LABELS.STREAM_STALLED);
  assert.equal(handledLabel({ types: [], action: "dismiss", kind: "system" }), "Acknowledged");
});
