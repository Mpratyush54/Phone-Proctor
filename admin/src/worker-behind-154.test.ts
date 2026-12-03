import assert from "node:assert/strict";
import test from "node:test";
import { ALARM_MARKERS, examAttention } from "./attention";
import { aiBehindText, itemHeadline, itemSummary, type QueueItem } from "./queue";

/**
 * #154 item 4: a worker shard that cannot keep up reports it (server: signals.ts `worker_behind`). The
 * console says the automatic checks are behind (not stopped): the light checks still run, flags may
 * come late and some may be missed.
 */

const item = (over: Partial<QueueItem>): QueueItem => ({
  id: "i" + Math.random(), session_id: null, display_name: "All candidates", kind: "system", severity: "medium", reason: "", types: [], evidence: [], risk: 0,
  status: "open", escalated: false, created_at: 1, updated_at: 1, claimed_by: null, claimed_by_me: false, claim_until: null, ...over,
});
const now = Date.UTC(2026, 10, 29, 10, 0, 0);
const behind = (recovered_at: number | null) => item({ alarm: { kind: "worker_behind", since: now - 4 * 60_000, recovered_at } });

test("#154 a behind item has its own headline and summary, open and caught up", () => {
  assert.equal(itemHeadline(behind(null), now), "Automatic checks behind");
  assert.equal(itemHeadline(behind(now - 60_000), now), "Automatic checks were behind");
  const open = itemSummary(behind(null), now)!;
  assert.match(open, /^Automatic checks have been behind for 4 min/);
  assert.match(open, /late|missed/);
  assert.match(open, /watch candidates directly/i);
  assert.doesNotMatch(open, /stopped|have not run/);
  const back = itemSummary(behind(now - 60_000), now)!;
  assert.match(back, /^Automatic checks caught up after 3 min/);
  assert.match(back, /Review what happened meanwhile/);
});

test("#154 the exam-wide notice for a behind worker", () => {
  const text = aiBehindText({ state: "behind", last_seen_at: now, since: now - 60_000, shards_behind: 1, tier0_ratio: 0.42, tier1_scale: 0 }, now);
  assert.match(text, /^Automatic checks are behind \(for 1 min\)/);
  assert.match(text, /late|missed/);
  assert.doesNotMatch(text, /have not run/);
  assert.match(aiBehindText({ state: "behind", last_seen_at: now }, now), /^Automatic checks are behind\./);
});

test("#154 the Live desk marks a behind exam apart from stopped checks", () => {
  assert.deepEqual(examAttention({ items: [behind(null)], total: 1 }).alarms, ["behind"]);
  assert.deepEqual(examAttention({ items: [], total: 0, ai_worker: { state: "behind", last_seen_at: now } }).alarms, ["behind"]);
  assert.deepEqual(examAttention({ items: [behind(now)], total: 1 }).alarm, false, "caught up: no marker");
  assert.deepEqual(examAttention({ items: [item({ alarm: { kind: "worker_silent", since: 1, recovered_at: null } })], total: 1 }).alarms, ["checks"]);
  assert.equal(ALARM_MARKERS.behind.label, "Checks behind");
});
