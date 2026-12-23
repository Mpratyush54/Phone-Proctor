import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { activeMediaOutage, itemHeadline, itemSummary, mediaAlarmText, type QueueItem } from "./queue.ts";

/** #152 F2-F3: how a media-outage alarm ended, and the banner while it is on. */

const item = (over: Partial<QueueItem>): QueueItem => ({
  id: "i" + Math.random(), session_id: null, display_name: "All candidates", kind: "system", severity: "high", reason: "", types: [], evidence: [], risk: 0,
  status: "open", escalated: false, created_at: 1, updated_at: 1, claimed_by: null, claimed_by_me: false, claim_until: null, ...over,
});
const now = Date.UTC(2026, 10, 29, 10, 0, 0);
const since = now - 10 * 60_000;
const media = (recovered_at: number | null, ended?: "recovered" | "capped" | null) =>
  item({ alarm: { kind: "media_outage", since, recovered_at, ...(ended !== undefined ? { ended } : {}) } });

test("#152 F2 a media alarm that ended with its holds capped never says live video is back", () => {
  const capped = itemSummary(media(since + 3 * 60_000, "capped"), now)!;
  assert.doesNotMatch(capped, /is back/);
  assert.match(capped, /^Live video has not come back after 3 min/);
  assert.match(capped, /flagged one by one/);
  assert.match(capped, /may still be down/);
});

test("#152 F2 a recovered media alarm (or one from an older server without `ended`) still says it is back", () => {
  assert.match(itemSummary(media(since + 3 * 60_000, "recovered"), now)!, /^Live video is back after 3 min/);
  assert.match(itemSummary(media(since + 3 * 60_000), now)!, /^Live video is back after 3 min/);
  assert.match(itemSummary(media(null, null), now)!, /^Live video stopped for most candidates at once 10 min ago/);
  assert.equal(itemHeadline(media(since + 60_000, "capped"), now), "Live video was lost");
});

test("#152 F3 the banner shows only for an open media alarm that is still on", () => {
  assert.equal(activeMediaOutage([media(since + 60_000, "recovered"), media(since + 60_000, "capped")]), undefined);
  assert.equal(activeMediaOutage([{ ...media(null), status: "resolved" }]), undefined);
  assert.equal(activeMediaOutage([item({ alarm: { kind: "worker_silent", since, recovered_at: null } })]), undefined);
  assert.equal(activeMediaOutage(undefined), undefined);
  const on = media(null);
  assert.equal(activeMediaOutage([item({ kind: "alert", session_id: "s1" }), on]), on);
  const text = mediaAlarmText(since, now);
  assert.match(text, /^Live video stopped for most candidates at once 10 min ago/);
  assert.match(text, /watch candidates directly/);
});

test("#152 F3 the live desk and the Queue show the media banner with a fixed role=alert sentence", () => {
  const banner = readFileSync(new URL("./components/MediaOutageAlarm.tsx", import.meta.url), "utf8");
  assert.match(banner, /role="alert">Live video stopped for most candidates\. Watch candidates directly\.</);
  assert.match(banner, /mediaAlarmText\(since, now\)/, "the visible text is worded at view time, outside the live region");
  for (const page of ["./pages/CommandCenter.tsx", "./pages/Queue.tsx"]) {
    const source = readFileSync(new URL(page, import.meta.url), "utf8");
    assert.match(source, /activeMediaOutage\(/, page);
    assert.match(source, /<MediaOutageAlarm since=\{[^}]+\} now=\{[^}]+\}\/>/, page);
  }
});
