/** #134: the round-4 UI judge's items, as logic tests. */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { attentionCount, badgesBySession, examAttention, queueOrder, RECOVERY_SIGNALS, tileProblems } from "./attention.ts";
import { FINDING_LABELS, collapseFindings, describeFinding, findingLabel, itemHeadline, problemCount, type QueueFinding, type QueueItem } from "./queue.ts";
import { controlUnavailableReason, sessionNotice } from "./desk-status.ts";
import { buildTimeline, linkTimeline } from "./timeline.ts";
import { stillsConsentNote } from "./evidence.ts";

const now = 10_000_000;
const item = (over: Partial<QueueItem>): QueueItem => ({
  id: Math.random().toString(36).slice(2), session_id: "s1", display_name: "Ana", kind: "alert", severity: "medium", reason: "", types: [], evidence: [],
  risk: 0, status: "open", escalated: false, created_at: 0, updated_at: 0, claimed_by: null, claimed_by_me: false, claim_until: null, ...over,
});
const flag = (over: Partial<QueueFinding>): QueueFinding => ({ type: "FACE_ABSENT", source: "worker", started_at: now - 60_000, ended_at: null, ...over });
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("#134 a laptop reporting DEGRADED reads as a problem on the laptop, not a request waiting to be confirmed", () => {
  const degraded = sessionNotice({ desired: "IN_EXAM", observed: "DEGRADED", connectivity: "online", pendingRequest: false })!;
  assert.match(degraded.text, /laptop reported a problem/i);
  assert.doesNotMatch(degraded.text, /hasn't confirmed|See Requests/, "no dead end: there is no request to look at");
  assert.equal(degraded.tone, "warning");
  // A request actually in flight still points at Requests.
  assert.match(sessionNotice({ desired: "PAUSED", observed: "IN_EXAM", connectivity: "online", pendingRequest: true })!.text, /See Requests/);
  assert.doesNotMatch(sessionNotice({ desired: "PAUSED", observed: "IN_EXAM", connectivity: "online", pendingRequest: false })!.text, /See Requests/);
  assert.match(sessionNotice({ desired: "IN_EXAM", observed: "DEGRADED", connectivity: "offline", pendingRequest: false })!.text, /offline/);
  assert.equal(sessionNotice({ desired: "IN_EXAM", observed: "IN_EXAM", connectivity: "online", pendingRequest: false }), null);
  for (const facts of [{ desired: "IN_EXAM", observed: "DEGRADED" }, { desired: "PAUSED", observed: "DEGRADED" }, { desired: "READY", observed: "BLOCKED" }]) {
    assert.doesNotMatch(sessionNotice({ ...facts, connectivity: "online", pendingRequest: false })!.text, /[A-Z]{4,}|_/, "never a raw status");
  }
});

test("#134 the caption under a disabled Let candidate continue matches the status, not 'waiting to join'", () => {
  const recover = controlUnavailableReason("RECOVER", { connectivity: "online" });
  assert.doesNotMatch(recover, /join/i);
  assert.match(recover, /reported a problem/);
  assert.doesNotMatch(controlUnavailableReason("EXAM_RESUME", { connectivity: "online" }), /join/i);
  assert.match(controlUnavailableReason("RECOVER", { connectivity: "offline" }), /offline/);
  assert.match(controlUnavailableReason("EXAM_START", { connectivity: "online" }), /join/);
  assert.match(read("./components/StudentDrawer.tsx"), /controlUnavailableReason\(action, session\)/);
  assert.doesNotMatch(read("./components/StudentDrawer.tsx"), /The laptop hasn't confirmed the latest request yet/);
});

test("#134 each stall reason reads in its own plain words, naming the stream", () => {
  const label = (reason: string, stream?: string) => findingLabel("STREAM_STALLED", { reason }, stream);
  const lines = {
    no_frames: label("no_frames", "laptop:camera"), muted: label("muted", "laptop:camera"), silent: label("silent", "laptop:microphone"),
    frozen: label("frozen", "laptop:camera"), looped: label("looped", "laptop:camera"), low_rate: label("low_rate", "laptop:camera"),
    missing: label("missing", "laptop:screen_share"),
  };
  assert.equal(lines.no_frames, "Webcam stopped sending video");
  assert.equal(label("no_frames", "laptop:microphone"), "Microphone stopped sending sound");
  assert.equal(lines.muted, "Webcam turned off or muted");
  assert.match(lines.silent, /^Microphone sends only silence/);
  assert.match(lines.frozen, /^Webcam picture frozen/);
  assert.match(lines.looped, /^Webcam picture repeats in a loop/);
  assert.match(lines.low_rate, /^Webcam sends very few frames/);
  assert.match(lines.missing, /^Screen share not shared/);
  assert.equal(new Set(Object.values(lines)).size, Object.keys(lines).length, "every reason has its own sentence");
  for (const [reason, line] of Object.entries(lines)) {
    if (reason !== "no_frames") assert.doesNotMatch(line, /stopped sending video/, `${reason} is not "stopped sending video"`);
    assert.doesNotMatch(line, /_|[{}]/);
  }
  // The stream comes from the details, the flag's evidence (queue `stream`), or the desk view.
  assert.equal(findingLabel("STREAM_STALLED", { reason: "missing", view: "desk" }), "Phone desk view not shared: the device isn't sending it");
  assert.match(describeFinding(flag({ type: "STREAM_STALLED", details: { reason: "silent" }, stream: "laptop:microphone" }), now), /^Microphone sends only silence/);
});

test("#134 a main-face identity mismatch says the person at the keyboard doesn't match while another face does", () => {
  const main = findingLabel("IDENTITY_MISMATCH", { rechecks: 2, confirmed: 0, main_face: 1, similarity: 0.21 });
  assert.equal(main, "The person at the keyboard doesn't match the check-in photo; another face in view does");
  assert.equal(findingLabel("IDENTITY_MISMATCH", { rechecks: 2, confirmed: 1 }), FINDING_LABELS.IDENTITY_MISMATCH);
  const [row] = buildTimeline([{ id: 1, at: 1, event_type: "AI_FLAG", details: { type: "IDENTITY_MISMATCH", phase: "start", details: { main_face: 1 } } }]);
  assert.match(row.text, /person at the keyboard/);
});

test("#134 no raw enum such as DEGRADED reaches the copy", () => {
  for (const [type, label] of Object.entries(FINDING_LABELS)) assert.doesNotMatch(label, /\b[A-Z]{3,}\b/, `${type}: ${label}`);
  const [degraded] = buildTimeline([{ id: 1, at: 1, event_type: "AI_FLAG", details: { type: "LAPTOP_DEGRADED", phase: "start", source: "laptop" } }]);
  assert.doesNotMatch(degraded.text, /DEGRADED/);
  assert.match(degraded.text, /Laptop reported a problem with its exam app/);
});

test("#134 a tile footer shows the open problems, never a later 'restored' event as all clear", () => {
  const items = [item({ id: "a", session_id: "bea", severity: "high", findings: [
    flag({ type: "STREAM_LOST", details: { stream: "laptop:camera", reason: "brief" }, ended_at: now - 50_000 }),
    flag({ type: "STREAM_LOST", details: { stream: "laptop:camera", reason: "intermittent", losses: 3 }, ended_at: now - 10_000 }),
    flag({ type: "STREAM_STALLED", details: { reason: "frozen" }, stream: "laptop:camera", started_at: now - 5_000 }),
    flag({ type: "LAPTOP_DEGRADED", source: "laptop", started_at: now - 20_000 }),
  ] })];
  const badge = badgesBySession(items, now).get("bea")!;
  assert.equal(badge.headline, "Webcam picture frozen: nothing in it changes", "the latest open flag");
  assert.equal(badge.problems, 2, "open causes only; ended stream losses are not open problems");
  assert.equal(tileProblems(badge), "Webcam picture frozen: nothing in it changes · 1 more open");
  assert.ok(RECOVERY_SIGNALS.test("Webcam stream restored") && RECOVERY_SIGNALS.test("Laptop reconnected after an interruption"));
  assert.ok(!RECOVERY_SIGNALS.test("Webcam stream stopped"));
  const wall = read("./components/ProctorWall.tsx");
  assert.match(wall, /seat\.badge\s*\n?\s*\/\/[^\n]*\n\s*\? <span className="wall-observation"[^>]*>.*tileProblems\(seat\.badge\)/s, "the footer reads the badge first");
});

test("#134 repeated flags of one cause collapse into one queue line", () => {
  const findings = [
    flag({ type: "STREAM_LOST", details: { stream: "laptop:camera", reason: "brief" }, started_at: now - 100_000, ended_at: now - 96_000 }),
    flag({ type: "STREAM_LOST", details: { stream: "laptop:camera", reason: "brief" }, started_at: now - 80_000, ended_at: now - 76_000 }),
    flag({ type: "STREAM_LOST", details: { stream: "laptop:camera", reason: "intermittent", losses: 3 }, started_at: now - 100_000, ended_at: now - 40_000 }),
    flag({ type: "STREAM_LOST", details: { stream: "laptop:screen_share", reason: "brief" }, started_at: now - 30_000, ended_at: now - 26_000 }),
    flag({ type: "STREAM_STALLED", details: { reason: "frozen" }, stream: "laptop:camera" }),
    flag({ type: "STREAM_STALLED", details: { reason: "silent" }, stream: "laptop:microphone" }),
  ];
  const lines = collapseFindings(findings, now).map((f) => describeFinding(f, now));
  assert.equal(lines.length, 4);
  assert.equal(lines.filter((line) => /Webcam/.test(line) && /stream stopped/.test(line)).length, 1, "one webcam loss line");
  assert.match(lines[0], /lost again and again/, "worded from the longest of the group");
  assert.match(lines[0], /· 3 times/);
  assert.match(lines[0], /for 1 min/, "spans the first start to the last end");
  assert.doesNotMatch(lines[1], /times/, "a single flag has no count");
  // An open flag in a group keeps the line ongoing.
  const open = collapseFindings([flag({ ended_at: now - 1000 }), flag({ ended_at: null, started_at: now - 3000 })], now);
  assert.equal(open.length, 1);
  assert.equal(open[0].ended_at, null);
  assert.equal(problemCount({ findings }, now), 2, "the two open causes");
  assert.equal(problemCount({ findings: findings.slice(0, 2) }, now), 1, "an item with nothing open still stands for one problem");
  assert.match(read("./pages/Queue.tsx"), /collapseFindings\(item\.findings, now\)/);
});

test("#134 Needs attention, the Queue button and Alerts count the same thing", () => {
  const list = { items: [item({ session_id: null, kind: "system" }), item({ session_id: "a", severity: "high" }), item({ session_id: "a" }), item({ session_id: "b" })], total: 4 };
  assert.equal(attentionCount(list), 4);
  const desk = read("./pages/CommandCenter.tsx");
  assert.match(desk, /attention=\{attention\}/, "the wall gets the same count");
  const wall = read("./components/ProctorWall.tsx");
  assert.match(wall, /const alertCount = attention \?\?/);
  assert.doesNotMatch(wall, /alertCount = [^;\n]*alerts\.length/, "live signals are not added to the count");
  // Without the count passed in, the wall still counts open items: each candidate's items plus exam-wide ones.
  const badges = badgesBySession(list.items, now);
  assert.equal([...badges.values()].reduce((n, b) => n + b.count, 0) + 1, attentionCount(list));
});

test("#134 exam-wide alarms rank first everywhere", () => {
  const items = [item({ id: "esc", escalated: true, severity: "high", created_at: 1 }), item({ id: "high", severity: "high", created_at: 2 }),
    item({ id: "sys", session_id: null, kind: "system", severity: "high", created_at: 9 }), item({ id: "low", severity: "low", created_at: 0 }),
    item({ id: "spot", kind: "spot_check", severity: "low", created_at: 0 })];
  assert.deepEqual(queueOrder(items).map((i) => i.id), ["sys", "esc", "high", "low", "spot"]);
  assert.match(read("./pages/Queue.tsx"), /queueOrder\(/);
  assert.match(read("./pages/CommandCenter.tsx"), /queueOrder\(/, "the Live tab alerts rail");
});

test("#134 the automatic resume says the interrupted time waits for approval and links to the item", () => {
  const entries = buildTimeline([{ id: 1, at: 1, event_type: "LAPTOP_AUTO_RESUMED", details: { degraded_ms: 42_000 } }]);
  assert.match(entries[0].text, /42 s it was interrupted is added back only if an invigilator approves it in the queue/);
  const linked = linkTimeline(entries, [item({ id: "rev", session_id: "s1", types: ["CLOCK_HOLD_REVIEW"] }), item({ id: "other", session_id: "s2", types: ["CLOCK_HOLD_REVIEW"] })], "s1", "e1");
  assert.deepEqual(linked[0].link, { to: "/exams/e1/queue#item-rev", label: "Review the interrupted time in the queue" });
  assert.equal(linkTimeline(entries, [item({ id: "x", session_id: "s1", types: ["FACE_ABSENT"] })], "s1", "e1")[0].link, undefined);
  assert.equal(linkTimeline(entries, [item({ id: "x", session_id: "s1", types: ["CLOCK_HOLD_REVIEW"], status: "resolved" })], "s1", "e1")[0].link, undefined);
  assert.match(read("./pages/Queue.tsx"), /id=\{`item-\$\{item\.id\}`\}/, "queue rows are link targets");
});

test("#134 empty stills explain a missing or withdrawn camera consent", () => {
  assert.equal(stillsConsentNote([]), null);
  assert.equal(stillsConsentNote(undefined), null);
  assert.match(stillsConsentNote([{ stream: "laptop:camera", withdrawn: false }])!, /hasn't agreed to recording from the webcam/);
  assert.match(stillsConsentNote([{ stream: "laptop:camera", withdrawn: true }])!, /withdrew consent for recording from the webcam/);
  assert.match(stillsConsentNote([{ stream: "laptop:camera", withdrawn: true }, { stream: "laptop:screen_share", withdrawn: false }])!, /the webcam and screen sharing/);
  assert.match(read("./components/EvidenceMedia.tsx"), /title="No stills kept"/);
});

test("#134 the Live desk exam list shows each exam's open items and an alarm marker", () => {
  assert.deepEqual(examAttention({ items: [item({}), item({})], total: 2, ai_worker: { state: "ok", last_seen_at: 1 } }), { count: 2, alarm: false });
  assert.deepEqual(examAttention({ items: [], total: 0, ai_worker: { state: "down", last_seen_at: 1 } }), { count: 0, alarm: true, alarms: ["checks"] });
  assert.equal(examAttention({ items: [item({ session_id: null, kind: "system", alarm: { kind: "worker_silent", since: 1, recovered_at: null } })], total: 1 }).alarm, true);
  assert.equal(examAttention({ items: [item({ session_id: null, kind: "system", alarm: { kind: "worker_silent", since: 1, recovered_at: 5 } })], total: 1 }).alarm, false,
    "a recovered alarm still counts as an open item but is no longer an alarm");
  // The Live desk exam list became the Exams list (console redesign): open items per exam and the alarm markers,
  // the server reading alarms the way examAttention does (system items not recovered, or the worker down or behind).
  const page = read("./pages/Exams.tsx");
  assert.match(page, /flags_waiting/);
  assert.match(page, /ALARM_MARKERS\[kind\]\.label/);
  const server = read("../../server/src/console-views.ts");
  assert.match(server, /worker === "down"/);
  assert.match(server, /alarm!\.kind === "media_outage"/);
  assert.match(read("./attention.ts"), /Checks stopped/);
});

test("#134 item headlines for the wall and the alert list", () => {
  assert.equal(itemHeadline(item({ kind: "system", alarm: { kind: "worker_silent", since: 1, recovered_at: null } })), "Automatic checks stopped");
  assert.equal(itemHeadline(item({ types: ["CLOCK_HOLD_REVIEW"], review: { offline_ms: null, interrupted_ms: 1000, paused_since: null, cap_ms: null } })), "Time waiting for your approval");
  assert.equal(itemHeadline(item({ types: ["MULTIPLE_FACES"] })), FINDING_LABELS.MULTIPLE_FACES);
});
