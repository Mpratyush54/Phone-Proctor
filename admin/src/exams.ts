import React from "react";
import { api } from "./api/client";

export type Exam = { id: string; code: string; title: string; status: string; version: number };

/** Every exam visible to this staff member, across server pages. */
export async function loadAllExams(): Promise<Exam[]> {
  const items: Exam[] = []; let cursor = 0;
  while (true) {
    const page = await api("/api/v1/exams?cursor=" + cursor);
    items.push(...page.items);
    if (page.items.length < 50 || page.next_cursor <= cursor) break;
    cursor = page.next_cursor;
  }
  return items;
}

export const isOpen = (exam: Exam) => exam.status.toUpperCase() === "OPEN";

/** Exams shared by the sidebar, the command palette and pages that change them. */
export const ExamsContext = React.createContext<{ exams: Exam[]; reload: () => void }>({ exams: [], reload: () => undefined });
