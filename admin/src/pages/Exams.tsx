import React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { useUnsavedChanges } from "../unsaved";
import { ExamsContext, loadAllExams, type Exam } from "../exams";
import { SECURE_DEFAULT_POLICY } from "../exam-defaults";
import { plural } from "../labels";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, SquareIcon, Status, useResource } from "../components/ui";

export function Exams() {
  const auth = useAuth();
  const shared = React.useContext(ExamsContext);
  const exams = useResource<{ items: Exam[] }>(async () => ({ items: await loadAllExams() }));
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = React.useState(""); const [filter, setFilter] = React.useState("all");
  const [creating, setCreating] = React.useState(params.get("create") === "1" && auth.can("exam.write"));
  const [busy, setBusy] = React.useState(false); const [discard, setDiscard] = React.useState(false);
  const [code, setCode] = React.useState(""); const [title, setTitle] = React.useState("");
  const [error, setError] = React.useState<unknown>(null);
  useUnsavedChanges(creating && !!(code || title));
  React.useEffect(() => { if (params.has("create")) { params.delete("create"); setParams(params, { replace: true }); } }, []);
  const all = exams.data?.items || [];
  const items = all.filter((e) => (filter === "all" || e.status.toLowerCase() === filter) && (e.code + " " + e.title).toLowerCase().includes(query.toLowerCase()));
  function closeForm() { setCreating(false); setCode(""); setTitle(""); setDiscard(false); setError(null); }
  async function create(event: React.FormEvent) {
    event.preventDefault(); if (busy) return; setBusy(true); setError(null);
    try { await api("/api/v1/exams", { method: "POST", body: JSON.stringify({ code: code.trim(), title: title.trim(), policy: { ...SECURE_DEFAULT_POLICY } }) }); closeForm(); exams.retry(); shared.reload(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  }
  const count = (status: string) => all.filter((e) => e.status.toLowerCase() === status).length;
  return <main>
    <PageHeader title="Exams" description="Prepare exams, add candidates and open enrollment when the policy is ready."
      actions={auth.can("exam.write") && <button className="button-primary" onClick={() => { setCreating(true); setError(null); }}><Icon name="plus" size={16}/>New exam</button>}/>
    <div className="overview-strip">
      <div><span className="overview-label">All exams</span><strong>{exams.loading ? "—" : all.length}</strong></div>
      <div><span className="overview-label">Open for enrollment</span><strong>{exams.loading ? "—" : count("open")}</strong></div>
      <div><span className="overview-label">Drafts</span><strong>{exams.loading ? "—" : count("draft")}</strong></div>
    </div>
    {creating && <section className="panel composer create-panel" aria-labelledby="create-exam-title">
      <div className="panel-heading"><h2 id="create-exam-title">New exam</h2><button className="icon-button" aria-label="Close new exam form" disabled={busy} onClick={() => code || title ? setDiscard(true) : closeForm()}><Icon name="close"/></button></div>
      <ErrorNotice error={error}/>
      <form onSubmit={create} className="create-form">
        <label>Exam code<input autoFocus required maxLength={64} value={code} placeholder="e.g. CS101-FINAL" onChange={(e) => setCode(e.target.value)}/></label>
        <label>Exam title<input required maxLength={200} value={title} placeholder="e.g. Introduction to computer science" onChange={(e) => setTitle(e.target.value)}/></label>
        <button className="button-primary" disabled={busy || !code.trim() || !title.trim()}>{busy ? "Creating…" : "Create exam"}</button>
      </form>
      <p className="field-help">Starts as a draft with camera, screen and phone evidence on, the audio beacon, the Windows laptop lock, and the full checks before the exam. Review the roster and policy before opening enrollment.</p>
    </section>}
    <section className="panel">
      <div className="list-toolbar">
        <div className="tabs" role="group" aria-label="Filter exams">{["all", "draft", "open"].map((v) => <button key={v} className={filter === v ? "tab active" : "tab"} aria-pressed={filter === v} onClick={() => setFilter(v)}>{v === "all" ? "All" : v === "draft" ? "Drafts" : "Open"}</button>)}</div>
        <div className="list-search"><Icon name="search" size={15}/><input aria-label="Search exams" value={query} placeholder="Search exams" onChange={(e) => setQuery(e.target.value)}/></div>
        <button className="icon-button" aria-label="Refresh exams" disabled={exams.loading} onClick={exams.retry}><Icon name="refresh" size={16}/></button>
      </div>
      <ErrorNotice error={exams.error} retry={exams.retry}/>
      {exams.loading ? <Loading label="Loading exams…"/> : !exams.error && (items.length ? <div className="table-scroll"><table>
        <thead><tr><th>Exam</th><th>Code</th><th>Status</th><th>Policy</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{items.map((e) => <tr key={e.id}>
          <td><Link className="record-title" to={e.status.toUpperCase() === "OPEN" ? `/exams/${e.id}` : `/exams/${e.id}/setup`}><SquareIcon seed={e.id} label={e.title}/><span className="record-title-text" title={e.title}>{e.title}</span></Link></td>
          <td className="mono nowrap">{e.code}</td><td className="nowrap"><Status value={e.status}/></td><td className="muted nowrap">Version {e.version}</td>
          <td><span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)" }}>{auth.can("results.mark") && e.status.toUpperCase() !== "DRAFT" && <Link className="button-small button" to={`/exams/${e.id}/results`}>Results</Link>}<Link className="icon-link" aria-label={`Open ${e.title}`} to={`/exams/${e.id}`}><Icon name="arrow" size={16}/></Link></span></td>
        </tr>)}</tbody></table></div>
        : <EmptyState large title={all.length ? "No matching exams" : "No exams yet"} description={all.length ? "Try a different search or filter." : "Create an exam, add your candidates and review the observation policy before you begin."}
          action={all.length ? <button onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button> : auth.can("exam.write") && <button onClick={() => setCreating(true)}><Icon name="plus" size={16}/>New exam</button>}/>)}
      <div className="panel-footer"><span>{exams.loading ? "Loading…" : plural(items.length, "exam")}</span><span>Only your institution's exams are shown</span></div>
    </section>
    {discard && <ConfirmDialog title="Discard this exam?" description="The code and title you entered haven't been saved." confirmLabel="Discard" danger onConfirm={closeForm} onCancel={() => setDiscard(false)}/>}
  </main>;
}
