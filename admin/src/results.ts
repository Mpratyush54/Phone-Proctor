/** Results and marking helpers shared by the Results page (#88). Pure functions, tested in results.test.ts. */

export type ResultStatus = "not_started" | "in_progress" | "submitted" | "marked" | "released";

export type ResultRow = {
  enrollmentId: string; studentExternalId: string; displayName: string; status: ResultStatus;
  auto: { points: number; max: number }; points: number; max: number; unmarked: number;
  written: { index: number; max: number; points: number | null }[];
  submittedAt?: number; releasedAt?: number;
};

export type ResultFilter = "all" | "to_mark" | "marked" | "released" | "not_submitted";

const labels: Record<ResultStatus, string> = {
  not_started: "Not started", in_progress: "In progress", submitted: "To mark", marked: "Marked", released: "Released",
};
export const resultStatusLabel = (status: ResultStatus) => labels[status] ?? "Unknown";
export const resultStatusTone = (status: ResultStatus) =>
  status === "submitted" ? "warning" : status === "marked" ? "info" : status === "released" ? "good" : "neutral";

/** Whether a candidate's answers can be opened for marking (they have submitted). */
export const markable = (row: Pick<ResultRow, "status">) => row.status === "submitted" || row.status === "marked" || row.status === "released";

const order: Record<ResultStatus, number> = { submitted: 0, marked: 1, released: 2, in_progress: 3, not_started: 4 };

/** Filter, then sort: with `unmarkedFirst`, candidates with answers to mark come first (most unmarked first). */
export function arrangeResults(rows: ResultRow[], filter: ResultFilter, query = "", unmarkedFirst = true): ResultRow[] {
  const q = query.trim().toLowerCase();
  const kept = rows.filter((row) => {
    if (q && !(row.displayName + " " + row.studentExternalId).toLowerCase().includes(q)) return false;
    switch (filter) {
      case "to_mark": return row.status === "submitted";
      case "marked": return row.status === "marked";
      case "released": return row.status === "released";
      case "not_submitted": return row.status === "in_progress" || row.status === "not_started";
      default: return true;
    }
  });
  const byName = (a: ResultRow, b: ResultRow) => a.displayName.localeCompare(b.displayName) || a.studentExternalId.localeCompare(b.studentExternalId);
  return kept.sort((a, b) => unmarkedFirst ? order[a.status] - order[b.status] || b.unmarked - a.unmarked || byName(a, b) : byName(a, b));
}

/** The candidate before (-1) or after (+1) `current` among markable rows, in list order. */
export function neighbour(rows: ResultRow[], current: string, step: -1 | 1): string | undefined {
  const ids = rows.filter(markable).map((row) => row.enrollmentId);
  const at = ids.indexOf(current);
  if (at < 0) return ids[step > 0 ? 0 : ids.length - 1];
  return ids[at + step];
}

/** Parse a points entry: a number from 0 to `max` with at most two decimal places. */
export function parsePoints(input: string, max: number): { ok: true; value: number } | { ok: false; message: string } {
  const text = input.trim().replace(",", ".");
  if (!text) return { ok: false, message: "Enter points." };
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false, message: `Enter a number from 0 to ${formatPoints(max)}, with up to two decimal places.` };
  const value = Number(text);
  if (value > max) return { ok: false, message: `This question is worth ${formatPoints(max)} ${max === 1 ? "point" : "points"} at most.` };
  return { ok: true, value };
}

/** 7 -> "7", 7.5 -> "7.5", 7.25 -> "7.25". */
export const formatPoints = (value: number) => String(Math.round(value * 100) / 100);

export const scoreText = (points: number, max: number) => `${formatPoints(points)} / ${formatPoints(max)}`;

export type ResultCounts = Partial<Record<ResultStatus, number>>;

/** Reason length the server accepts when reopening a released result (#113). */
export const REOPEN_REASON = { min: 5, max: 500 };

/** Check a reopen reason before sending it; the server applies the same rule. */
export function reopenReason(input: string): { ok: true; value: string } | { ok: false; message: string } {
  const value = input.trim();
  if (value.length < REOPEN_REASON.min) return { ok: false, message: `Give a reason of at least ${REOPEN_REASON.min} characters. It is kept with the result's history.` };
  if (value.length > REOPEN_REASON.max) return { ok: false, message: `Keep the reason under ${REOPEN_REASON.max} characters.` };
  return { ok: true, value };
}

/** Whether this viewer can reopen this result: only a released result, only with the release permission. */
export const canReopen = (status: ResultStatus | undefined, canRelease: boolean) => canRelease && status === "released";

/** What a release would do, for the confirmation dialog. */
export function releasePlan(counts: ResultCounts) {
  const ready = counts.marked ?? 0;
  const toMark = counts.submitted ?? 0;
  return { ready, toMark, partial: toMark > 0, possible: ready > 0 };
}
