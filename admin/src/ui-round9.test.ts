import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { wallSignals, ALERT_WINDOW_MS } from "./wall-alerts.ts";
import { findingMatches, pagerState } from "./findings.ts";
import { LatestOnly } from "./refresh-gate.ts";
import { loadExamRows, sortExams, totalWaiting, type ExamRow } from "./exam-list.ts";
import { queueWindow } from "./queue-page.ts";
import { phoneSnapshot, seatPlaceholder } from "./desk-status.ts";
import { findingLabel, itemHeadline, describeFinding, type QueueList } from "./queue.ts";
import { slotHealth, SLOT_LABELS } from "./livekit-view.ts";
import { describeServerEvent } from "./timeline.ts";

/** Round 9 UI judge (#145): admin console items 1–5. */

// ---- 1. Alerts popup and recent live signals
const seat = (id: string, observations: { label: string; at: number }[]) => ({ id, observations });

test("r9 a recovery is never the latest alert and is not pending", () => {
  const now = 1_000_000;
  const { latest, recent } = wallSignals([seat("a", [{ label: "Phone responding again", at: now - 1000 }]),
    seat("b", [{ label: "Webcam stream restored", at: now - 500 }])], now, {});
  assert.equal(latest, undefined);
  assert.equal(recent.length, 0);
});

test("r9 the latest alert is the newest problem, not a newer recovery", () => {
  const now = 1_000_000;
  const { latest, recent } = wallSignals([seat("a", [{ label: "Phone stopped responding", at: now - 5000 }]),
    seat("b", [{ label: "Laptop reconnected after an interruption", at: now - 100 }])], now, {});
  assert.equal(latest?.observation.label, "Phone stopped responding");
  assert.deepEqual(recent.map((r) => r.seat.id), ["a"]);
});

test("r9 recent live signals keep the 2-minute window and dismissals", () => {
  const now = 10_000_000;
  const seats = [seat("old", [{ label: "Face not visible", at: now - ALERT_WINDOW_MS - 1 }]),
    seat("new", [{ label: "More than one face visible", at: now - 1000 }]),
    seat("gone", [{ label: "Laptop disconnected", at: now - 2000 }])];
  const { recent, latest } = wallSignals(seats, now, { "gone:Laptop disconnected": now - 2000 });
  assert.deepEqual(recent.map((r) => r.seat.id), ["new"]);
  assert.equal(latest?.seat.id, "new");
  // A dismissed signal that happens again (a new time) is shown again.
  assert.deepEqual(wallSignals(seats, now, { "gone:Laptop disconnected": now - 9000 }).recent.map((r) => r.seat.id), ["new", "gone"]);
});

test("r9 ProctorWall lists only the recent signals under Alerts", () => {
  const source = readFileSync(new URL("./components/ProctorWall.tsx", import.meta.url), "utf8");
  assert.match(source, /wallSignals\(/);
  assert.doesNotMatch(source, /\{alerts\.map\(/, "the full unfiltered list is gone");
});

// ---- 2. Review pager
test("r9 the pager shows on a later page even when the total fits one page", () => {
  const state = pagerState({ items: [{ id: "x" }], total: 51, offset: 50, next_cursor: null }, "c50");
  assert.equal(state.show, true);
  assert.equal(state.hasPrevious, true);
  assert.equal(state.hasNext, false);
  assert.equal(state.stepBack, false);
});

test("r9 the pager shows whenever there is a next page", () => {
  const state = pagerState({ items: [{ id: "x" }], total: 40, offset: 0, next_cursor: "c50" }, "");
  assert.deepEqual([state.show, state.hasPrevious, state.hasNext], [true, false, true]);
  assert.equal(pagerState({ items: [{ id: "x" }], total: 3, offset: 0, next_cursor: null }, "").show, false);
});

test("r9 an empty later page steps back a page", () => {
  assert.equal(pagerState({ items: [], total: 50, offset: 50, next_cursor: null }, "c50").stepBack, true);
  assert.equal(pagerState({ items: [], total: 0, offset: 0, next_cursor: null }, "").stepBack, false);
  const source = readFileSync(new URL("./pages/Review.tsx", import.meta.url), "utf8");
  assert.match(source, /pager\.stepBack && !findings\.loading/);
  assert.match(source, /pager\.show/);
});

// ---- 3. CommandCenter queue guard
test("r9 a late queue response for the previous exam is ignored", () => {
  const gate = new LatestOnly();
  gate.reset("A");
  const a = gate.begin("A");
  gate.reset("B");
  const b = gate.begin("B");
  assert.equal(a.signal.aborted, true, "switching exams aborts the old request");
  assert.equal(a.accept(), false);
  assert.equal(b.accept(), true);
});

test("r9 an older response never overwrites a newer one for the same exam", () => {
  const gate = new LatestOnly();
  gate.reset("A");
  const first = gate.begin("A"), second = gate.begin("A");
  assert.equal(second.accept(), true);
  assert.equal(first.accept(), false);
  // A request begun with a stale exam id (a stale closure) is never accepted.
  assert.equal(gate.begin("Z").accept(), false);
  const source = readFileSync(new URL("./pages/CommandCenter.tsx", import.meta.url), "utf8");
  assert.match(source, /queueGate\.current\.reset\(id\)/);
  assert.match(source, /request\.accept\(\)/);
});

// ---- 4. Small items
test("r9 the queue tells staff when it is cut off and how to see more", () => {
  const w = queueWindow({ items: new Array(500).fill(0), total: 742, offset: 0 });
  assert.equal(w.truncated, true);
  assert.equal(w.text, "Showing 1–500 of 742 items");
  assert.equal(w.nextOffset, 500);
  assert.equal(w.previousOffset, undefined);
  const last = queueWindow({ items: new Array(242).fill(0), total: 742, offset: 500 });
  assert.equal(last.text, "Showing 501–742 of 742 items");
  assert.equal(last.nextOffset, undefined);
  assert.equal(last.previousOffset, 0);
  assert.equal(queueWindow({ items: [1, 2], total: 2 }).truncated, false);
  const source = readFileSync(new URL("./pages/Queue.tsx", import.meta.url), "utf8");
  assert.match(source, /offset=\$\{offset\}/);
});

const queue = (exam: string, n: number): QueueList => ({ exam_id: exam, server_time: 1, total: n, items: Array.from({ length: n }, (_, i) => ({
  id: `${exam}-${i}`, session_id: "s", display_name: "C", kind: "alert", severity: "low", reason: "", types: [], evidence: [], risk: 0, status: "open",
  escalated: false, created_at: i, updated_at: i, claimed_by: null, claimed_by_me: false, claim_until: null })) });

test("r9 the Exams list's flags waiting covers every exam, not the first 10 (one read per 50 exams, not one queue per exam)", async () => {
  const row = (i: number): ExamRow => ({ id: `e${i}`, code: `E${i}`, title: `Exam ${i}`, status: i % 3 ? "OPEN" : "DRAFT", version: 1, closed_at: null, duration_minutes: 30,
    candidates: { total: 1, joined: 0, in_exam: 0, finished: 0 }, flags_waiting: i === 7 ? null : 1, alarms: i === 4 ? ["checks"] : [] });
  const all = Array.from({ length: 123 }, (_, i) => row(i));
  const asked: number[] = [];
  const rows = await loadExamRows(async (cursor) => { asked.push(cursor); const items = all.slice(cursor, cursor + 50); return { items, next_cursor: cursor + items.length }; });
  assert.equal(rows.length, 123);
  assert.deepEqual(asked, [0, 50, 100]);
  assert.equal(totalWaiting(rows), 122, "an exam without live-view rights (null) counts nothing");
  const sorted = sortExams(rows);
  assert.equal(sorted[0].id, "e4", "an open exam with an alarm comes first");
  assert.ok(sorted.findIndex((r) => r.status === "DRAFT") > sorted.map((r) => r.status).lastIndexOf("OPEN"), "open exams before drafts");
  const source = readFileSync(new URL("./pages/Exams.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /slice\(0, 10\)/);
  assert.match(source, /setInterval\(exams\.refresh/);
  assert.match(source, /\/api\/v1\/console\/exams/);
});

test("r9 Interrupted and Blocked tiles say so, not 'Waiting for session'", () => {
  const base = { canWatch: true, watching: true, index: 0 };
  assert.equal(seatPlaceholder({ connectivity: "online", desired: "IN_EXAM", lifecycle: "DEGRADED" }, base), "Interrupted");
  assert.equal(seatPlaceholder({ connectivity: "online", desired: "IN_EXAM", lifecycle: "BLOCKED" }, base), "Blocked");
  assert.equal(seatPlaceholder({ connectivity: "online", desired: "READY", lifecycle: "READY" }, base), "Waiting for session");
  assert.equal(seatPlaceholder({ connectivity: "offline", lifecycle: "DEGRADED" }, base), "Offline");
});

test("r9 Review search matches the status label people see", () => {
  const f = { label: "Phone on desk", status: "provisional", candidate_name: "Ana" };
  assert.equal(findingMatches(f, "awaiting"), true);
  assert.equal(findingMatches(f, "ana"), true);
  assert.equal(findingMatches(f, "provisional"), false);
  assert.equal(findingMatches({ ...f, status: "confirmed", appealed: true }, "appealed"), true);
});

test("r9 a room-view MULTIPLE_FACES headline keeps '(Phone – room view)'", () => {
  assert.equal(findingLabel("MULTIPLE_FACES", { view: "room" }), "More than one face visible (Phone – room view)");
  assert.equal(findingLabel("MULTIPLE_FACES", {}, "phone:front"), "More than one face visible (Phone – room view)");
  assert.equal(findingLabel("MULTIPLE_FACES", { view: "desk" }), "More than one face visible");
  assert.equal(findingLabel("STREAM_STALLED", { view: "room", reason: "dark" }), "Phone room view picture dark");
  const finding = { type: "MULTIPLE_FACES", source: "worker" as const, started_at: 0, ended_at: 1000, details: { view: "room" } };
  assert.equal(itemHeadline({ kind: "alert", types: ["MULTIPLE_FACES"], findings: [finding], reason: "" }, 2000), "More than one face visible (Phone – room view)");
  assert.match(describeFinding(finding, 2000), /^More than one face visible \(Phone – room view\)/);
  // The timeline says it once, not twice.
  const line = describeServerEvent({ event_type: "AI_FLAG", details: { type: "MULTIPLE_FACES", phase: "instant", details: { view: "room" } } } as never);
  assert.equal((line.match(/room view/g) ?? []).length, 1, line);
});

// ---- 5. DESIGN.md rules in code
test("r9 phone snapshot ages use formatDuration", () => {
  assert.equal(phoneSnapshot({ state: "snapshot", url: "u", at: 0 }, 45_000).badge, "45 s ago");
  assert.equal(phoneSnapshot({ state: "stale", url: "u", at: 0 }, 150_000).badge, "Stale · 3 min ago");
  assert.equal(phoneSnapshot({ state: "snapshot", url: "u", at: 0 }, 45_000).label, SLOT_LABELS.phone);
  assert.equal(phoneSnapshot({ state: "not_paired" }).label, SLOT_LABELS.phone);
});

test("r9 only the desk view (not the room view) reads 'Stream lost'", () => {
  const lost = { room: "disconnected" as const, published: false, layer: "off" as const, hasTrack: false, lostSignal: true };
  assert.equal(slotHealth("phone", lost), "lost");
  assert.notEqual(slotHealth("phoneFront", lost), "lost");
  assert.notEqual(slotHealth("phoneFront", { ...lost, room: "connected" }), "lost");
});

test("r9 no interface text under 12px in the console stylesheet", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  const small = [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1])).filter((px) => px < 12);
  assert.deepEqual(small, []);
});

test("r9 DESIGN.md lists the redesigned nav: Exams, Review, Settings", () => {
  const doc = readFileSync(new URL("../DESIGN.md", import.meta.url), "utf8");
  assert.match(doc, /plain nav rows 28px high \(Exams; Review with Appeals as a tab; Settings with Privacy, Staff and Platform health\)/);
});

// ---- 6. Layout measured against the reference workspace screens
test("r9 shell layout follows the reference measurements; pages use the full width", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  assert.match(css, /--topbar-height: 48px;/);
  assert.match(css, /--text-greeting: 20px;/);
  assert.match(css, /\.nav-link \{[^}]*min-height: 28px;/);
  assert.match(css, /^main \{ max-width: none;/m, "no max-width column wasting the screen");
  assert.match(css, /\.section-heading h2 \.count \{[^}]*background: none;/);
  const shell = readFileSync(new URL("./main.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(shell, /<li><Link to="\/home">\{workspaceName\}<\/Link><\/li>/, "no workspace crumb");
  assert.match(shell, /className="crumb-section"/);
  assert.match(shell, /"\/home", "\/live", "\/appeals", "\/platform"\]\.map/, "old addresses redirect");
});
