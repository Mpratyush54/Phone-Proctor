import React from "react";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth";
import { ExamsContext } from "../exams";
import { EmptyState, ErrorNotice, Icon, Loading, Status, TopbarActions, TopbarCrumb, useResource } from "../components/ui";
import { CloseExam } from "../components/CloseExam";
import { StudentDrawer } from "../components/StudentDrawer";
import { candidateRecordPath, defaultTab, legacyRedirect, primaryAction, workspaceTabs, type TabId, type WorkspaceCounts } from "../navigation";
import { ALARM_MARKERS } from "../attention";
import { ExamSetup } from "./ExamSetup";
import { Candidates } from "./Candidates";
import { CommandCenter } from "./CommandCenter";
import { Queue } from "./Queue";
import { Results } from "./Results";
import "./workspace.css";

export type Workspace = {
  exam: { id: string; code: string; title: string; status: string; version: number; closed_at: number | null; has_question_paper: boolean; question_count: number;
    duration_minutes: number | null; policy: { version: number; immutable: boolean; rules: Record<string, boolean> } };
  my_permissions: string[];
  counts: WorkspaceCounts;
  alarms: (keyof typeof ALARM_MARKERS)[];
  setup: { question_paper: boolean; roster: number; sign_in_issued: number | null; staff_assigned: number; policy_locked: boolean };
  server_time: number;
};

type WorkspaceState = { examId: string; data: Workspace | null; can: (permission: string) => boolean; reload: () => void };
export const WorkspaceContext = React.createContext<WorkspaceState>({ examId: "", data: null, can: () => false, reload: () => undefined });
export const useWorkspace = () => React.useContext(WorkspaceContext);

/** Addresses from the earlier console (/home, /live, /appeals, /platform, /exams/:id/queue|checks|assessment). */
export function LegacyRedirect() {
  const location = useLocation();
  const to = legacyRedirect(location.pathname, location.search, location.hash);
  return to ? <Navigate to={to} replace/> : <main><EmptyState large title="Page not found" description="This address doesn't match a page in your workspace." action={<Link className="button" to="/exams">Go to Exams</Link>}/></main>;
}

/** /sessions/:id: the candidate's full record now lives in their exam's workspace. */
export function SessionRedirect() {
  const { id = "" } = useParams();
  const { hash } = useLocation();
  const session = useResource<{ session: { examId: string } }>(() => api(`/api/v1/sessions/${id}`), [id]);
  if (session.data) return <Navigate to={candidateRecordPath(session.data.session.examId, id) + hash} replace/>;
  return <main>{session.loading ? <Loading label="Opening the candidate…"/> : <><ErrorNotice error={session.error} retry={session.retry}/>
    <EmptyState large title="Candidate not found" description="The link may be out of date, or the candidate belongs to an exam you are not assigned to." action={<Link className="button" to="/exams">Go to Exams</Link>}/></>}</main>;
}

function TabCount({ value, tone }: { value?: number | null; tone?: "attention" }) {
  return value ? <span className={`count ${tone === "attention" ? "is-attention" : ""}`}>{value}</span> : null;
}

/**
 * One exam: a compact header (name, code, status, one primary action) in the top bar, tabs that
 * are routes, and the tab filling the rest of the screen.
 */
export function ExamWorkspace() {
  const { id = "" } = useParams();
  const auth = useAuth(); const navigate = useNavigate(); const location = useLocation();
  const shared = React.useContext(ExamsContext);
  const workspace = useResource<Workspace>(() => api(`/api/v1/exams/${id}/workspace`), [id]);
  React.useEffect(() => { const timer = setInterval(workspace.refresh, 10_000); return () => clearInterval(timer); }, [id]);
  const data = workspace.data;
  const can = React.useCallback((permission: string) => data ? data.my_permissions.includes(permission) : auth.can(permission), [data, auth]);
  const [ending, setEnding] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const reload = React.useCallback(() => { workspace.refresh(); shared.reload(); }, [workspace.refresh, shared.reload]);
  const value = React.useMemo(() => ({ examId: id, data, can, reload }), [id, data, can, reload]);

  if (workspace.error instanceof ApiError && (workspace.error.status === 404 || workspace.error.status === 403) && !data) return <main>
    <EmptyState large icon="exams" title="This exam isn't available" description="The link may be out of date, or the exam belongs to another workspace or to exams you are not assigned to."
      action={<Link className="button" to="/exams">Back to Exams</Link>}/></main>;
  if (!data) return <main>{workspace.loading ? <Loading label="Opening the exam…"/> : <ErrorNotice error={workspace.error} retry={workspace.retry}/>}</main>;

  const status = data.exam.status;
  const tabs = workspaceTabs(can, status);
  const here = location.pathname.split("/")[3] ?? "";
  const proposed = primaryAction(status, data.counts, can);
  // The header's action is not repeated where the page itself is that action (Results on the Results tab).
  const action = proposed?.kind === "results" && here === "results" ? null : proposed;
  const counts = data.counts;
  const base = `/exams/${id}`;
  function runAction() {
    if (!action) return;
    if (action.kind === "open") navigate(`${base}/setup?step=open`);
    else if (action.kind === "start") navigate(`${base}/live?start=1`);
    else if (action.kind === "results") navigate(`${base}/results`);
    else setEnding(true);
  }
  const tabCount = (tab: TabId) => tab === "candidates" ? <TabCount value={counts.roster}/>
    : tab === "live" ? <TabCount value={counts.in_exam}/>
    : tab === "flags" ? <TabCount value={(counts.flags_waiting ?? 0) + counts.checks_review} tone="attention"/>
    : null;
  const index = defaultTab(status, can);
  return <WorkspaceContext.Provider value={value}>
    <TopbarCrumb><Link to={base} className="workspace-title" title={data.exam.title}>{data.exam.title}</Link><span className="workspace-code mono">{data.exam.code}</span><Status value={status}/>
      {data.alarms.map((kind) => <span key={kind} className={kind === "behind" ? "status status-warning" : "status status-bad"} title={ALARM_MARKERS[kind].title}><Icon name="alert" size={12}/>{ALARM_MARKERS[kind].label}</span>)}</TopbarCrumb>
    {action && <TopbarActions><button className={action.tone === "danger" ? "button-danger-quiet" : "button-primary"} onClick={runAction} data-testid="workspace-primary">{action.label}</button></TopbarActions>}
    <nav className="workspace-tabs" aria-label="Exam sections">
      {tabs.map((tab) => <NavLink key={tab.id} to={`${base}/${tab.id}`} className={({ isActive }) => `workspace-tab ${isActive ? "active" : ""}`}>{tab.label}{tabCount(tab.id)}</NavLink>)}
    </nav>
    {notice && <div className="notice notice-success workspace-notice" role="status"><Icon name="check"/><span>{notice}</span><button className="icon-button" aria-label="Dismiss" onClick={() => setNotice("")}><Icon name="close" size={14}/></button></div>}
    <div className="workspace-tab-content" key={here}>
      <Routes>
        <Route index element={<Navigate to={`${base}/${index}${location.search}${location.hash}`} replace/>}/>
        <Route path="setup" element={<ExamSetup/>}/>
        <Route path="candidates" element={can("session.read") ? <Candidates/> : <NoAccess/>}/>
        <Route path="candidates/:sid" element={can("session.read") ? <StudentDrawer/> : <NoAccess/>}/>
        <Route path="live" element={can("session.live_view") ? <CommandCenter/> : <NoAccess/>}/>
        <Route path="flags" element={can("session.live_view") ? <Queue/> : <NoAccess/>}/>
        <Route path="results" element={can("results.mark") ? <Results embedded/> : <NoAccess/>}/>
        {["queue", "checks", "assessment"].map((path) => <Route key={path} path={path} element={<LegacyRedirect/>}/>)}
        <Route path="*" element={<main><EmptyState large title="Page not found" description="This exam has no page at this address." action={<Link className="button" to={base}>Back to the exam</Link>}/></main>}/>
      </Routes>
    </div>
    {ending && <CloseExam examId={id} title={data.exam.title} dialogOnly onCancel={() => setEnding(false)} onClosed={(message) => { setEnding(false); setNotice(message); reload(); }}/>}
  </WorkspaceContext.Provider>;
}

function NoAccess() {
  return <main><EmptyState large icon="lock" title="Not part of your role on this exam" description="Ask an exam administrator to change your role on this exam."/></main>;
}
