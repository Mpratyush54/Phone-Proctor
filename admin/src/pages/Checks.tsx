import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { counts, reviewFirst, stepName, type ExamChecks, type SessionChecks } from "../checks";
import { CheckRow, useCheckDecisions } from "../components/ChecksPanel";
import { EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
import { plural } from "../labels";
import { needsRefresh, usePush } from "../push";
import "../components/checks.css";

/** One candidate's open steps, expandable in place for a quick decision. */
function CandidateRow({ item, expanded, onToggle, refresh }: { item: SessionChecks; expanded: boolean; onToggle: () => void; refresh: () => void }) {
  const auth = useAuth(); const { id: examId = "" } = useParams();
  const decisions = useCheckDecisions(item.session_id, refresh);
  const tally = counts(item);
  const open = item.steps.filter((s) => s.state === "needs_review" || s.state === "failed");
  const name = item.candidate || "Unnamed candidate";
  return <>
    <tr className={open.length ? "needs-person" : undefined}>
      <td><Link to={`/exams/${examId}/candidates/${item.session_id}`}>{name}</Link></td>
      <td>{item.ready ? <Status value="Ready"/> : <span className="muted">Not finished</span>}</td>
      <td className="checks-count">{tally.passed} of {tally.total} passed</td>
      <td><div className="check-steps">{open.length ? open.map((s) => <span key={s.step}>{stepName(s.step)}</span>) : <span className="muted">Nothing to review</span>}</div></td>
      <td><button className="button-small" aria-expanded={expanded} aria-controls={`checks-${item.session_id}`} onClick={onToggle}>{expanded ? "Hide steps" : "Show steps"}</button></td>
    </tr>
    {expanded && <tr id={`checks-${item.session_id}`}><td colSpan={5} style={{ padding: 0 }}>
      <ErrorNotice error={decisions.error}/>
      {decisions.notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{decisions.notice}</span></div>}
      <ul className="check-list">{item.steps.map((step) => <CheckRow key={step.step} step={step} canDecide={auth.can("checks.review")} busy={decisions.busy} onDecide={decisions.open}/>)}</ul>
      {decisions.dialog}
    </td></tr>}
  </>;
}

/** Exam-level "Checks" page: every candidate's checks before the exam, those needing review first. */
export function Checks({ embedded = false }: { embedded?: boolean }) {
  const { id = "" } = useParams();
  const exam = useResource<{ code?: string; title?: string }>(() => api(`/api/v1/exams/${id}`), [id]);
  const checks = useResource<ExamChecks>(async () => {
    // Pages of 100: gather them all (rooms are a few hundred candidates at most).
    const first: ExamChecks = await api(`/api/v1/exams/${id}/checks`);
    let cursor = first.next_cursor;
    while (cursor != null) {
      const page: ExamChecks = await api(`/api/v1/exams/${id}/checks?cursor=${cursor}`);
      first.items.push(...page.items);
      cursor = page.next_cursor;
    }
    return first;
  }, [id]);
  // Check step changes are pushed (exam.checks); polling every 5 s resumes while push is down.
  usePush(id ? { topic: "exam.checks", exam_id: id } : null, (event) => { if (needsRefresh(event)) checks.refresh(); },
    { poll: checks.refresh, intervalMs: 5000, immediate: false });
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [onlyReview, setOnlyReview] = React.useState(false);
  const items = reviewFirst(checks.data?.items || []);
  const review = items.filter((item) => item.steps.some((s) => s.state === "needs_review" || s.state === "failed"));
  const ready = items.filter((item) => item.ready).length;
  const shown = onlyReview ? review : items;
  return <main className={embedded ? "is-embedded" : undefined}>
    {!embedded && <PageHeader eyebrow={exam.data?.code} title="Checks before the exam" description="Candidates whose checks need a person come first. Approve a step or ask the candidate to redo it."
      actions={<button disabled={checks.loading} onClick={checks.retry}><Icon name="refresh" size={16}/>Refresh</button>}/>}
    <div className="exam-state-rail"><div><span>Candidates</span><strong>{checks.data ? items.length : "—"}</strong></div><div><span>Ready</span><strong>{checks.data ? ready : "—"}</strong></div><div><span>Need review</span><strong>{checks.data ? review.length : "—"}</strong></div></div>
    <ErrorNotice error={checks.error} retry={checks.retry}/>
    {checks.loading && !checks.data ? <Loading label="Loading checks…"/>
      : !checks.data?.required.length ? <EmptyState large title="No checks for this exam" description="This exam's policy does not ask candidates for checks before the exam."/>
      : <section className="panel">
        <div className="panel-heading checks-heading"><div><h2>Candidates</h2><p>{plural(review.length, "candidate")} need review · required: {checks.data.required.map(stepName).join(", ")}</p></div>
          <label className="checks-filter"><input type="checkbox" checked={onlyReview} onChange={(e) => setOnlyReview(e.target.checked)}/> Only those needing review</label></div>
        {shown.length ? <div className="table-scroll"><table className="checks-table"><thead><tr><th>Candidate</th><th>Status</th><th>Passed</th><th>Needs review</th><th><span className="sr-only">Steps</span></th></tr></thead>
          <tbody>{shown.map((item) => <CandidateRow key={item.session_id} item={item} expanded={expanded === item.session_id}
            onToggle={() => setExpanded(expanded === item.session_id ? null : item.session_id)} refresh={checks.retry}/>)}</tbody></table></div>
          : <EmptyState title="Nothing to review" description="No candidate has a check waiting for a person."/>}
      </section>}
  </main>;
}
