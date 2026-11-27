import { api } from "./api/client";

/** Review queue filters understood by GET /api/v1/findings. */
export const FINDING_STATUSES = ["provisional", "confirmed", "cleared", "appealed"] as const;
export type FindingStatusFilter = typeof FINDING_STATUSES[number];
export const FINDINGS_PAGE_SIZE = 50;

export function findingsPath(filters: { examId?: string; statuses?: readonly string[]; cursor?: number }): string {
  const params = new URLSearchParams();
  if (filters.examId) params.set("exam_id", filters.examId);
  if (filters.statuses?.length) params.set("status", filters.statuses.join(","));
  if (filters.cursor) params.set("cursor", String(filters.cursor));
  const query = params.toString();
  return "/api/v1/findings" + (query ? "?" + query : "");
}

/** "1–50 of 120"; "No findings" when empty. */
export function pageRange(cursor: number, shown: number, total: number): string {
  if (!total || !shown) return "No findings";
  return `${(cursor + 1).toLocaleString("en-US")}–${(cursor + shown).toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`;
}

/** Decided findings an appeal may contest: confirmed or cleared, with no appeal yet. */
export function appealable<T extends { status: string; appealed?: boolean }>(findings: T[]): T[] {
  return findings.filter((f) => (f.status === "confirmed" || f.status === "cleared") && !f.appealed);
}

/** Every page of a filtered findings list (bounded so a runaway cursor cannot loop forever). */
export async function loadAllFindings<T>(filters: { examId?: string; statuses?: readonly string[] } = {}, maxPages = 200): Promise<T[]> {
  const items: T[] = [];
  let cursor = 0;
  for (let page = 0; page < maxPages; page++) {
    const result: { items: T[]; next_cursor?: number | null } = await api(findingsPath({ ...filters, cursor }));
    items.push(...result.items);
    if (typeof result.next_cursor !== "number" || result.next_cursor <= cursor) break;
    cursor = result.next_cursor;
  }
  return items;
}
