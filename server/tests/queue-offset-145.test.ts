import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Store } from "../src/store.js";
import { listQueue, QUEUE_PAGE_SIZE, type TriageItem } from "../src/triage.js";

/** #145: a queue longer than one page is paged with `offset`, so the console can show the rest. */

test("#145 the queue pages past 500 items with offset", () => {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "Q", "Queue exam", { camera: true, screen: true, microphone: true });
  const now = Date.now();
  const count = QUEUE_PAGE_SIZE + 42;
  for (let i = 0; i < count; i++) {
    const item: TriageItem = { id: randomUUID(), orgId, examId: exam.id, sessionId: "", kind: "alert", severity: "low", reason: `r${i}`,
      types: [], episodeIds: [], evidence: [], riskAtCreation: 0, status: "open", createdAt: now + i, updatedAt: now + i, escalated: false };
    store.triageItems.set(item.id, item);
  }
  const first = listQueue(store, ctx, exam.id, "open", now);
  assert.equal(first.items.length, QUEUE_PAGE_SIZE);
  assert.equal(first.total, count);
  assert.equal(first.offset, 0);
  const second = listQueue(store, ctx, exam.id, "open", now, QUEUE_PAGE_SIZE);
  assert.equal(second.items.length, 42);
  assert.equal(second.offset, QUEUE_PAGE_SIZE);
  assert.equal(second.items[0].reason, `r${QUEUE_PAGE_SIZE}`, "oldest first, continuing where the first page stopped");
  assert.equal(new Set([...first.items, ...second.items].map((item) => item.id)).size, count);
  assert.equal(listQueue(store, ctx, exam.id, "open", now, -5).offset, 0);
});
