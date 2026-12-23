/**
 * The Queue page's window onto a long queue (#145). The server lists at most QUEUE_PAGE_SIZE items per
 * request and reports the total; when there are more, the page says so and offers the next and
 * previous pages (`?offset=`) instead of cutting the list off silently.
 */
import { plural } from "./labels.ts";

export const QUEUE_PAGE_SIZE = 500;

export function queueWindow(list: { items: readonly unknown[]; total: number; offset?: number }) {
  const offset = list.offset ?? 0;
  const shown = list.items.length;
  const total = Math.max(list.total, offset + shown);
  const truncated = offset > 0 || offset + shown < total;
  const text = !shown ? plural(total, "item")
    : truncated ? `Showing ${(offset + 1).toLocaleString("en-US")}–${(offset + shown).toLocaleString("en-US")} of ${plural(total, "item")}` : plural(total, "item");
  return {
    truncated, text,
    nextOffset: offset + shown < total && shown ? offset + shown : undefined,
    previousOffset: offset > 0 ? Math.max(0, offset - QUEUE_PAGE_SIZE) : undefined,
  };
}
