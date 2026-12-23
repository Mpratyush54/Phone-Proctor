import assert from "node:assert/strict";
import test from "node:test";
import { collapseFindings, findingLabel, itemHeadline, problemCount, type QueueFinding } from "./queue";

/**
 * Round 8 (#140): a whole-exam total reached by a single leave is merged into that leave's line only;
 * a total that is stale (still `leaves: 1`) never marks a later, different leave as over the limit.
 */

test("r8 a single-leave total is not merged into a later, different leave", () => {
  const now = 1_000_000;
  const findings: QueueFinding[] = [
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 100_000, ended_at: now - 30_000, details: { how: ["hidden"] } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 40_000, ended_at: null,
      details: { reason: "cumulative", leaves: 1, away_s: 69, first_at: now - 100_000 } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 10_000, ended_at: null, details: { how: ["no_report"] } },
  ];
  const lines = collapseFindings(findings, now);
  assert.equal(lines.length, 3, JSON.stringify(lines));
  assert.ok(!lines.some((l) => l.overExamTotal), JSON.stringify(lines));
  assert.equal(problemCount({ findings }, now), 2); // the whole-exam total and the no_report leave, both open
});

test("r8 the headline comes from the queue's lines: a whole-exam total merged into its leave never leads", () => {
  const now = 1_000_000;
  const item = (findings: QueueFinding[]) => ({ kind: "finding", types: ["EXAM_WINDOW_LEFT"], findings, reason: "" }) as never;
  const leave: QueueFinding = { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 90_000, ended_at: null, details: { how: ["hidden"] } };
  // The total is the newest flag, but the queue lists it as part of the leave's line.
  const total: QueueFinding = { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 25_000, ended_at: null,
    details: { reason: "cumulative", leaves: 1, away_s: 65, first_at: now - 90_000 } };
  assert.equal(itemHeadline(item([leave, total]), now), findingLabel("EXAM_WINDOW_LEFT", { how: ["hidden"] }));
  // A total over two leaves is its own line, and the newest: it leads.
  const two = { ...total, details: { ...total.details, leaves: 2 } };
  assert.equal(itemHeadline(item([leave, two]), now), findingLabel("EXAM_WINDOW_LEFT", two.details));
  // A cause seen again lately ranks by its newest flag, not by the line's first start.
  const multi = (start: number): QueueFinding => ({ type: "MULTIPLE_FACES", source: "worker", started_at: start, ended_at: null, details: {} });
  assert.equal(itemHeadline(item([multi(now - 300_000), leave, multi(now - 5_000)]), now), findingLabel("MULTIPLE_FACES", {}));
});

test("r8 the single-leave total still merges into the leave that reached it", () => {
  const now = 1_000_000;
  const findings: QueueFinding[] = [
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 10_000, ended_at: null, details: { how: ["no_report"] } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 90_000, ended_at: null, details: { how: ["hidden"] } },
    { type: "EXAM_WINDOW_LEFT", source: "exam_page", started_at: now - 25_000, ended_at: null,
      details: { reason: "cumulative", leaves: 1, away_s: 65, first_at: now - 90_000 } },
  ];
  const lines = collapseFindings(findings, now);
  assert.equal(lines.length, 2, JSON.stringify(lines));
  const marked = lines.filter((l) => l.overExamTotal);
  assert.equal(marked.length, 1);
  assert.deepEqual(marked[0].details?.how, ["hidden"]);
});
