/** Console redesign (2026-11): navigation, exam workspace tabs, old addresses, the Live tab's panel and rail. */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { bulkTargets, candidatePanelPath, candidateRecordPath, defaultTab, legacyRedirect, parseTileSize, primaryAction, settingsPages, setupSteps,
  TILE_MIN_WIDTH, visibleNavigation, workspaceTabs } from "./navigation.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const role = (...permissions: string[]) => (permission: string) => permissions.includes(permission);
const ADMIN = role("exam.read", "exam.write", "exam.end", "roster.import", "session.read", "session.command", "session.live_view", "session.warn", "results.mark", "privacy.read", "queue.handle");
const INVIGILATOR = role("exam.read", "session.read", "session.live_view", "session.warn", "queue.handle");
const REVIEWER = role("exam.read", "session.read", "review.annotate", "results.mark");

test("the sidebar is Exams, Review (reviewers) and Settings (administrators) only", () => {
  assert.deepEqual(visibleNavigation(ADMIN).map((item) => item.label), ["Exams", "Settings"]);
  assert.deepEqual(visibleNavigation(INVIGILATOR).map((item) => item.label), ["Exams"]);
  assert.deepEqual(visibleNavigation(REVIEWER).map((item) => item.label), ["Exams", "Review"]);
  assert.deepEqual(visibleNavigation(role("platform.ops")).map((item) => item.label), ["Settings"]);
  assert.deepEqual(settingsPages(ADMIN).map((page) => page.id), ["privacy", "staff"]);
  assert.deepEqual(settingsPages(role("platform.ops")).map((page) => page.id), ["platform"]);
  const shell = read("./main.tsx");
  assert.doesNotMatch(shell, /Active exams/, "no duplicate list of exams in the sidebar");
  assert.doesNotMatch(shell, /pages\/Home"/, "no Home page with duplicate lists: the landing page is the Exams list");
});

test("an exam's tabs follow the roles on that exam, and /exams/:id opens what matters for its state", () => {
  assert.deepEqual(workspaceTabs(ADMIN).map((tab) => tab.id), ["setup", "candidates", "live", "flags", "results"]);
  assert.deepEqual(workspaceTabs(INVIGILATOR).map((tab) => tab.id), ["setup", "candidates", "live", "flags"]);
  assert.deepEqual(workspaceTabs(REVIEWER).map((tab) => tab.id), ["setup", "candidates", "results"]);
  assert.deepEqual(workspaceTabs(ADMIN, "DRAFT").map((tab) => tab.id), ["setup", "candidates"], "a draft has no one live, no flags, no results");
  assert.deepEqual(workspaceTabs(ADMIN, "CLOSED").map((tab) => tab.id), ["setup", "candidates", "flags", "results"]);
  assert.equal(defaultTab("DRAFT", ADMIN), "setup");
  assert.equal(defaultTab("OPEN", ADMIN), "live");
  assert.equal(defaultTab("OPEN", REVIEWER), "candidates", "no live view: the candidates");
  assert.equal(defaultTab("CLOSED", ADMIN), "results");
  assert.equal(defaultTab("CLOSED", INVIGILATOR), "candidates");
});

test("every old address redirects into the new structure, keeping its query and hash", () => {
  assert.equal(legacyRedirect("/home"), "/exams");
  assert.equal(legacyRedirect("/live"), "/exams?status=open");
  assert.equal(legacyRedirect("/appeals"), "/review/appeals");
  assert.equal(legacyRedirect("/platform"), "/settings/platform");
  assert.equal(legacyRedirect("/exams/e1/queue", "", "#item-42"), "/exams/e1/flags#item-42", "a queue link still selects its item");
  assert.equal(legacyRedirect("/exams/e1/checks"), "/exams/e1/flags?view=checks");
  assert.equal(legacyRedirect("/exams/e1/assessment", "?x=1"), "/exams/e1/setup?x=1&step=paper");
  assert.equal(legacyRedirect("/exams/e1/live"), null, "current addresses stay");
  assert.equal(legacyRedirect("/settings/privacy"), null, "Privacy keeps its address under Settings");
  assert.equal(candidateRecordPath("e1", "s1"), "/exams/e1/candidates/s1");
  assert.equal(candidatePanelPath("e1", "s 1"), "/exams/e1/live?candidate=s%201");
  const shell = read("./main.tsx");
  for (const path of ["/home", "/live", "/appeals", "/platform"]) assert.ok(shell.includes(`"${path}"`), path);
  assert.match(shell, /path="\/sessions\/:id" element=\{<Guard perm="session\.read"><SessionRedirect\/>/);
  const workspace = read("./pages/ExamWorkspace.tsx");
  assert.match(workspace, /\["queue", "checks", "assessment"\]\.map/);
  assert.match(workspace, /<Route index element=\{<Navigate to=\{`\$\{base\}\/\$\{index\}/, "a bare /exams/:id opens the default tab");
  assert.match(workspace, /candidateRecordPath\(session\.data\.session\.examId, id\)/, "/sessions/:id opens the record in its exam");
});

test("the workspace header has one primary action matching the exam's state", () => {
  assert.deepEqual(primaryAction("DRAFT", { ready: 0, in_exam: 0 }, ADMIN), { kind: "open", label: "Open enrollment", tone: "primary" });
  assert.equal(primaryAction("DRAFT", { ready: 0, in_exam: 0 }, INVIGILATOR), null);
  assert.equal(primaryAction("OPEN", { ready: 3, in_exam: 0 }, ADMIN)?.label, "Start 3 ready candidates");
  assert.equal(primaryAction("OPEN", { ready: 1, in_exam: 0 }, ADMIN)?.label, "Start 1 ready candidate");
  assert.deepEqual(primaryAction("OPEN", { ready: 0, in_exam: 4 }, ADMIN), { kind: "end", label: "End exam", tone: "danger" });
  assert.equal(primaryAction("OPEN", { ready: 2, in_exam: 0 }, INVIGILATOR), null, "no start or end rights, no button");
  assert.equal(primaryAction("CLOSED", { ready: 0, in_exam: 0 }, REVIEWER)?.kind, "results");
});

test("setup steps say what is missing", () => {
  const draft = setupSteps({ status: "DRAFT", question_paper: false, question_count: 0, roster: 4, sign_in_issued: 1, policy_locked: false });
  assert.deepEqual(draft.map((step) => step.id), ["paper", "candidates", "rules", "open"]);
  assert.equal(draft[0].missing, "No questions yet.");
  assert.equal(draft[1].missing, "3 without sign-in details.");
  assert.equal(draft[3].done, false);
  const open = setupSteps({ status: "OPEN", question_paper: true, question_count: 5, roster: 2, sign_in_issued: null, policy_locked: true });
  assert.ok(open.every((step) => step.done), "sign-in counts unknown to this role do not block");
  assert.equal(setupSteps({ status: "DRAFT", question_paper: true, question_count: 1, roster: 0, sign_in_issued: 0, policy_locked: false })[1].missing, "No candidates on the roster.");
  const setup = read("./pages/ExamSetup.tsx");
  assert.doesNotMatch(setup, /Not available yet/, "rules that do not work are not offered");
  for (const hidden of ["microphone:", "keystrokes:", "network_monitor:"]) assert.ok(!setup.includes(hidden), hidden);
  assert.match(setup, /<AssessmentSetup\/>/, "step 1 wraps the existing paper editor");
});

test("bulk actions apply to the selected candidates they fit", () => {
  const rows = [{ session_id: "a", status: "ready" as const }, { session_id: "b", status: "interrupted" as const }, { session_id: null, status: "not_joined" as const },
    { session_id: "d", status: "finished" as const }, { session_id: "e", status: "in_exam" as const }];
  assert.deepEqual(bulkTargets(rows), { start: ["a"], resume: ["b"], message: ["a", "b", "e"] });
  assert.match(read("./pages/Candidates.tsx"), /\/commands\/bulk/, "the existing bulk API");
});

test("the Live tab: one status bar, tile sizes, alerts in a rail (no toast over the wall), a linkable panel that Esc closes", () => {
  assert.equal(parseTileSize("l"), "l");
  assert.equal(parseTileSize("huge"), "m");
  assert.ok(TILE_MIN_WIDTH.s < TILE_MIN_WIDTH.m && TILE_MIN_WIDTH.m < TILE_MIN_WIDTH.l);
  const wall = read("./components/ProctorWall.tsx");
  assert.doesNotMatch(wall, /wall-popup/, "no alert toast covers the wall");
  assert.match(wall, /className="wall-statusbar"/);
  assert.match(wall, /id="wall-alerts" className="wall-side wall-rail"/);
  assert.match(wall, /Needs attention only/);
  const live = read("./pages/CommandCenter.tsx");
  assert.match(live, /params\.get\("candidate"\)/, "?candidate=<id> opens the panel");
  assert.match(live, /<CandidatePanel/);
  const panel = read("./components/CandidatePanel.tsx");
  assert.match(panel, /event\.key !== "Escape"/);
  assert.match(panel, /Open full record/);
  assert.doesNotMatch(read("./components/StudentDrawer.tsx"), /disabled=\{!!busy \|\| terminal/, "actions that do not apply are hidden or explained, not disabled");
  const css = read("./components/proctor-desk.css");
  assert.match(css, /grid-template-columns: repeat\(auto-fill, minmax\(min\(100%, var\(--tile-min/);
});
