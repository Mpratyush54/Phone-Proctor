/** Sidebar highlighting and the exam breadcrumb for exam sub-pages (#120). Pure so it can be unit tested. */

/** Pages under one exam that belong to the live desk (watching and reacting during the exam). */
const LIVE_SUBPAGES = ["checks", "queue"];
/** Pages under one exam that belong to the exam list (preparing and marking). */
const EXAM_SUBPAGES = ["setup", "assessment", "results"];

const subpage = (path: string) => /^\/exams\/([^/]+)\/([^/]+)$/.exec(path);

export function isExamsSection(path: string): boolean {
  const match = subpage(path);
  return path === "/exams" || (!!match && EXAM_SUBPAGES.includes(match[2]));
}

export function isLiveDeskSection(path: string): boolean {
  const match = subpage(path);
  return path === "/live" || /^\/exams\/[^/]+$/.test(path) || path.startsWith("/sessions/") || (!!match && LIVE_SUBPAGES.includes(match[2]));
}

export type CrumbExam = { id: string; title: string; status: string };

/**
 * The exam crumb shown between the section and the page on Checks, Queue, Question paper and Results.
 * Draft exams link to their setup page; others to their live desk page. Setup itself is titled with the
 * exam, so it needs no extra crumb.
 */
export function examCrumb(path: string, exams: readonly CrumbExam[]): { label: string; to: string } | null {
  const match = subpage(path);
  if (!match || !["checks", "queue", "assessment", "results"].includes(match[2])) return null;
  const exam = exams.find((e) => e.id === match[1]);
  if (!exam) return null;
  return { label: exam.title, to: exam.status.toUpperCase() === "DRAFT" ? `/exams/${exam.id}/setup` : `/exams/${exam.id}` };
}
