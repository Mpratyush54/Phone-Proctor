/**
 * Console information architecture (redesign 2026-11). Pure so it can be unit tested.
 *
 * Sidebar: Exams · Review (review permission) · Settings (administrators). One exam lives at
 * /exams/:id with tabs that are routes: Setup · Candidates · Live · Flags · Results. Every older
 * address redirects here (`legacyRedirect`), so links and bookmarks keep working.
 */

export type TabId = "setup" | "candidates" | "live" | "flags" | "results";
export type Can = (permission: string) => boolean;

export const TABS: { id: TabId; label: string; permission: string }[] = [
  { id: "setup", label: "Setup", permission: "exam.read" },
  { id: "candidates", label: "Candidates", permission: "session.read" },
  { id: "live", label: "Live", permission: "session.live_view" },
  { id: "flags", label: "Flags", permission: "session.live_view" },
  { id: "results", label: "Results", permission: "results.mark" },
];

/** Tabs with nothing to show in a state: a draft has no one live, no flags and no results; a closed exam has no one live. */
const HIDDEN_IN: Record<string, TabId[]> = { DRAFT: ["live", "flags", "results"], CLOSED: ["live"] };

/**
 * The tabs this person can open on one exam (permissions are the roles assigned on that exam), less
 * those with nothing to show in the exam's state. Their addresses still work when typed.
 */
export function workspaceTabs(can: Can, status?: string): typeof TABS {
  const hidden = HIDDEN_IN[(status ?? "").toUpperCase()] ?? [];
  return TABS.filter((tab) => can(tab.permission) && !hidden.includes(tab.id));
}

/** Where /exams/:id lands: what matters in the exam's current state, among the tabs this person has. */
export function defaultTab(status: string | undefined, can: Can): TabId {
  const tabs = workspaceTabs(can, status).map((tab) => tab.id);
  const state = (status ?? "").toUpperCase();
  const wanted: TabId[] = state === "DRAFT" ? ["setup"] : state === "OPEN" ? ["live", "candidates"] : ["results", "candidates"];
  return wanted.find((tab) => tabs.includes(tab)) ?? tabs[0] ?? "setup";
}

/** Main navigation. Review and Settings appear only for people who can use them. */
export type NavItem = { path: string; label: string; icon: string; permissions?: string[] };
export const NAVIGATION: NavItem[] = [
  { path: "/exams", label: "Exams", icon: "exams", permissions: ["exam.read"] },
  { path: "/review", label: "Review", icon: "review", permissions: ["review.annotate"] },
  { path: "/settings", label: "Settings", icon: "settings", permissions: ["privacy.read", "platform.ops"] },
];
export const visibleNavigation = (can: Can) => NAVIGATION.filter((item) => !item.permissions || item.permissions.some(can));

/** Settings pages, each for its own permission. */
export const SETTINGS_PAGES = [
  { id: "privacy", label: "Privacy", permission: "privacy.read" },
  { id: "staff", label: "Staff", permission: "exam.end" },
  { id: "platform", label: "Platform health", permission: "platform.ops" },
] as const;
export const settingsPages = (can: Can) => SETTINGS_PAGES.filter((page) => can(page.permission));

/** The sidebar row a path belongs to. Exam workspaces, candidate records and references are under Exams. */
export function navSection(path: string): string | undefined {
  if (path === "/exams" || path.startsWith("/exams/") || path.startsWith("/sessions/") || path.startsWith("/find/")) return "/exams";
  if (path === "/review" || path.startsWith("/review/")) return "/review";
  if (path === "/settings" || path.startsWith("/settings/")) return "/settings";
  return undefined;
}

/** The exam workspace an address is in, if any: its exam id and tab. */
export function workspaceOf(path: string): { examId: string; tab?: string } | null {
  const match = /^\/exams\/([^/]+)(?:\/([^/]+))?/.exec(path);
  return match ? { examId: decodeURIComponent(match[1]), tab: match[2] } : null;
}

/**
 * Where an address from the earlier console now lives, or null when it is current. Query and hash
 * are kept (a queue link's #item-<id> still scrolls to the item). /sessions/:id and a bare
 * /exams/:id need the server to resolve (the session's exam, the exam's state), so they are
 * handled by their own routes.
 */
export function legacyRedirect(path: string, search = "", hash = ""): string | null {
  const keep = (to: string, extra?: Record<string, string>) => {
    const params = new URLSearchParams(search);
    for (const [key, value] of Object.entries(extra ?? {})) params.set(key, value);
    const query = params.toString();
    return to + (query ? "?" + query : "") + hash;
  };
  if (path === "/home") return keep("/exams");
  if (path === "/live") return keep("/exams", { status: "open" });
  if (path === "/appeals") return keep("/review/appeals");
  if (path === "/platform") return keep("/settings/platform");
  const exam = /^\/exams\/([^/]+)\/(queue|checks|assessment)$/.exec(path);
  if (exam) {
    const base = `/exams/${exam[1]}`;
    if (exam[2] === "queue") return keep(base + "/flags");
    if (exam[2] === "checks") return keep(base + "/flags", { view: "checks" });
    return keep(base + "/setup", { step: "paper" });
  }
  return null;
}

/** A candidate's full record inside their exam's workspace. */
export const candidateRecordPath = (examId: string, sessionId: string) => `/exams/${examId}/candidates/${sessionId}`;
/** The Live tab with a candidate's panel open (linkable). */
export const candidatePanelPath = (examId: string, sessionId: string, tab: "live" | "candidates" = "live") => `/exams/${examId}/${tab}?candidate=${encodeURIComponent(sessionId)}`;

// ---------------------------------------------------------------- workspace header

export type WorkspaceCounts = { roster: number; joined: number; not_joined: number; waiting: number; ready: number; in_exam: number; paused: number;
  interrupted: number; offline: number; finished: number; checks_review: number; flags_waiting: number | null };

export type PrimaryAction = { kind: "open" | "start" | "end" | "results"; label: string; tone: "primary" | "danger" } | null;

/** The one primary action in the workspace header, matching the exam's state and this person's permissions. */
export function primaryAction(status: string, counts: Pick<WorkspaceCounts, "ready" | "in_exam">, can: Can): PrimaryAction {
  const state = status.toUpperCase();
  if (state === "DRAFT") return can("exam.write") ? { kind: "open", label: "Open enrollment", tone: "primary" } : null;
  if (state === "OPEN") {
    if (counts.ready > 0 && can("session.command")) return { kind: "start", label: counts.ready === 1 ? "Start 1 ready candidate" : `Start ${counts.ready} ready candidates`, tone: "primary" };
    return can("exam.end") ? { kind: "end", label: "End exam", tone: "danger" } : null;
  }
  return can("results.mark") ? { kind: "results", label: "Open results", tone: "primary" } : null;
}

// ---------------------------------------------------------------- setup stepper

export type SetupStepId = "paper" | "candidates" | "rules" | "open";
export type SetupFacts = { status: string; question_paper: boolean; question_count: number; roster: number; sign_in_issued: number | null; policy_locked: boolean };
export type SetupStep = { id: SetupStepId; label: string; done: boolean; missing: string | null };

/** The four setup steps with what each still needs, in plain words. */
export function setupSteps(facts: SetupFacts): SetupStep[] {
  const open = facts.status.toUpperCase() !== "DRAFT";
  const signIn = facts.sign_in_issued;
  return [
    { id: "paper", label: "Question paper", done: facts.question_paper,
      missing: facts.question_paper ? null : open ? "This exam runs without a question paper." : "No questions yet." },
    { id: "candidates", label: "Candidates & sign-in", done: facts.roster > 0 && (signIn == null || signIn >= facts.roster),
      missing: facts.roster === 0 ? "No candidates on the roster." : signIn != null && signIn < facts.roster ? `${facts.roster - signIn} without sign-in details.` : null },
    { id: "rules", label: "Rules", done: true, missing: null },
    { id: "open", label: "Open enrollment", done: open, missing: open ? null : "Enrollment is not open yet." },
  ];
}

export const isSetupStep = (value: string | null): value is SetupStepId => value === "paper" || value === "candidates" || value === "rules" || value === "open";

// ---------------------------------------------------------------- candidates

export type CandidateStatus = "not_joined" | "waiting" | "ready" | "in_exam" | "paused" | "interrupted" | "offline" | "finished";
export const CANDIDATE_STATUS: Record<CandidateStatus, { label: string; tone: "neutral" | "info" | "good" | "warning" | "bad" }> = {
  not_joined: { label: "Not signed in", tone: "neutral" },
  waiting: { label: "Getting ready", tone: "warning" },
  ready: { label: "Ready to start", tone: "info" },
  in_exam: { label: "In exam", tone: "good" },
  paused: { label: "Paused", tone: "warning" },
  interrupted: { label: "Interrupted", tone: "bad" },
  offline: { label: "Offline", tone: "bad" },
  finished: { label: "Finished", tone: "neutral" },
};
export const CANDIDATE_FILTERS: ("all" | CandidateStatus)[] = ["all", "not_joined", "waiting", "ready", "in_exam", "interrupted", "offline", "paused", "finished"];

/** Bulk actions on selected candidates: which selected rows each applies to. */
export function bulkTargets(rows: readonly { session_id: string | null; status: CandidateStatus }[]) {
  const ids = (keep: (status: CandidateStatus) => boolean) => rows.filter((row) => row.session_id && keep(row.status)).map((row) => row.session_id!);
  return {
    start: ids((status) => status === "ready"),
    resume: ids((status) => status === "interrupted"),
    message: ids((status) => status !== "finished" && status !== "not_joined"),
  };
}

// ---------------------------------------------------------------- live wall

export type TileSize = "s" | "m" | "l";
/** Minimum tile width for each wall size (the grid fills the width with as many as fit). */
export const TILE_MIN_WIDTH: Record<TileSize, number> = { s: 280, m: 380, l: 560 };
export const parseTileSize = (value: string | null | undefined): TileSize => value === "s" || value === "l" ? value : "m";
