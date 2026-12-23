import assert from "node:assert/strict";
import test from "node:test";
import { ALARM_MARKERS, badgesBySession, examAttention, queueOrder } from "./attention";
import { actionsFor, itemHeadline, itemSummary, type QueueItem } from "./queue";

/** #144 L1: the media-server outage alarm (server: signals.ts mediaWork) is labelled as live video, not as the checks stopping. */

const item = (over: Partial<QueueItem>): QueueItem => ({
  id: "i" + Math.random(), session_id: null, display_name: "All candidates", kind: "system", severity: "high", reason: "", types: [], evidence: [], risk: 0,
  status: "open", escalated: false, created_at: 1, updated_at: 1, claimed_by: null, claimed_by_me: false, claim_until: null, ...over,
});
const now = Date.UTC(2026, 10, 29, 10, 0, 0);
const media = (recovered_at: number | null) => item({ alarm: { kind: "media_outage", since: now - 3 * 60_000, recovered_at } });

test("#144 a media outage item has its own headline, open and recovered", () => {
  assert.equal(itemHeadline(media(null), now), "Live video lost");
  assert.equal(itemHeadline(media(now - 60_000), now), "Live video was lost");
  // The worker alarm keeps its own wording.
  assert.equal(itemHeadline(item({ alarm: { kind: "worker_silent", since: 1, recovered_at: null } }), now), "Automatic checks stopped");
});

test("#144 a media outage summary is worded from its facts at view time", () => {
  const open = itemSummary(media(null), now)!;
  assert.match(open, /^Live video stopped for most candidates at once 3 min ago/);
  assert.match(open, /watch candidates directly/);
  assert.doesNotMatch(open, /Automatic checks/);
  const back = itemSummary(media(now - 60_000), now)!;
  assert.match(back, /^Live video is back after 2 min/);
  assert.match(back, /flagged on their own/);
});

test("#144 the Live desk marker names the alarm that is on", () => {
  assert.deepEqual(examAttention({ items: [media(null)], total: 1, ai_worker: { state: "ok", last_seen_at: 1 } }), { count: 1, alarm: true, alarms: ["media"] });
  assert.deepEqual(examAttention({ items: [media(null)], total: 1, ai_worker: { state: "down", last_seen_at: 1 } }).alarms, ["checks", "media"]);
  assert.deepEqual(examAttention({ items: [media(now)], total: 1, ai_worker: { state: "ok", last_seen_at: 1 } }), { count: 1, alarm: false });
  assert.equal(ALARM_MARKERS.media.label, "Live video lost");
  assert.equal(ALARM_MARKERS.checks.label, "Checks stopped");
});

test("#144 a media outage item ranks first, has no tile badge and is acknowledged like other alarms", () => {
  const flag = item({ session_id: "s1", kind: "alert", severity: "high", created_at: 0, types: ["STREAM_LOST"] });
  const alarm = media(null);
  assert.equal(queueOrder([flag, alarm])[0], alarm);
  assert.equal(badgesBySession([alarm, flag], now).size, 1);
  const actions = actionsFor({ ...alarm, types: [] }, () => true).map((a) => a.action);
  assert.deepEqual(actions, actionsFor({ ...item({ alarm: { kind: "worker_silent", since: 1, recovered_at: null } }), types: [] }, () => true).map((a) => a.action));
});
