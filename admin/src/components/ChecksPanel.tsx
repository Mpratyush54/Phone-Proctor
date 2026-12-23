import React from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { canApprove, canRedo, checkState, describeReasons, MAX_ATTEMPTS, stepName, windowText, type CheckStep, type ExamChecks } from "../checks";
import { ConfirmDialog, ErrorNotice, Icon, Loading, useResource } from "./ui";
import { needsRefresh, usePush } from "../push";
import "./checks.css";

type Decision = { kind: "approve" | "redo"; step: CheckStep };

function StateChip({ state, via }: { state: string; via?: string | null }) {
  const shown = checkState(state, via);
  return <span className={`status ${shown.tone === "neutral" ? "" : `status-${shown.tone}`}`}><span aria-hidden="true"/>{shown.label}</span>;
}

/** One step: state, attempt, evidence window, photo, reasons and the staff actions. */
export function CheckRow({ step, canDecide, busy, onDecide }: { step: CheckStep; canDecide: boolean; busy: boolean; onDecide: (decision: Decision) => void }) {
  const reasons = describeReasons(step.reasons);
  const evidence = windowText(step);
  return <li className={`check-row ${step.state === "needs_review" || step.state === "failed" ? "needs-person" : ""}`}>
    <div className="check-row-main">
      <div className="check-row-title"><strong>{stepName(step.step)}</strong><StateChip state={step.state} via={step.decided_via}/></div>
      <dl className="check-facts">
        <div><dt>Attempt</dt><dd>{step.attempt} of {MAX_ATTEMPTS}</dd></div>
        <div><dt>Done on</dt><dd>{step.performed_on === "phone" ? "Phone" : "Laptop"}</dd></div>
        {evidence && <div><dt>Evidence</dt><dd>{evidence}</dd></div>}
      </dl>
      {reasons.length > 0 && <p className="check-reasons">{reasons.join(" · ")}</p>}
      {step.state === "pending" && step.message && <p className="check-reasons">Asked to redo: {step.message}</p>}
    </div>
    {step.still_asset_id && <a className="check-still" href={`/api/v1/media/${step.still_asset_id}/thumbnail`} target="_blank" rel="noreferrer"
      aria-label={`Open the ${stepName(step.step).toLowerCase()} photo`}>
      <img src={`/api/v1/media/${step.still_asset_id}/thumbnail`} alt={`${stepName(step.step)} photo`} loading="lazy"/></a>}
    {canDecide && <div className="check-actions">
      {canApprove(step) && <button className="button-small" disabled={busy} onClick={() => onDecide({ kind: "approve", step })}>Approve</button>}
      {canRedo(step) && <button className="button-small" disabled={busy} onClick={() => onDecide({ kind: "redo", step })}>Ask to redo</button>}
    </div>}
  </li>;
}

/** Hook shared by the drawer panel: approve or ask for a redo, each confirmed first. */
export function useCheckDecisions(sessionId: string, done: () => void) {
  const [decision, setDecision] = React.useState<Decision | null>(null);
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  const [notice, setNotice] = React.useState("");
  async function confirm() {
    if (!decision) return;
    setBusy(true); setError(null); setNotice("");
    try {
      const action = decision.kind === "approve" ? "approve" : "redo";
      const body = decision.kind === "approve" ? (text.trim() ? { note: text.trim() } : {}) : { reason: text.trim() };
      await api(`/api/v1/sessions/${sessionId}/checks/${decision.step.step}/${action}`, { method: "POST", body: JSON.stringify(body) });
      setNotice(decision.kind === "approve" ? `${stepName(decision.step.step)}: approved.` : `${stepName(decision.step.step)}: the candidate was asked to redo it.`);
      setDecision(null); setText(""); done();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  const dialog = decision && (decision.kind === "approve"
    ? <ConfirmDialog title={`Approve “${stepName(decision.step.step)}”?`} description="This step counts as passed. Your name and the time are recorded."
      confirmLabel="Approve" busyLabel="Approving…" busy={busy} onConfirm={() => void confirm()} onCancel={() => { setDecision(null); setText(""); }}>
      <label className="form-stack">Note (optional)<textarea maxLength={500} rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="For example: Checked the ID card against the roster photo."/></label>
    </ConfirmDialog>
    : <ConfirmDialog title={`Ask to redo “${stepName(decision.step.step)}”?`} description="The candidate sees your reason and does this step again. Your name and the time are recorded."
      confirmLabel="Ask to redo" busyLabel="Sending…" busy={busy} confirmDisabled={!text.trim()} onConfirm={() => void confirm()} onCancel={() => { setDecision(null); setText(""); }}>
      <label className="form-stack">What should the candidate do differently?<textarea required maxLength={500} rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="For example: Turn more slowly so the whole room is visible."/><span className="field-help">Shown to the candidate. Keep it short and specific.</span></label>
    </ConfirmDialog>);
  return { open: setDecision, dialog, busy, error, notice };
}

/** "Before the exam" in the candidate page: each step with its state, evidence window and photo. */
export function ChecksPanel({ sessionId, examId, terminal }: { sessionId: string; examId: string; terminal: boolean }) {
  const auth = useAuth();
  const checks = useResource<ExamChecks>(() => api(`/api/v1/exams/${examId}/checks?session_id=${sessionId}`), [examId, sessionId]);
  usePush(examId ? { topic: "exam.checks", exam_id: examId } : null, (event) => {
    if (needsRefresh(event) && (!Array.isArray(event.session_ids) || event.session_ids.includes(sessionId))) checks.refresh();
  }, { poll: checks.refresh, intervalMs: 5000, immediate: false });
  const decisions = useCheckDecisions(sessionId, checks.retry);
  const item = checks.data?.items[0];
  const canDecide = auth.can("checks.review") && !terminal;
  // An exam whose policy asks for no checks says so once, with no claim that checks passed and no link to an empty page.
  const none = !!checks.data && (!checks.data.required?.length || !item?.steps.length);
  return <section className="panel checks-panel" aria-labelledby="checks-heading">
    <div className="panel-heading"><div><h2 id="checks-heading">Before the exam</h2>
      <p>{none ? "This exam has no checks before the exam." : !item ? "Checks the candidate does before the exam starts."
        : item.ready ? "Every required check has passed. The exam can start." : "The exam can start once every required check has passed."}</p></div>
      {!none && checks.data && <Link className="button button-small" to={`/exams/${examId}/checks`}>All checks</Link>}</div>
    <ErrorNotice error={checks.error} retry={checks.retry}/><ErrorNotice error={decisions.error}/>
    {decisions.notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{decisions.notice}</span></div>}
    {checks.loading && !checks.data ? <Loading label="Loading checks…"/>
      : none || !item ? null
      : <ul className="check-list">{item.steps.map((step) => <CheckRow key={step.step} step={step} canDecide={canDecide} busy={decisions.busy} onDecide={decisions.open}/>)}</ul>}
    {decisions.dialog}
  </section>;
}
