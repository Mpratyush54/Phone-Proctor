/**
 * The Exams list (console redesign): one read per 50 exams (GET /api/v1/console/exams) instead of
 * one queue read per open exam. "Flags waiting" is the server's count of each exam's open queue
 * items, exam-wide ones included: the same definition as attention.ts attentionCount. Pure so it
 * can be unit tested.
 */
import type { ALARM_MARKERS } from "./attention.ts";

export type ExamRow = { id: string; code: string; title: string; status: string; version: number; closed_at: number | null; duration_minutes: number | null;
  candidates: { total: number; joined: number; in_exam: number; finished: number };
  /** Open queue items ("Needs attention"); null without live-view rights on the exam. */ flags_waiting: number | null;
  alarms: (keyof typeof ALARM_MARKERS)[] };

/** Every exam in scope, across server pages. */
export async function loadExamRows(fetchPage: (cursor: number) => Promise<{ items: ExamRow[]; next_cursor: number }>): Promise<ExamRow[]> {
  const items: ExamRow[] = []; let cursor = 0;
  while (true) {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    if (page.items.length < 50 || page.next_cursor <= cursor) break;
    cursor = page.next_cursor;
  }
  return items;
}

const STATUS_ORDER: Record<string, number> = { OPEN: 0, DRAFT: 1, CLOSED: 2 };

/** Open exams first (alarms, then the most flags waiting, at the top), then drafts, then closed; by title within. */
export function sortExams(rows: readonly ExamRow[]): ExamRow[] {
  return [...rows].sort((a, b) => (STATUS_ORDER[a.status.toUpperCase()] ?? 9) - (STATUS_ORDER[b.status.toUpperCase()] ?? 9)
    || Number(b.alarms.length > 0) - Number(a.alarms.length > 0) || (b.flags_waiting ?? 0) - (a.flags_waiting ?? 0) || a.title.localeCompare(b.title));
}

/** Flags waiting across every exam the list shows (exams without live-view rights count nothing). */
export const totalWaiting = (rows: readonly Pick<ExamRow, "flags_waiting">[]) => rows.reduce((sum, row) => sum + (row.flags_waiting ?? 0), 0);
