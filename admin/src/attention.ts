/**
 * "Needs attention", defined once for Home, the live desk and the Queue button: the exam's open
 * queue items, including exam-wide (system) items such as the automatic checks stopping.
 */
import { severityChip, type QueueItem, type QueueList } from "./queue.ts";

export type AttentionItem = Pick<QueueItem, "id" | "session_id" | "severity" | "kind" | "escalated" | "status">;

/** The open items of a queue list (the list may already be filtered to open ones). */
export function openItems<T extends Pick<QueueItem, "status">>(items: readonly T[]): T[] {
  return items.filter((item) => item.status === "open");
}

/**
 * How many items need attention. The server pages its list (500 items) but reports the total for
 * the status asked for, so an `?status=open` list counts by its total.
 */
export function attentionCount(list: Pick<QueueList, "items" | "total"> | undefined, openList = true): number {
  if (!list) return 0;
  return openList ? Math.max(list.total, openItems(list.items).length) : openItems(list.items).length;
}

const RANK: Record<string, number> = { escalated: 5, high: 4, medium: 3, low: 2, spot_check: 1 };
const rank = (item: AttentionItem) => item.escalated ? RANK.escalated : item.kind === "spot_check" ? RANK.spot_check : RANK[item.severity] ?? 0;

export type TileBadge = { label: string; tone: "bad" | "warning" | "info"; count: number; itemId: string };

/**
 * One badge per candidate with an open item: the most urgent item's severity and how many are open.
 * Exam-wide items have no candidate, so they show in the header, not on a tile.
 */
export function badgesBySession(items: readonly AttentionItem[]): Map<string, TileBadge> {
  const out = new Map<string, TileBadge & { rank: number }>();
  for (const item of openItems(items)) {
    if (!item.session_id) continue;
    const current = out.get(item.session_id);
    const r = rank(item);
    const chip = severityChip(item);
    if (!current) out.set(item.session_id, { ...chip, count: 1, itemId: item.id, rank: r });
    else {
      current.count++;
      if (r > current.rank) Object.assign(current, chip, { itemId: item.id, rank: r });
    }
  }
  return new Map([...out].map(([id, { rank: _rank, ...badge }]) => [id, badge]));
}

/** Badge text for a tile: "High", or "High · 2 items" when a candidate has more than one open item. */
export function badgeText(badge: TileBadge): string {
  return badge.count > 1 ? `${badge.label} · ${badge.count} items` : badge.label;
}
