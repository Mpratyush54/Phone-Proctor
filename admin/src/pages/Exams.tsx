import React from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { useUnsavedChanges } from "../unsaved";
import { EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
type Exam = { id: string; code: string; title: string; status: string; version: number };
export function Exams() {
  const auth = useAuth();
  const exams = useResource<{ items: Exam[] }>(async () => {
    const items: Exam[] = []; let cursor = 0;
    while (true) { const page = await api("/api/v1/exams?cursor=" + cursor); items.push(...page.items); if (page.items.length < 50 || page.next_cursor <= cursor) break; cursor = page.next_cursor; }
    return { items };
  });
  const [query, setQuery] = React.useState(""); const [filter, setFilter] = React.useState("all");
  const [creating, setCreating] = React.useState(false); const [busy, setBusy] = React.useState(false);
  const [code, setCode] = React.useState(""); const [title, setTitle] = React.useState("");
  const [error, setError] = React.useState<unknown>(null);
  useUnsavedChanges(creating && !!(code || title));
  const all = exams.data?.items || [];
  const items = all.filter((e) => (filter === "all" || e.status.toLowerCase() === filter) && (e.code + " " + e.title).toLowerCase().includes(query.toLowerCase()));
  async function create(event: React.FormEvent) {
    event.preventDefault(); if (busy) return; setBusy(true); setError(null);
    try { await api("/api/v1/exams", { method: "POST", body: JSON.stringify({ code: code.trim(), title: title.trim(), policy: { camera: true, screen: true, phone_evidence: false } }) }); setCreating(false); setCode(""); setTitle(""); exams.retry(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  }
  return <main><PageHeader eyebrow="EXAM OPERATIONS" title="Your exams" description="Prepare your next session. Keep every candidate in view." actions={auth.can("exam.write") && <button className="button-primary" onClick={() => { setCreating(true); setError(null); }}><Icon name="plus"/>Create exam</button>}/>
    <div className="overview-strip"><div><span className="overview-label">All exams</span><strong>{exams.loading ? "—" : all.length}</strong></div><div><span className="overview-label">Open for enrollment</span><strong>{exams.loading ? "—" : all.filter((e) => e.status.toLowerCase() === "open").length}</strong></div><div><span className="overview-label">In preparation</span><strong>{exams.loading ? "—" : all.filter((e) => e.status.toLowerCase() === "draft").length}</strong></div><div className="overview-note"><Icon name="shield"/><p>Decisions stay with people.<br/><span>Every exam begins with a clear policy.</span></p></div></div>
    {creating && <section className="panel create-panel"><div className="panel-heading"><h2>Create an exam</h2><button className="icon-button" aria-label="Close exam form" disabled={busy} onClick={() => { if (!(code || title) || window.confirm("Discard this unsaved exam?")) { setCreating(false); setCode(""); setTitle(""); } }}><Icon name="close"/></button></div><ErrorNotice error={error}/><form onSubmit={create} className="create-form"><label>Exam code<input autoFocus required maxLength={64} value={code} placeholder="e.g. CS101-FINAL" onChange={(e) => setCode(e.target.value)}/></label><label>Exam title<input required maxLength={200} value={title} placeholder="e.g. Introduction to computer science" onChange={(e) => setTitle(e.target.value)}/></label><button className="button-primary" disabled={busy || !code.trim() || !title.trim()}>{busy ? "Creating…" : "Create exam"}</button></form><p className="field-help">Creates a draft with camera observation enabled. Phone evidence requires explicit opt-in. Review the roster and policy before opening enrollment.</p></section>}
    <section className="panel exams-panel"><div className="list-toolbar"><div className="tabs" aria-label="Filter exams">{["all", "draft", "open"].map((v) => <button key={v} className={filter === v ? "tab active" : "tab"} aria-pressed={filter === v} onClick={() => setFilter(v)}>{v === "all" ? "All exams" : v === "draft" ? "Drafts" : "Open"}</button>)}</div><div className="list-search"><Icon name="search" size={16}/><input aria-label="Search exams" value={query} placeholder="Search exams" onChange={(e) => setQuery(e.target.value)}/></div><button className="icon-button" aria-label="Refresh exams" disabled={exams.loading} onClick={exams.retry}><Icon name="refresh" size={16}/></button></div>
      <ErrorNotice error={exams.error} retry={exams.retry}/>
      {exams.loading ? <Loading label="Loading your exams…"/> : !exams.error && (items.length ? <div className="table-scroll"><table><thead><tr><th>Exam</th><th>Code</th><th>Status</th><th>Policy</th><th><span className="sr-only">Open exam</span></th></tr></thead><tbody>{items.map((e) => <tr key={e.id}><td><Link className="record-title" to={`/exams/${e.id}`}><span className="record-icon"><Icon name="exams"/></span>{e.title}</Link></td><td className="mono">{e.code}</td><td><Status value={e.status}/></td><td className="muted">Version {e.version}</td><td><Link className="icon-link" aria-label={`Open ${e.title}`} to={`/exams/${e.id}`}><Icon name="arrow" size={16}/></Link></td></tr>)}</tbody></table></div> : <EmptyState title={all.length ? "No matching exams" : "Your next exam starts here"} description={all.length ? "Try a different search or filter to find your exam." : "Create an exam, add your candidates, and review the observation policy before you begin."} action={all.length ? <button onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button> : auth.can("exam.write") && <button onClick={() => setCreating(true)}><Icon name="plus"/>Create your first exam</button>}/>)}
      <div className="panel-footer"><span>{exams.loading ? "Loading" : `${items.length} exam${items.length === 1 ? "" : "s"}`}</span><span>Only exams in your institution are shown</span></div>
    </section><p className="workspace-footnote"><Icon name="lock" size={13}/> Your workspace is private to authorized staff.</p>
  </main>;
}
