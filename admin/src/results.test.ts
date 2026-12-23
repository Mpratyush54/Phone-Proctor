import assert from "node:assert/strict";
import test from "node:test";
import { arrangeResults, canReopen, formatPoints, markable, neighbour, parsePoints, releasePlan, REOPEN_REASON, reopenReason, resultStatusLabel, scoreText, type ResultRow } from "./results.ts";

const row = (id: string, name: string, status: ResultRow["status"], unmarked = 0): ResultRow => ({
  enrollmentId: id, studentExternalId: "S" + id, displayName: name, status, auto: { points: 0, max: 0 }, points: 0, max: 10, unmarked, written: [],
});
const rows = [row("1", "Ada", "marked"), row("2", "Ben", "submitted", 1), row("3", "Cy", "in_progress"), row("4", "Di", "submitted", 3), row("5", "Ed", "released"), row("6", "Fa", "not_started")];

test("unmarked candidates come first, most unmarked first", () => {
  assert.deepEqual(arrangeResults(rows, "all").map((r) => r.enrollmentId), ["4", "2", "1", "5", "3", "6"]);
  assert.deepEqual(arrangeResults(rows, "all", "", false).map((r) => r.displayName), ["Ada", "Ben", "Cy", "Di", "Ed", "Fa"]);
});

test("filters and search", () => {
  assert.deepEqual(arrangeResults(rows, "to_mark").map((r) => r.enrollmentId), ["4", "2"]);
  assert.deepEqual(arrangeResults(rows, "released").map((r) => r.enrollmentId), ["5"]);
  assert.deepEqual(arrangeResults(rows, "not_submitted").map((r) => r.enrollmentId), ["3", "6"]);
  assert.deepEqual(arrangeResults(rows, "all", "s2").map((r) => r.enrollmentId), ["2"]);
  assert.deepEqual(arrangeResults(rows, "all", "ADA").map((r) => r.enrollmentId), ["1"]);
});

test("next and previous skip candidates who have not submitted", () => {
  const list = arrangeResults(rows, "all");
  assert.equal(neighbour(list, "4", 1), "2");
  assert.equal(neighbour(list, "2", 1), "1");
  assert.equal(neighbour(list, "5", 1), undefined, "end of list");
  assert.equal(neighbour(list, "4", -1), undefined, "start of list");
  assert.equal(neighbour(list, "missing", 1), "4");
  assert.equal(markable(row("x", "x", "in_progress")), false);
});

test("points entry is checked against the question's points", () => {
  assert.deepEqual(parsePoints("3", 5), { ok: true, value: 3 });
  assert.deepEqual(parsePoints(" 2.5 ", 5), { ok: true, value: 2.5 });
  assert.deepEqual(parsePoints("2,25", 5), { ok: true, value: 2.25 });
  assert.deepEqual(parsePoints("0", 5), { ok: true, value: 0 });
  for (const bad of ["", "-1", "6", "1.234", "abc", "1e2", "=1"]) assert.equal(parsePoints(bad, 5).ok, false, bad);
  const over = parsePoints("2", 1);
  assert.equal(over.ok === false && over.message, "This question is worth 1 point at most.");
});

test("score text and labels use plain words", () => {
  assert.equal(formatPoints(7.5), "7.5");
  assert.equal(formatPoints(0.1 + 0.2), "0.3");
  assert.equal(scoreText(7.25, 10), "7.25 / 10");
  assert.equal(resultStatusLabel("submitted"), "To mark");
  assert.equal(resultStatusLabel("released"), "Released");
});

test("release plan explains partial releases", () => {
  assert.deepEqual(releasePlan({ marked: 3, submitted: 0 }), { ready: 3, toMark: 0, partial: false, possible: true });
  assert.deepEqual(releasePlan({ marked: 3, submitted: 2 }), { ready: 3, toMark: 2, partial: true, possible: true });
  assert.equal(releasePlan({ submitted: 2 }).possible, false);
});

test("reopening needs a released result, the release permission and a reason", () => {
  assert.equal(canReopen("released", true), true);
  for (const status of ["marked", "submitted", "in_progress", "not_started", undefined] as const) assert.equal(canReopen(status, true), false, String(status));
  assert.equal(canReopen("released", false), false, "markers without the release permission can't reopen");
  assert.deepEqual(reopenReason("  Adding-up error  "), { ok: true, value: "Adding-up error" });
  for (const bad of ["", "    ", "abcd", "x".repeat(REOPEN_REASON.max + 1)]) assert.equal(reopenReason(bad).ok, false, JSON.stringify(bad));
  assert.equal(reopenReason("x".repeat(REOPEN_REASON.max)).ok, true);
});
