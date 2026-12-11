/**
 * "Needs attention", defined once for Home, the live desk (its tile, Queue button and Alerts list) and
 * the Live desk exam list: the exam's open queue items, including exam-wide (system) items such as the
 * automatic checks stopping. Every count on those surfaces is `attentionCount` (#134).
 */
import { itemHeadline, problemCount, severityChip, type QueueItem, type QueueList } from "./queue.ts";

export type AttentionItem = Pick<QueueItem, "id" | "session_id" | "severity" | "kind" | "escalated" | "status">
  & Partial<Pick<QueueItem, "types" | "findings" | "alarm" | "review" | "reason" | "created_at">>;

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

const RANK: Record<string, number> = { system: 5, escalated: 4, high: 3, medium: 2, low: 1 };
/** A spot check ranks by its severity (low), like any item: the server's queue does the same (#135). */
const rank = (item: AttentionItem) => item.kind === "system" ? RANK.system : item.escalated ? RANK.escalated : RANK[item.severity] ?? 0;

/**
 * The order every list of open items uses (#134): exam-wide alarms first (they affect every candidate),
 * then escalated, then by severity, oldest first within a level. The same order as the server's queue
 * (server/src/triage.ts orderItems, #135; server/tests/queue-order-135.test.ts checks they agree).
 */
export function queueOrder<T extends AttentionItem>(items: readonly T[]): T[] {
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => Number(b.item.kind === "system") - Number(a.item.kind === "system") || Number(!!b.item.escalated) - Number(!!a.item.escalated)
      || (RANK[b.item.severity] ?? 0) - (RANK[a.item.severity] ?? 0) || (a.item.created_at ?? 0) - (b.item.created_at ?? 0) || a.index - b.index)
    .map(({ item }) => item);
}

/** The Live desk marker for each exam-wide alarm (#144: the automatic checks, or live video). */
export const ALARM_MARKERS = {
  checks: { label: "Checks stopped", title: "The automatic checks have stopped for this exam: watch candidates directly." },
  media: { label: "Live video lost", title: "Live video stopped for most candidates of this exam at once: watch candidates directly." },
  /** #154: a worker shard cannot keep up; the checks run, flags may come late or be missed. */
  behind: { label: "Checks behind", title: "The automatic checks are behind for this exam: flags may come late or be missed. Watch candidates directly." },
} as const;

/**
 * An exam's line on the Live desk list (#134): its open items, whether an exam-wide alarm is on and,
 * when one is, which (`alarms`, #144).
 */
export function examAttention(list: Pick<QueueList, "items" | "total" | "ai_worker"> | undefined):
  { count: number; alarm: boolean; alarms?: (keyof typeof ALARM_MARKERS)[] } {
  if (!list) return { count: 0, alarm: false };
  const on = openItems(list.items).filter((item) => item.kind === "system" && item.alarm?.recovered_at == null);
  const alarms: (keyof typeof ALARM_MARKERS)[] = [];
  if (list.ai_worker?.state === "down" || on.some((item) => item.alarm?.kind !== "media_outage" && item.alarm?.kind !== "worker_behind")) alarms.push("checks");
  else if (list.ai_worker?.state === "behind" || on.some((item) => item.alarm?.kind === "worker_behind")) alarms.push("behind");
  if (on.some((item) => item.alarm?.kind === "media_outage")) alarms.push("media");
  return alarms.length ? { count: attentionCount(list), alarm: true, alarms } : { count: attentionCount(list), alarm: false };
}

export type TileBadge = {
  label: string; tone: "bad" | "warning" | "info"; count: number; itemId: string;
  /** The most urgent item's headline (its latest open flag), for the tile footer (#134). */
  headline?: string;
  /** Separate problems across the candidate's open items, same-cause repeats collapsed (#134). */
  problems?: number;
};

/**
 * One badge per candidate with an open item: the most urgent item's severity and how many are open.
 * Exam-wide items have no candidate, so they show in the header, not on a tile.
 */
export function badgesBySession(items: readonly AttentionItem[], now = Date.now()): Map<string, TileBadge> {
  const out = new Map<string, TileBadge & { rank: number }>();
  for (const item of openItems(items)) {
    if (!item.session_id) continue;
    const current = out.get(item.session_id);
    const r = rank(item);
    const chip = severityChip(item);
    const headline = itemHeadline({ kind: item.kind, types: item.types ?? [], findings: item.findings, alarm: item.alarm, review: item.review, reason: item.reason ?? "" }, now);
    const problems = problemCount(item, now);
    if (!current) out.set(item.session_id, { ...chip, count: 1, itemId: item.id, rank: r, headline, problems });
    else {
      current.count++;
      current.problems = (current.problems ?? 0) + problems;
      if (r > current.rank) Object.assign(current, chip, { itemId: item.id, rank: r, headline });
    }
  }
  return new Map([...out].map(([id, { rank: _rank, ...badge }]) => [id, badge]));
}

/** Badge text for a tile: "High", or "High · 2 items" when a candidate has more than one open item. */
export function badgeText(badge: TileBadge): string {
  return badge.count > 1 ? `${badge.label} · ${badge.count} items` : badge.label;
}

/**
 * A tile footer while a candidate has open items (#134): the open problems, not the latest live event
 * ("Webcam stream restored" must not read as all clear). "Webcam picture frozen and 3 more open".
 */
export function tileProblems(badge: TileBadge): string {
  const more = Math.max(0, (badge.problems ?? badge.count) - 1);
  const headline = badge.headline ?? "Waiting in the queue";
  return more ? `${headline} · ${more} more open` : headline;
}

/** Live events that report something coming back: not a problem, so never shown as one (#134). */
export const RECOVERY_SIGNALS = /\b(restored|reconnected|responding again)\b/i;
