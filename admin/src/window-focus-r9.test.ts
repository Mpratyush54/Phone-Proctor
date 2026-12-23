import assert from "node:assert/strict";
import test from "node:test";
import { collapseFindings, type QueueFinding } from "./queue";

/**
 * Round 9 (#141 J9-3): a single leave paused under its grace restarts at the resume, so its episode
 * starts there while the whole-exam total's `first_at` is the original hide. The leave carries that
 * first live start as `left_at`; the total merges into the leave it began with, matched on it.
 */

const hidden = { how: ["hidden"] };

test("r9 a single-leave total merges into its leave matched by left_at", () => {
  const now = 1_000_000;
  const findings: QueueFinding[] = [
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 80_000, ended_at: null, details: { ...hidden, left_at: now - 140_000 } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 20_000, ended_at: null,
      details: { reason: "cumulative", leaves: 1, away_s: 62, first_at: now - 140_000 } },
  ];
  const lines = collapseFindings(findings, now);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].overExamTotal, true);
  assert.equal(lines[0].started_at, now - 80_000);
});

test("r9 a stale total never merges into a later leave with its own left_at", () => {
  const now = 1_000_000;
  const findings: QueueFinding[] = [
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 200_000, ended_at: now - 100_000, details: hidden },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 120_000, ended_at: null,
      details: { reason: "cumulative", leaves: 1, away_s: 100, first_at: now - 200_000 } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 30_000, ended_at: null, details: { how: ["fullscreen_left"], left_at: now - 60_000 } },
  ];
  const lines = collapseFindings(findings, now);
  assert.equal(lines.length, 3, JSON.stringify(lines));
  assert.ok(!lines.some((l) => l.overExamTotal), JSON.stringify(lines));
});

test("r9 a leave with left_at is not matched on its episode start", () => {
  const now = 1_000_000;
  // A total whose first_at happens to equal the episode start of a leave that began earlier (left_at).
  const findings: QueueFinding[] = [
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 50_000, ended_at: null,
      details: { reason: "cumulative", leaves: 1, away_s: 70, first_at: now - 80_000 } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 80_000, ended_at: null, details: { ...hidden, left_at: now - 150_000 } },
  ];
  const lines = collapseFindings(findings, now);
  assert.equal(lines.length, 2, JSON.stringify(lines));
});
