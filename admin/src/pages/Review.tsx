import React from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
type Finding = { id: string; sessionId: string; label: string; status: string; actorId?: string };
export function Review() {
  const findings = useResource<{ items: Finding[] }>(() => api("/api/v1/findings"));
  const [query, setQuery] = React.useState("");
  const items = (findings.data?.items || []).filter((f) => (f.label + " " + f.status).toLowerCase().includes(query.toLowerCase()));
  return <main><PageHeader eyebrow="HUMAN REVIEW" title="Evidence review" description="Read each observation in context. A signal is a reason to review, never a verdict." actions={<button disabled={findings.loading} onClick={findings.retry}><Icon name="refresh" size={16}/>Refresh</button>}/>
    <div className="review-principle"><Icon name="shield" size={22}/><div><strong>Every finding starts as provisional.</strong><p>Review the session timeline and supporting evidence before drawing a conclusion. Independent reviewers and appeals protect fair outcomes.</p></div></div>
    <section className="panel"><div className="list-toolbar"><h2>Findings <span className="count">{findings.data?.items.length ?? "—"}</span></h2><div className="list-search"><Icon name="search" size={16}/><input aria-label="Search findings" placeholder="Search findings" value={query} onChange={(e) => setQuery(e.target.value)}/></div></div><ErrorNotice error={findings.error} retry={findings.retry}/>
      {findings.loading ? <Loading label="Loading findings…"/> : items.length ? <div className="finding-list">{items.map((f) => <article className="finding-row" key={f.id}><span className="record-icon"><Icon name="review"/></span><div><Link className="finding-label" to={`/sessions/${f.sessionId}`}>{f.label}</Link><p className="mono muted">Finding {f.id.slice(0, 8)}</p></div><Status value={f.status}/><Link className="icon-link" aria-label="Review session evidence" to={`/sessions/${f.sessionId}`}><Icon name="arrow"/></Link></article>)}</div> : !findings.error && <EmptyState icon="review" title={query ? "No matching findings" : "No findings to review"} description={query ? "Try a different search to find an observation." : "When an authorized reviewer adds a finding to a session, it will appear here."}/>}
    </section></main>;
}
