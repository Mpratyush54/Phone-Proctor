import React from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { useUnsavedChanges } from "../unsaved";
import { ExamsContext } from "../exams";
import { SECURE_DEFAULT_POLICY } from "../exam-defaults";
import { plural } from "../labels";
import { ALARM_MARKERS } from "../attention";
import { loadExamRows, sortExams, totalWaiting, type ExamRow } from "../exam-list";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, SquareIcon, Status, useResource } from "../components/ui";

const FILTERS = [["all", "All"], ["open", "Open"], ["draft", "Drafts"], ["closed", "Closed"]] as const;

function when(row: ExamRow) {
  if (row.closed_at) return `Closed ${new Date(row.closed_at).toLocaleDateString()}`;
  return row.duration_minutes ? `${row.duration_minutes} min paper` : "No paper";
}

/** The Exams list: one table of every exam, the landing page after sign-in. A row opens the exam's workspace. */
export function Exams() {
  const auth = useAuth(); const navigate = useNavigate();
  const shared = React.useContext(ExamsContext);
  const exams = useResource<ExamRow[]>(() => loadExamRows((cursor) => api(`/api/v1/console/exams?cursor=${cursor}`)));
  React.useEffect(() => { const timer = setInterval(exams.refresh, 15_000); return () => clearInterval(timer); }, []);
  const [params, setParams] = useSearchParams();
  const filter = (params.get("status") ?? "all").toLowerCase();
  const [query, setQuery] = React.useState("");
  const [creating, setCreating] = React.useState(params.get("create") === "1" && auth.can("exam.write"));
  const [busy, setBusy] = React.useState(false); const [discard, setDiscard] = React.useState(false);
  const [code, setCode] = React.useState(""); const [title, setTitle] = React.useState("");
  const [error, setError] = React.useState<unknown>(null);
  useUnsavedChanges(creating && !!(code || title));
  React.useEffect(() => { if (params.has("create")) { params.delete("create"); setParams(params, { replace: true }); } }, []);
  const all = exams.data ?? [];
  const items = sortExams(all.filter((e) => (filter === "all" || e.status.toLowerCase() === filter) && (e.code + " " + e.title).toLowerCase().includes(query.toLowerCase())));
  const setFilter = (value: string) => { const next = new URLSearchParams(params); if (value === "all") next.delete("status"); else next.set("status", value); setParams(next, { replace: true }); };
  function closeForm() { setCreating(false); setCode(""); setTitle(""); setDiscard(false); setError(null); }
  async function create(event: React.FormEvent) {
    event.preventDefault(); if (busy) return; setBusy(true); setError(null);
    try {
      const exam = await api("/api/v1/exams", { method: "POST", body: JSON.stringify({ code: code.trim(), title: title.trim(), policy: { ...SECURE_DEFAULT_POLICY } }) });
      closeForm(); shared.reload(); navigate(`/exams/${exam.id}/setup`);
    }
    catch (e) { setError(e); } finally { setBusy(false); }
  }
  const count = (status: string) => all.filter((e) => e.status.toLowerCase() === status).length;
  // Needs attention across every exam in the list: the flags waiting of each (attention.ts definition, counted by the server).
  const attention = totalWaiting(all);
  return <main className="exams-page">
    <PageHeader title="Exams" actions={auth.can("exam.write") && <button className="button-primary" onClick={() => { setCreating(true); setError(null); }}><Icon name="plus" size={16}/>New exam</button>}/>
    {creating && <section className="panel composer create-panel" aria-labelledby="create-exam-title">
      <div className="panel-heading"><h2 id="create-exam-title">New exam</h2><button className="icon-button" aria-label="Close new exam form" disabled={busy} onClick={() => code || title ? setDiscard(true) : closeForm()}><Icon name="close"/></button></div>
      <ErrorNotice error={error}/>
      <form onSubmit={create} className="create-form">
        <label>Exam code<input autoFocus required maxLength={64} value={code} placeholder="e.g. CS101-FINAL" onChange={(e) => setCode(e.target.value)}/></label>
        <label>Exam title<input required maxLength={200} value={title} placeholder="e.g. Introduction to computer science" onChange={(e) => setTitle(e.target.value)}/></label>
        <button className="button-primary" disabled={busy || !code.trim() || !title.trim()}>{busy ? "Creating…" : "Create exam"}</button>
      </form>
      <p className="field-help">Starts as a draft with camera, screen and phone evidence on, the audio beacon, the Windows laptop lock, and the full checks before the exam. Setup then walks you through the question paper, candidates, rules and opening enrollment.</p>
    </section>}
    <section className="panel">
      <div className="list-toolbar">
        <div className="filter-chips" role="group" aria-label="Filter exams">{FILTERS.map(([value, label]) => <button key={value} className={`filter-chip ${filter === value ? "active" : ""}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>
          {label}<span className="count">{exams.loading ? "—" : value === "all" ? all.length : count(value)}</span></button>)}</div>
        {attention > 0 && <span className="status status-warning" title="Flags waiting across your open exams"><span aria-hidden="true"/>{plural(attention, "flag")} waiting</span>}
        <div className="list-search"><Icon name="search" size={15}/><input aria-label="Search exams" value={query} placeholder="Search exams" onChange={(e) => setQuery(e.target.value)}/></div>
        <button className="icon-button" aria-label="Refresh exams" disabled={exams.loading} onClick={exams.retry}><Icon name="refresh" size={16}/></button>
      </div>
      <ErrorNotice error={exams.error} retry={exams.retry}/>
      {exams.loading && !exams.data ? <Loading label="Loading exams…"/> : !exams.error && (items.length ? <div className="table-scroll"><table className="exams-table">
        <thead><tr><th>Exam</th><th>Status</th><th className="num">Candidates</th><th className="num">In exam</th><th className="num">Flags waiting</th><th>Paper / closed</th></tr></thead>
        <tbody>{items.map((e) => <tr key={e.id} className="is-clickable" onClick={(event) => { if (!(event.target as Element).closest("a, button")) navigate(`/exams/${e.id}`); }}>
          <td><Link className="record-title" to={`/exams/${e.id}`}><SquareIcon seed={e.id} label={e.title}/><span className="cell-stack"><span className="record-title-text" title={e.title}>{e.title}</span><small className="mono">{e.code}</small></span></Link></td>
          <td className="nowrap"><Status value={e.status}/>{e.alarms.map((kind) => <span key={kind} className={kind === "behind" ? "status status-warning" : "status status-bad"} title={ALARM_MARKERS[kind].title}><Icon name="alert" size={12}/>{ALARM_MARKERS[kind].label}</span>)}</td>
          <td className="num nowrap">{e.status.toUpperCase() === "DRAFT" ? e.candidates.total : `${e.candidates.joined} of ${e.candidates.total} joined`}</td>
          <td className="num">{e.candidates.in_exam || <span className="muted">0</span>}</td>
          <td className="num">{e.flags_waiting == null ? <span className="muted">—</span> : e.flags_waiting ? <Link className="status status-warning" to={`/exams/${e.id}/flags`} aria-label={`${e.title}: ${plural(e.flags_waiting, "flag")} waiting`}><span aria-hidden="true"/>{e.flags_waiting}</Link> : <span className="muted">0</span>}</td>
          <td className="muted nowrap">{when(e)}</td>
        </tr>)}</tbody></table></div>
        : <EmptyState large title={all.length ? "No matching exams" : "No exams yet"} description={all.length ? "Try a different search or filter." : "Create an exam. Setup walks you through the question paper, candidates and rules."}
          action={all.length ? <button onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button> : auth.can("exam.write") && <button onClick={() => setCreating(true)}><Icon name="plus" size={16}/>New exam</button>}/>)}
      <div className="panel-footer"><span>{exams.loading && !exams.data ? "Loading…" : plural(items.length, "exam")}</span><span>Only your institution's exams you are assigned to are shown</span></div>
    </section>
    {discard && <ConfirmDialog title="Discard this exam?" description="The code and title you entered haven't been saved." confirmLabel="Discard" danger onConfirm={closeForm} onCancel={() => setDiscard(false)}/>}
  </main>;
}
