import React from "react";
import { api, ApiError } from "../api/client";
import { appealable, examReviewersPath, loadAllFindings, reviewerChoices } from "../findings";
import { useAuth } from "../auth";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, Truncated, useResource } from "../components/ui";
import { shortReference, statusLabel } from "../labels";
import { staffName, type Finding, type Staff } from "./Review";
type Appeal = { id: string; findingId: string; original: string; appealReviewer?: string; outcome?: string; rationale?: string; decidedBy?: string; decidedAt?: number; requestedAt?: number };
const outcomes = [
  { value: "upheld", label: "Upheld", help: "The original finding stands." },
  { value: "overturned", label: "Overturned", help: "The original finding is withdrawn." },
  { value: "modified", label: "Modified", help: "The finding stands with changes described in the rationale." },
];
export function Appeals() {
  const auth = useAuth();
  const appeals = useResource<{ items: Appeal[] }>(() => api("/api/v1/appeals"));
  const findings = useResource<{ items: Finding[] }>(async () => ({ items: await loadAllFindings<Finding>() }));
  const staff = useResource<{ items: Staff[] }>(() => api("/api/v1/staff?role=reviewer"));
  const [findingId, setFindingId] = React.useState(""); const [reviewer, setReviewer] = React.useState("");
  const [sessionId, setSessionId] = React.useState(""); const [busy, setBusy] = React.useState(false); const [confirm, setConfirm] = React.useState<"appeal" | "freeze" | null>(null);
  const [deciding, setDeciding] = React.useState<Appeal | null>(null); const [outcome, setOutcome] = React.useState(""); const [rationale, setRationale] = React.useState("");
  const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState("");
  // Exam admins and lead invigilators on the finding's exam open appeals (#116).
  const decided = appealable(findings.data?.items || []).filter((f) => f.can_appeal);
  const canRequest = (findings.data?.items || []).some((f) => f.can_appeal);
  const finding = decided.find((f) => f.id === findingId);
  const original = finding?.original_reviewer_id || finding?.actorId;
  const examReviewers = useResource<{ items: Staff[] }>(() => finding?.exam_id ? api(examReviewersPath(finding.exam_id)) : Promise.resolve({ items: [] }), [finding?.exam_id]);
  // The server excludes you, everyone who wrote or decided the finding, and anyone not reviewing its exam; mirror that here.
  const candidates = reviewerChoices(examReviewers.data?.items || [], [auth.staff?.user_id, original, finding?.decidedBy]);
  const sessions = [...new Map((findings.data?.items || []).map((f) => [f.sessionId, f.candidate_name || "Candidate"])).entries()];
  const findingLabel = (id: string) => { const f = findings.data?.items.find((row) => row.id === id); return f ? `${f.candidate_name || "Candidate"}: ${f.label.slice(0, 60)}` : "Finding " + id.slice(0, 8); };
  async function submit() {
    setBusy(true); setError(null); setNotice("");
    try {
      if (confirm === "freeze") { await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/legal-hold`, { method: "POST", body: "{}" }); setNotice("Evidence preserved. It won't be deleted automatically."); }
      else { await api(`/api/v1/findings/${findingId}/appeal`, { method: "POST", body: JSON.stringify({ appeal_reviewer_id: reviewer }) }); setNotice("Appeal recorded and evidence protected for independent review."); setFindingId(""); setReviewer(""); appeals.refresh(); findings.refresh(); }
    } catch (e) {
      setError(e);
      // The finding changed (decided, appealed or reopened) since the list loaded: show the current state.
      if (e instanceof ApiError && e.status === 409) { setFindingId(""); setReviewer(""); findings.refresh(); appeals.refresh(); }
    } finally { setBusy(false); setConfirm(null); }
  }
  async function decide() {
    if (!deciding) return;
    setBusy(true); setError(null);
    try { await api(`/api/v1/appeals/${deciding.id}/decision`, { method: "POST", body: JSON.stringify({ outcome, rationale: rationale.trim() }) }); setNotice("Appeal decision recorded."); setDeciding(null); setOutcome(""); setRationale(""); appeals.refresh(); findings.refresh(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  }
  async function stepUp() {
    setBusy(true); setError(null);
    try { const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" }); if (result.url) window.location.assign(result.url); else setNotice("Identity verified. You can now preserve evidence."); } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return <main><PageHeader title="Appeals" description="Give every decision a fair second look by an independent reviewer."/>
    <ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    <div className="two-column">{canRequest && <section className="panel"><div className="panel-heading"><div><h2>Request an appeal</h2><p>Choose a reviewer who wasn't involved in the original finding.</p></div></div><form className="panel-body form-stack" onSubmit={(e) => { e.preventDefault(); setConfirm("appeal"); }}><ErrorNotice error={findings.error} retry={findings.retry}/><ErrorNotice error={staff.error} retry={staff.retry}/>
      <label>Finding<select required value={findingId} onChange={(e) => { setFindingId(e.target.value); setReviewer(""); }}><option value="">{findings.loading ? "Loading findings…" : decided.length ? "Select a decided finding" : "No decided findings to appeal"}</option>{decided.map((f) => <option value={f.id} key={f.id}>{f.candidate_name || "Candidate"} ({statusLabel(f.status).toLowerCase()}): {f.label.slice(0, 80)}</option>)}</select></label>
      {!finding && <p className="field-help">Only a finding that reviewers have confirmed or cleared can be appealed.</p>}
      {finding && <p className="field-help">Original reviewer: {staffName(staff.data?.items, original)}</p>}
      <label>Independent reviewer<select required value={reviewer} disabled={!finding} onChange={(e) => setReviewer(e.target.value)}><option value="">{examReviewers.loading ? "Loading reviewers…" : "Choose a reviewer"}</option>{candidates.map((s) => <option key={s.user_id} value={s.user_id}>{s.name} ({s.email})</option>)}</select></label>
      {finding && !candidates.length && !examReviewers.loading && <p className="field-error">No other reviewer is available on this exam. Assign another reviewer to the exam first.</p>}
      <p className="field-help">The original reviewer can't decide the appeal. Evidence is protected from deletion as soon as the appeal is created.</p><button className="button-primary" disabled={busy || !finding || !reviewer || reviewer === original}>Request appeal</button></form></section>}
      {auth.can("exam.end") && <section className="panel"><div className="panel-heading"><div><h2>Preserve evidence</h2><p>A legal hold stops a session's evidence from being deleted automatically.</p></div></div><form className="panel-body form-stack" onSubmit={(e) => { e.preventDefault(); setConfirm("freeze"); }}><label>Candidate session<select required value={sessionId} onChange={(e) => setSessionId(e.target.value)}><option value="">{findings.loading ? "Loading sessions…" : sessions.length ? "Choose a candidate session" : "No sessions with findings"}</option>{sessions.map(([id, name]) => <option key={id} value={id}>{name} · ref {shortReference(id)}</option>)}</select></label><p className="field-help">Only sessions with findings are listed. You'll need to verify your identity first.</p><div className="heading-actions"><button type="button" disabled={busy} onClick={() => void stepUp()}><Icon name="lock" size={15}/>Verify identity</button><button className="button-primary" disabled={busy || !sessionId}>Preserve evidence</button></div></form></section>}
    </div>
    <section className="panel"><div className="panel-heading"><h2>All appeals</h2><button className="icon-button" aria-label="Refresh appeals" disabled={appeals.loading} onClick={appeals.retry}><Icon name="refresh"/></button></div><ErrorNotice error={appeals.error} retry={appeals.retry}/>{appeals.loading ? <Loading label="Loading appeals…"/> : appeals.data?.items.length ? <div className="table-scroll"><table><thead><tr><th>Finding</th><th>Original reviewer</th><th>Appeal reviewer</th><th>Outcome</th><th>Rationale</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>{appeals.data.items.map((a) => <tr key={a.id}><td><Truncated text={findingLabel(a.findingId)} max={60}/></td><td>{staffName(staff.data?.items, a.original)}</td><td>{staffName(staff.data?.items, a.appealReviewer)}</td><td><Status value={a.outcome || "pending"}/>{a.decidedAt && <div className="muted">{new Date(a.decidedAt).toLocaleString()}</div>}</td><td>{a.rationale || <span className="muted">Awaiting decision</span>}</td><td>{!a.outcome && a.appealReviewer === auth.staff?.user_id && <button className="button-small" onClick={() => setDeciding(a)}>Record decision</button>}</td></tr>)}</tbody></table></div> : !appeals.error && <EmptyState large title="No appeals yet" description="Appeals appear here once an independent review is requested."/>}</section>
    {confirm && <ConfirmDialog title={confirm === "freeze" ? "Preserve this session's evidence?" : "Request an independent appeal?"} description={confirm === "freeze" ? "The evidence is placed on legal hold so it isn't deleted automatically. This is recorded in the audit log." : `This creates an appeal assigned to ${staffName(staff.data?.items, reviewer)} and protects the supporting evidence.`} confirmLabel={confirm === "freeze" ? "Preserve evidence" : "Request appeal"} busyLabel={confirm === "freeze" ? "Preserving…" : "Requesting…"} busy={busy} onConfirm={() => void submit()} onCancel={() => setConfirm(null)}/>}
    {deciding && <ConfirmDialog title="Record the appeal decision" description={`Decide the appeal for ${findingLabel(deciding.findingId)}. The decision is final and recorded with your name and the time.`} confirmLabel="Record decision" busyLabel="Recording…" busy={busy} confirmDisabled={!outcome || !rationale.trim()} onConfirm={() => void decide()} onCancel={() => setDeciding(null)}>
      <fieldset className="form-stack"><legend>Outcome</legend>{outcomes.map((o) => <label key={o.value}><input type="radio" name="appeal-outcome" value={o.value} checked={outcome === o.value} onChange={() => setOutcome(o.value)}/> {o.label}: {o.help}</label>)}</fieldset>
      <label className="form-stack">Rationale<textarea required maxLength={4000} rows={4} value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder="Explain what the evidence shows and why you reached this outcome."/></label></ConfirmDialog>}
  </main>;
}
