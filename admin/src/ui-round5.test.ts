import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { collapseFindings, describeFinding, describeFindingDetails, findingLabel, type QueueFinding } from "./queue.ts";
import { describeServerEvent } from "./timeline.ts";
import { flagName } from "./evidence.ts";

/**
 * Round 5 UI judge (#136 comment): captions, focus wording, the worker's quality details, the
 * microphone's low rate, and whole-exam leave counts that agree within a line and with the timeline.
 */

const now = 10_000_000;
const flag = (f: Partial<QueueFinding>): QueueFinding => ({ type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 60_000, ended_at: null, ...f });
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("r5 a flag still is captioned from its finding's details and stream, not its type alone", () => {
  assert.equal(flagName("STREAM_STALLED", { reason: "low_rate" }, "laptop:camera"), "Webcam sends very few frames, too few to watch");
  assert.equal(flagName("STREAM_STALLED", { reason: "looped" }, "laptop:camera"), "Webcam picture repeats in a loop, like a recording");
  assert.equal(flagName("SECOND_PERSON"), "Another person in view");
  assert.equal(flagName(null), "Flag");
  assert.match(read("./components/EvidenceMedia.tsx"), /flagName\(still\.type \?\? fallbackFlag, still\.details, still\.stream \?\? undefined\)/);
});

test("r5 a focus loss is worded from how the page was left", () => {
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { how: ["focus_lost"] }), "Another window had the focus over the exam page");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["focus_lost"] }), "", "the label already says it");
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { how: ["fullscreen_left"] }), "Exam page left full screen");
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { how: ["hidden"] }), "Exam page not in view");
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { how: ["fullscreen_left", "focus_lost"] }), "Exam page not in view");
  assert.equal(describeFindingDetails("EXAM_WINDOW_LEFT", { how: ["fullscreen_left", "focus_lost"] }), "left full screen and another window had the focus");
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { reason: "cumulative", leaves: 12, away_s: 54 }), "Exam page left again and again");
  assert.doesNotMatch(describeFinding(flag({ details: { how: ["focus_lost"] } }), now), /not in view/);
});

test("r5 the worker's quality details reach staff: sample gaps and the low rate's numbers", () => {
  assert.equal(describeFindingDetails("STREAM_STALLED", { reason: "frozen", sample_gap_ms: 5_100 }), "judged on samples 5 s apart");
  assert.equal(describeFindingDetails("STREAM_STALLED", { reason: "low_rate", received: 3, expected_min: 8 }, "laptop:camera"),
    "3 frames received where at least 8 were expected (about 10 s)");
  assert.equal(describeFindingDetails("STREAM_STALLED", { reason: "low_rate", received: 1, expected_min: 3 }, "laptop:screen_share"),
    "1 frame received where at least 3 were expected (about 10 s)");
  assert.equal(describeFindingDetails("STREAM_STALLED", { reason: "silent" }), "", "nothing to add");
  const queueLine = describeFinding({ type: "STREAM_STALLED", source: "worker", started_at: now - 9_000, ended_at: null,
    details: { reason: "looped", sample_gap_ms: 5_000 }, stream: "laptop:camera" }, now);
  assert.equal(queueLine, "Webcam picture repeats in a loop, like a recording: judged on samples 5 s apart · ongoing for 9 s");
  const timelineLine = describeServerEvent({ id: 1, at: now, event_type: "AI_FLAG", details: { type: "STREAM_STALLED", phase: "start", stream: "laptop:camera",
    details: { reason: "low_rate", received: 3, expected_min: 8 } } });
  assert.equal(timelineLine, "Webcam sends very few frames, too few to watch (3 frames received where at least 8 were expected (about 10 s)): started.");
});

test("r5 a microphone's low rate is worded as sound, not frames", () => {
  const label = findingLabel("STREAM_STALLED", { reason: "low_rate" }, "laptop:microphone");
  assert.equal(label, "Microphone sends sound only now and then, too little to listen to");
  assert.doesNotMatch(label, /frame/);
  assert.equal(describeFindingDetails("STREAM_STALLED", { reason: "low_rate", received: 900, expected_min: 2_500 }, "laptop:microphone"),
    "0.9 s of sound received where at least 2.5 s was expected (about 10 s)");
});

test("r5 whole-exam leave counts agree within a line: brief leaves and the totals are separate causes", () => {
  const findings: QueueFinding[] = [
    ...Array.from({ length: 10 }, (_, i) => flag({ started_at: now - 600_000 + i * 60_000, ended_at: now - 600_000 + i * 60_000 + 4_500, details: { how: ["hidden"], reason: "brief" } })),
    flag({ started_at: now - 600_000, ended_at: null, details: { reason: "cumulative", leaves: 12, away_s: 54 } }),
  ];
  const lines = collapseFindings(findings, now).map((f) => describeFinding(f, now));
  assert.equal(lines.length, 2, lines.join("\n"));
  const total = lines.find((line) => /during the exam/.test(line))!;
  assert.equal(total, "Exam page left again and again: left 12 times during the exam so far, 54 s away in total · reported by the exam page");
  assert.doesNotMatch(total, /\d+ times ·|· \d+ times/, "no second, different count on the same line");
  const brief = lines.find((line) => /back within/.test(line))!;
  assert.match(brief, /^Exam page not in view: 10 short leaves, each back within 5 s/);
});

test("r5 two bursts of frequent leaving read as bursts, not as a second leave count", () => {
  const findings = [flag({ started_at: now - 900_000, ended_at: now - 800_000, details: { reason: "frequent", leaves: 5, away_s: 20 } }),
    flag({ started_at: now - 300_000, ended_at: now - 200_000, details: { reason: "frequent", leaves: 7, away_s: 25 } })];
  const [line] = collapseFindings(findings, now).map((f) => describeFinding(f, now));
  assert.match(line, /left 7 times within 5 minutes, 25 s away in total/);
  assert.match(line, /2 separate bursts, the latest shown/);
  assert.doesNotMatch(line, /· 2 times/);
});

test("r5 batched brief focus switches add up across batches", () => {
  const findings = [flag({ ended_at: now - 50_000, details: { how: ["focus_lost"], reason: "brief", leaves: 7, away_ms: 6_300 } }),
    flag({ started_at: now - 40_000, ended_at: now - 20_000, details: { how: ["focus_lost"], reason: "brief", leaves: 5, away_ms: 4_000 } })];
  const lines = collapseFindings(findings, now).map((f) => describeFinding(f, now));
  assert.deepEqual(lines, ["Another window had the focus over the exam page: 12 short leaves, 10 s away in total, each back within 5 s · reported by the exam page"]);
});

test("r5 the timeline says the counts were as of when the flag was raised; the queue says so far", () => {
  const raised = describeServerEvent({ id: 2, at: now, event_type: "AI_FLAG", details: { type: "EXAM_WINDOW_LEFT", phase: "start", source: "exam_page",
    details: { reason: "cumulative", leaves: 11, away_s: 45 } } });
  assert.equal(raised, "Exam page left again and again (left 11 times during the exam by then, 45 s away in total): started. Reported by the exam page.");
  const ended = describeFinding(flag({ ended_at: now, details: { reason: "frequent", leaves: 6, away_s: 29 } }), now);
  assert.equal(ended, "Exam page left again and again: left 6 times within 5 minutes, 29 s away in total · for 1 min · reported by the exam page");
});

/**
 * Round 6 UI judge (#138): the worker's shared finding contract (contracts/v1/fixtures/worker-finding-details.json)
 * is worded row by row, including the still central area (`region: centre`, #136), and a whole-exam
 * total reached in a single long leave is worded as time away, not as leaving again and again.
 */
const CONTRACT = JSON.parse(read("../../contracts/v1/fixtures/worker-finding-details.json")) as {
  details: Array<{ source: string; type: string; details: Record<string, string | number> }> };
/** STREAM_STALLED details keys the console words (stallLabel, stallQuality) or knowingly leaves out (muted_share: the reason says it). */
const STALL_KEYS = new Set(["reason", "stream", "view", "region", "sample_gap_ms", "received", "expected_min", "muted_share"]);

test("r6 every stall row in the worker contract has its own words, region included", () => {
  for (const row of CONTRACT.details.filter((r) => r.type === "STREAM_STALLED")) {
    for (const key of Object.keys(row.details)) assert.ok(STALL_KEYS.has(key), `${row.source}: details key "${key}" is not worded by the console`);
    const label = findingLabel("STREAM_STALLED", row.details);
    assert.notEqual(label, "Stream stalled", row.source);
    assert.doesNotMatch(label, /stopped working$/, row.source);
    if (row.details.region === "centre") {
      assert.match(label, /where the candidate sits/, `${row.source}: ${label}`);
      assert.doesNotMatch(label, /nothing in it changes/, `${row.source}: the edges do change`);
    }
  }
});

test("r6 a frozen centre is worded as the candidate's area, not the whole picture", () => {
  assert.equal(findingLabel("STREAM_STALLED", { reason: "frozen", region: "centre" }, "laptop:camera"),
    "Webcam picture frozen where the candidate sits (only the edges change)");
  assert.equal(findingLabel("STREAM_STALLED", { reason: "frozen" }, "laptop:camera"), "Webcam picture frozen: nothing in it changes");
  assert.equal(flagName("STREAM_STALLED", { reason: "frozen", region: "centre" }, "laptop:camera"),
    "Webcam picture frozen where the candidate sits (only the edges change)");
  assert.equal(describeFindingDetails("STREAM_STALLED", { reason: "frozen", region: "centre", sample_gap_ms: 5_100 }), "judged on samples 5 s apart");
});

test("r6 a whole-exam total from fewer than two leaves is worded as time away, not as leaving again and again", () => {
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { reason: "cumulative", leaves: 1, away_s: 75 }), "Exam page away for a long time in total");
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { reason: "cumulative", away_s: 75 }), "Exam page away for a long time in total");
  assert.equal(findingLabel("EXAM_WINDOW_LEFT", { reason: "cumulative", leaves: 2, away_s: 75 }), "Exam page left again and again");
  const line = describeFinding(flag({ details: { reason: "cumulative", leaves: 1, away_s: 75 } }), now);
  assert.equal(line, "Exam page away for a long time in total: 1 min away during the exam so far, in one leave · reported by the exam page");
  assert.doesNotMatch(line, /again and again|left 1 time/);
  const raised = describeServerEvent({ id: 3, at: now, event_type: "AI_FLAG", details: { type: "EXAM_WINDOW_LEFT", phase: "start", source: "exam_page",
    details: { reason: "cumulative", leaves: 1, away_s: 75 } } });
  assert.equal(raised, "Exam page away for a long time in total (1 min away during the exam by then, in one leave): started. Reported by the exam page.");
});
