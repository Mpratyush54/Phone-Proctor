import React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { statusLabel } from "../labels";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, Truncated, useResource } from "../components/ui";
import "../components/exam-tools.css";
import { ExamsContext } from "../exams";
import { examReviewersPath, FINDING_STATUSES, findingMatches, findingsPath, pageRange, pagerState, reviewerChoices, type FindingsPage } from "../findings";
/** `can_*` are the server's answer for the signed-in staff member (exam roles, assignment, authorship). */
export type Finding = { id: string; sessionId: string; label: string; status: string; actorId?: string; candidate_name?: string;
  original_reviewer_id?: string; reviewer_ids?: string[]; decidedBy?: string; decidedAt?: number; decisionNote?: string;
  appealed?: boolean; exam_id?: string; can_assign_reviewers?: boolean; can_decide?: boolean; can_appeal?: boolean };
export type Staff = { user_id: string; name: string; email: string };

export function staffName(staff: Staff[] | undefined, id?: string) {
  if (!id) return "Unassigned";
  return staff?.find((row) => row.user_id === id)?.name || "Staff member " + id.slice(0, 8);
}

function AssignReviewers({ finding, me, onDone }: { finding: Finding; me?: string; onDone: (message: string) => void }) {
  // Only reviewers on this finding's exam, never yourself or whoever recorded the finding.
  const reviewers = useResource<{ items: Staff[] }>(() => finding.exam_id ? api(examReviewersPath(finding.exam_id)) : Promise.resolve({ items: [] }), [finding.exam_id]);
  const staff = reviewerChoices(reviewers.data?.items || [], [me, finding.original_reviewer_id, finding.actorId]);
  const [a, setA] = React.useState(finding.reviewer_ids?.[0] || ""); const [b, setB] = React.useState(finding.reviewer_ids?.[1] || "");
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState<unknown>(null);
  async function save(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await api(`/api/v1/findings/${finding.id}/reviewers`, { method: "POST", body: JSON.stringify({ a, b }) }); onDone("Reviewers assigned. Only they can confirm or clear this finding."); }
    catch (err) { setError(err); } finally { setBusy(false); }
  }
  const options = staff.map((s) => <option key={s.user_id} value={s.user_id}>{s.name} ({s.email})</option>);
  return <form className="form-stack" onSubmit={save}><ErrorNotice error={error}/><ErrorNotice error={reviewers.error} retry={reviewers.retry}/>
    {!reviewers.loading && !staff.length && <p className="field-error">No other reviewer is assigned to this exam. Assign reviewers to the exam first.</p>}
    <label>First reviewer<select required value={a} onChange={(e) => setA(e.target.value)}><option value="">Choose a reviewer</option>{options}</select></label>
    <label>Second reviewer<select required value={b} onChange={(e) => setB(e.target.value)}><option value="">Choose a reviewer</option>{options}</select></label>
    {a && a === b && <p className="field-error">Choose two different reviewers.</p>}
    <button className="button-primary" disabled={busy || !a || !b || a === b}>{busy ? "Saving…" : "Assign reviewers"}</button></form>;
}

export function Review() {
  const auth = useAuth();
  const [params, setParams] = useSearchParams();
  const examId = params.get("exam") || "";
  const status = (FINDING_STATUSES as readonly string[]).includes(params.get("status") || "") ? params.get("status")! : "";
  // Opaque keyset cursor of the current page; earlier pages' cursors are kept for "Previous".
  const cursor = params.get("from") || "";
  const [trail, setTrail] = React.useState<string[]>([]);
  const { exams } = React.useContext(ExamsContext);
  const findings = useResource<FindingsPage<Finding>>(
    () => api(findingsPath({ examId, statuses: status ? [status] : [], cursor })), [examId, status, cursor]);
  function filter(next: { exam?: string; status?: string; from?: string }, keepTrail?: string[]) {
    const merged = { exam: examId, status, from: "", ...next };
    const search = new URLSearchParams();
    if (merged.exam) search.set("exam", merged.exam);
    if (merged.status) search.set("status", merged.status);
    if (merged.from) search.set("from", merged.from);
    setTrail(keepTrail ?? []);
    setParams(search, { replace: true });
  }
  const filtered = !!(examId || status);
  const total = findings.data?.total ?? findings.data?.items.length ?? 0;
  const staff = useResource<{ items: Staff[] }>(() => api("/api/v1/staff?role=reviewer"));
  const [query, setQuery] = React.useState(""); const [open, setOpen] = React.useState<string | null>(null);
  const [decision, setDecision] = React.useState<{ finding: Finding; value: "confirmed" | "cleared" } | null>(null);
  const [note, setNote] = React.useState(""); const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState("");
  const items = (findings.data?.items || []).filter((f) => findingMatches(f, query));
  const pager = pagerState(findings.data, cursor);
  const back = () => filter({ from: trail.at(-1) ?? "" }, trail.slice(0, -1));
  // A later page that is now empty (its last finding was decided) steps back a page (#145).
  const stepBack = pager.stepBack && !findings.loading;
  React.useEffect(() => { if (stepBack) back(); }, [stepBack]);
  const me = auth.staff?.user_id;
  async function decide() {
    if (!decision) return;
    setBusy(true); setError(null);
    try {
      await api(`/api/v1/findings/${decision.finding.id}/decision`, { method: "POST", body: JSON.stringify({ decision: decision.value, note: note.trim() || undefined }) });
      setNotice(decision.value === "confirmed" ? "Finding confirmed and recorded with your name and the time." : "Finding cleared and recorded with your name and the time.");
      setNote(""); setDecision(null); findings.refresh();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return <main><PageHeader title="Review" description="Read each finding in context. A signal is a reason to look closer, never a verdict." actions={<button disabled={findings.loading} onClick={findings.retry}><Icon name="refresh" size={16}/>Refresh</button>}/>
    <div className="review-principle"><Icon name="shield" size={18}/><div><strong>Every finding starts as awaiting review.</strong><p>Assign two independent reviewers. They read the session timeline and evidence, then confirm or clear the finding. Candidates can appeal.</p></div></div>
    <ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    <section className="panel"><div className="list-toolbar"><h2>Findings <span className="count">{findings.data ? total : "—"}</span></h2><div className="list-search"><Icon name="search" size={16}/><input aria-label="Search findings on this page" placeholder="Search this page" value={query} onChange={(e) => setQuery(e.target.value)}/></div></div>
      <div className="review-filters">
        <label>Exam<select value={examId} onChange={(e) => filter({ exam: e.target.value })}><option value="">All exams</option>
          {exams.map((exam) => <option key={exam.id} value={exam.id}>{exam.title} ({exam.code})</option>)}</select></label>
        <label>Status<select value={status} onChange={(e) => filter({ status: e.target.value })}><option value="">All statuses</option>
          {FINDING_STATUSES.map((value) => <option key={value} value={value}>{value === "appealed" ? "Appealed" : statusLabel(value)}</option>)}</select></label>
        {filtered && <button className="button-ghost" onClick={() => filter({ exam: "", status: "" })}>Clear filters</button>}
      </div><ErrorNotice error={findings.error} retry={findings.retry}/><ErrorNotice error={staff.error} retry={staff.retry}/>
      {findings.loading ? <Loading label="Loading findings…"/> : items.length ? <div className="finding-list">{items.map((f) => {
        const assigned = f.reviewer_ids || [];
        const mayDecide = f.can_decide === true;
        return <article className="finding-row" key={f.id}><span className="record-icon"><Icon name="review"/></span><div>
          <Link className="finding-label" to={`/sessions/${f.sessionId}`}><Truncated text={f.label} max={90}/></Link>
          <p className="muted">{f.candidate_name || "Candidate"} · Recorded by {staffName(staff.data?.items, f.original_reviewer_id || f.actorId)}</p>
          <p className="muted">Reviewers: {assigned.length ? assigned.map((id) => staffName(staff.data?.items, id)).join(" and ") : "not assigned yet"}</p>
          {f.decidedBy && <p className="muted">{f.status === "cleared" ? "Cleared" : "Decided"} by {staffName(staff.data?.items, f.decidedBy)}{f.decidedAt ? " on " + new Date(f.decidedAt).toLocaleString() : ""}{f.decisionNote ? `: ${f.decisionNote}` : ""}</p>}
          <div className="control-actions">
            {f.can_assign_reviewers && <button className="button-small" onClick={() => setOpen(open === f.id ? null : f.id)}>{open === f.id ? "Close" : assigned.length ? "Change reviewers" : "Assign reviewers"}</button>}
            {mayDecide && <><button className="button-small" onClick={() => setDecision({ finding: f, value: "confirmed" })}>Confirm finding</button><button className="button-small" onClick={() => setDecision({ finding: f, value: "cleared" })}>Clear finding</button></>}
          </div>
          {open === f.id && <AssignReviewers finding={f} me={me} onDone={(message) => { setNotice(message); setOpen(null); findings.refresh(); }}/>}
        </div><Status value={f.status}/><Link className="icon-link" aria-label={`Open session for ${f.candidate_name || "candidate"}`} to={`/sessions/${f.sessionId}`}><Icon name="arrow"/></Link></article>;
      })}</div> : !findings.error && <EmptyState large title={query || filtered ? "No matching findings" : "No findings to review"} description={query ? "Try a different search." : filtered ? "No findings match these filters. Try another exam or status." : "Findings that invigilators record on a session appear here."}/>}
      {pager.show && findings.data && <nav className="review-pager" aria-label="Findings pages">
        <button disabled={!pager.hasPrevious || findings.loading} onClick={back}>Previous</button>
        <span aria-live="polite">{pageRange(findings.data.offset ?? 0, findings.data.items.length, total)}</span>
        <button disabled={!pager.hasNext || findings.loading} onClick={() => filter({ from: findings.data!.next_cursor! }, [...trail, cursor])}>Next</button>
      </nav>}
    </section>
    {decision && <ConfirmDialog title={decision.value === "confirmed" ? "Confirm this finding?" : "Clear this finding?"} description={decision.value === "confirmed" ? "Confirming records that the evidence supports this finding. Your name and the time are recorded." : "Clearing records that the evidence does not support this finding. Your name and the time are recorded."}
      confirmLabel={decision.value === "confirmed" ? "Confirm finding" : "Clear finding"} busyLabel="Recording…" busy={busy} onConfirm={() => void decide()} onCancel={() => setDecision(null)}>
      <label className="form-stack">Review note (optional)<textarea maxLength={2000} rows={3} value={note} onChange={(e) => setNote(e.target.value)}/></label></ConfirmDialog>}
  </main>;
}
