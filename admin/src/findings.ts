import { api } from "./api/client";
import { statusLabel } from "./labels";

/** Review queue filters understood by GET /api/v1/findings. */
export const FINDING_STATUSES = ["provisional", "confirmed", "cleared", "appealed"] as const;
export type FindingStatusFilter = typeof FINDING_STATUSES[number];
export const FINDINGS_PAGE_SIZE = 50;

/** `cursor` is the opaque keyset cursor (`next_cursor`) the server returned for the previous page. */
export function findingsPath(filters: { examId?: string; statuses?: readonly string[]; cursor?: string | null }): string {
  const params = new URLSearchParams();
  if (filters.examId) params.set("exam_id", filters.examId);
  if (filters.statuses?.length) params.set("status", filters.statuses.join(","));
  if (filters.cursor) params.set("cursor", filters.cursor);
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

/** Reviewers who can review findings on one exam (the server checks their exam roles). */
export function examReviewersPath(examId: string): string {
  return "/api/v1/staff?role=reviewer&exam_id=" + encodeURIComponent(examId);
}

/**
 * People a reviewer or appeal-reviewer picker may offer: never the caller, the finding's author
 * or anyone who decided it (the server refuses them, #116).
 */
export function reviewerChoices<T extends { user_id: string }>(staff: T[], exclude: Array<string | undefined>): T[] {
  const excluded = new Set(exclude.filter((id): id is string => !!id));
  return staff.filter((row) => !excluded.has(row.user_id));
}

/** Every page of a filtered findings list (bounded so a runaway cursor cannot loop forever). */
export type FindingsPage<T> = { items: T[]; total?: number; offset?: number; next_cursor?: string | null };

/**
 * Every page of a filtered findings list, following the server's keyset cursor (bounded so a
 * runaway cursor cannot loop forever). Rows are de-duplicated by id.
 */
export async function loadAllFindings<T extends { id: string }>(filters: { examId?: string; statuses?: readonly string[] } = {}, maxPages = 200,
  fetchPage: (path: string) => Promise<FindingsPage<T>> = api): Promise<T[]> {
  const items = new Map<string, T>();
  let cursor: string | null = null;
  const used = new Set<string>();
  for (let page = 0; page < maxPages; page++) {
    const result: FindingsPage<T> = await fetchPage(findingsPath({ ...filters, cursor }));
    for (const item of result.items) if (!items.has(item.id)) items.set(item.id, item);
    const next = result.next_cursor;
    if (typeof next !== "string" || !next || used.has(next)) break;
    used.add(next);
    cursor = next;
  }
  return [...items.values()];
}

/**
 * The Review pager (#145): shown whenever there is a page before or after this one, not only when the
 * total exceeds a page (deciding the 51st finding leaves page 2 with nothing on it). A later page that
 * comes back empty steps back a page instead of stranding the reviewer on "No matching findings".
 */
export function pagerState(page: FindingsPage<unknown> | null | undefined, cursor: string) {
  const hasPrevious = !!cursor || (page?.offset ?? 0) > 0;
  const hasNext = typeof page?.next_cursor === "string" && page.next_cursor !== "";
  return { show: !!page && (hasPrevious || hasNext), hasPrevious, hasNext, stepBack: !!page && page.items.length === 0 && hasPrevious };
}

/** Review's page search (#145): the words on screen (label, status label, candidate), not raw status values. */
export function findingMatches(finding: { label: string; status: string; candidate_name?: string; appealed?: boolean }, query: string): boolean {
  const text = [finding.label, statusLabel(finding.status), finding.appealed ? "Appealed" : "", finding.candidate_name ?? ""].join(" ").toLowerCase();
  return text.includes(query.trim().toLowerCase());
}
