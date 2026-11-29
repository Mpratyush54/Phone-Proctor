/**
 * Home's "Needs attention" (#145): the open queue items of every open exam, not only the first ten.
 * Queues are read a few at a time so a workspace with many open exams does not fire them all at once,
 * and one exam that fails to answer is counted as missing instead of blanking the whole section.
 */
import { attentionCount, openItems, queueOrder } from "./attention.ts";
import type { QueueItem, QueueList } from "./queue.ts";

export type AttentionRow = { examId: string; examTitle: string; item: QueueItem; now: number };
export const HOME_QUEUE_CONCURRENCY = 6;

export async function loadAttention(exams: readonly { id: string; title: string }[], fetchQueue: (examId: string) => Promise<QueueList>,
  concurrency = HOME_QUEUE_CONCURRENCY): Promise<{ rows: AttentionRow[]; total: number; failed: number }> {
  const rows: AttentionRow[] = [];
  let total = 0, failed = 0, next = 0;
  async function worker() {
    while (next < exams.length) {
      const exam = exams[next++];
      try {
        const queue = await fetchQueue(exam.id);
        total += attentionCount(queue);
        for (const item of openItems(queue.items)) rows.push({ examId: exam.id, examTitle: exam.title, item, now: queue.server_time });
      } catch { failed++; }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, exams.length)) }, worker));
  // Exam-wide alarms first, then the queue's own order (escalated, severity, oldest): attention.ts.
  const byItem = new Map(rows.map((row) => [row.item, row]));
  return { rows: queueOrder(rows.map((row) => row.item)).map((item) => byItem.get(item)!), total, failed };
}
