import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { attentionCount, badgeText, badgesBySession, openItems } from "./attention.ts";
import type { QueueItem } from "./queue.ts";

const item = (over: Partial<QueueItem>): QueueItem => ({
  id: Math.random().toString(36).slice(2), session_id: "s1", display_name: "Ana", kind: "alert", severity: "medium", reason: "", types: [], evidence: [],
  risk: 0, status: "open", escalated: false, created_at: 0, updated_at: 0, claimed_by: null, claimed_by_me: false, claim_until: null, ...over,
});

test("#125 needs attention = open queue items, system items included", () => {
  const items = [item({}), item({ session_id: null, kind: "system", severity: "high" }), item({ status: "resolved" })];
  assert.equal(openItems(items).length, 2);
  assert.equal(attentionCount({ items, total: 2 }), 2);
  // The server pages its list but reports the total: the count follows the total.
  assert.equal(attentionCount({ items: items.slice(0, 1), total: 640 }), 640);
  assert.equal(attentionCount(undefined), 0);
});

test("#125 each candidate's tile badge shows the most urgent open item and how many are open", () => {
  const badges = badgesBySession([
    item({ id: "a", session_id: "s1", severity: "medium" }), item({ id: "b", session_id: "s1", severity: "high" }),
    item({ id: "c", session_id: "s2", kind: "spot_check", severity: "low" }), item({ id: "d", session_id: "s3", escalated: true, severity: "low" }),
    item({ id: "e", session_id: null, kind: "system" }), item({ id: "f", session_id: "s4", status: "resolved" }),
  ]);
  assert.deepEqual(badges.get("s1"), { label: "High", tone: "bad", count: 2, itemId: "b", headline: "Waiting in the queue", problems: 2 });
  assert.equal(badgeText(badges.get("s1")!), "High · 2 items");
  assert.equal(badges.get("s2")?.label, "Spot check");
  assert.equal(badges.get("s3")?.label, "Escalated");
  assert.equal(badges.has("s4"), false, "handled items carry no badge");
  assert.equal(badges.size, 3, "exam-wide items have no tile");
});

test("#125 Home, the live desk and the Queue button all use the shared definition", () => {
  // Home is gone (console redesign): the Exams list shows each exam's flags waiting, counted by the
  // server as the exam's open queue items (the queue's own total), and sums them for "flags waiting".
  const list = readFileSync(new URL("./pages/Exams.tsx", import.meta.url), "utf8");
  const desk = readFileSync(new URL("./pages/CommandCenter.tsx", import.meta.url), "utf8");
  assert.match(list, /flags_waiting/);
  assert.match(list, /totalWaiting\(all\)/);
  assert.match(readFileSync(new URL("../../server/src/console-views.ts", import.meta.url), "utf8"), /status === "open"/);
  assert.match(desk, /attentionCount\(queue\)/);
  assert.doesNotMatch(desk, /risk \|\| 0\) >= 4/, "the Queue button no longer counts risk scores");
  assert.match(desk, /Needs attention/);
  assert.doesNotMatch(desk, /Need attention/);
});
