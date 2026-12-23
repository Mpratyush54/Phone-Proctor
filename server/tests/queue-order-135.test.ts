import assert from "node:assert/strict";
import test from "node:test";
import { orderItems } from "../src/triage.js";
import { queueOrder } from "../../admin/src/attention.ts";

/**
 * #135 (round-5 correctness judge): the console's attention order put spot checks after low alerts,
 * while the server's queue (listQueue orderItems) ranks a spot check by its severity (low) and its
 * age. Both now agree on every list.
 */

type Row = { id: string; kind: "alert" | "spot_check" | "system"; escalated: boolean; severity: "high" | "medium" | "low"; createdAt: number };

test("#135 the console orders open items exactly like the server queue", () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = <T,>(values: readonly T[]) => values[Math.floor(random() * values.length)];
  for (let round = 0; round < 200; round++) {
    const rows: Row[] = Array.from({ length: 12 }, (_, i) => {
      const kind = pick(["alert", "alert", "spot_check", "system"] as const);
      return { id: `i${i}`, kind, escalated: kind === "alert" && random() < 0.2, severity: kind === "spot_check" ? "low" : pick(["high", "medium", "low"] as const),
        createdAt: Math.floor(random() * 6) };
    });
    // Ties (same rank and age) keep list order on both sides.
    const server = rows.map((row, index) => ({ row, index })).sort((a, b) => orderItems(a.row, b.row) || a.index - b.index).map(({ row }) => row.id);
    const console = queueOrder(rows.map((row) => ({ id: row.id, session_id: "s", kind: row.kind, escalated: row.escalated, severity: row.severity,
      status: "open" as const, created_at: row.createdAt }))).map((item) => item.id);
    assert.deepEqual(console, server, JSON.stringify(rows));
  }
});

test("#135 an older spot check comes before a newer low alert, as on the server", () => {
  const items = [{ id: "low", session_id: "a", kind: "alert" as const, escalated: false, severity: "low" as const, status: "open" as const, created_at: 5 },
    { id: "spot", session_id: "b", kind: "spot_check" as const, escalated: false, severity: "low" as const, status: "open" as const, created_at: 1 }];
  assert.deepEqual(queueOrder(items).map((i) => i.id), ["spot", "low"]);
});
