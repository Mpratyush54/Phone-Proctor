import React from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
type Finding = { id: string; sessionId: string; label: string; status: string; actorId?: string };
type Appeal = { id: string; findingId: string; original: string; appealReviewer?: string; outcome?: string };
export function Appeals() {
  const auth = useAuth();
  const appeals = useResource<{ items: Appeal[] }>(() => api("/api/v1/appeals"));
  const findings = useResource<{ items: Finding[] }>(() => api("/api/v1/findings"));
  const [findingId, setFindingId] = React.useState(""); const [reviewer, setReviewer] = React.useState("");
  const [sessionId, setSessionId] = React.useState(""); const [busy, setBusy] = React.useState(false); const [confirm, setConfirm] = React.useState<"appeal" | "freeze" | null>(null);
  const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState("");
  const finding = findings.data?.items.find((f) => f.id === findingId);
  async function submit() {
    setBusy(true); setError(null); setNotice("");
    try {
      if (confirm === "freeze") { await api(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/legal-hold`, { method: "POST", body: "{}" }); setNotice("Evidence hold recorded. Evidence for this session is protected from retention deletion."); }
      else { await api(`/api/v1/findings/${findingId}/appeal`, { method: "POST", body: JSON.stringify({ original_reviewer_id: finding?.actorId, appeal_reviewer_id: reviewer.trim() }) }); setNotice("Appeal recorded and evidence protected for independent review."); setFindingId(""); setReviewer(""); appeals.retry(); }
    } catch (e) { setError(e); } finally { setBusy(false); setConfirm(null); }
  }
  async function stepUp() {
    setBusy(true); setError(null);
    try { const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" }); if (result.url) window.location.assign(result.url); else setNotice("Identity verification refreshed. You may now freeze evidence."); } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return <main><PageHeader eyebrow="INDEPENDENT REVIEW" title="Appeals" description="Give every decision a fair second look. Preserve evidence before review."/>
    <ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status">{notice}</div>}
    <div className="two-column"><section className="panel"><div className="panel-heading"><div><h2>Request an appeal</h2><p>Assign a reviewer independent of the original finding.</p></div><Icon name="appeals"/></div><form className="panel-body form-stack" onSubmit={(e) => { e.preventDefault(); setConfirm("appeal"); }}><ErrorNotice error={findings.error} retry={findings.retry}/><label>Finding<select required value={findingId} onChange={(e) => setFindingId(e.target.value)}><option value="">{findings.loading ? "Loading findings…" : "Select a finding"}</option>{findings.data?.items.map((f) => <option value={f.id} key={f.id}>{f.label.slice(0, 80)} · {f.id.slice(0, 8)}</option>)}</select></label><label>Independent reviewer ID<input required value={reviewer} placeholder="Enter the assigned reviewer’s ID" onChange={(e) => setReviewer(e.target.value)}/></label>{finding?.actorId === reviewer.trim() && <p className="field-error">Choose a different reviewer from the original author.</p>}<button className="button-primary" disabled={busy || !finding?.actorId || !reviewer.trim() || finding.actorId === reviewer.trim()}>Request appeal</button><p className="field-help">The server checks the reviewer’s membership and protects the session evidence.</p></form></section>
      {auth.can("exam.end") && <section className="panel"><div className="panel-heading"><div><h2>Preserve session evidence</h2><p>A legal hold prevents automatic evidence deletion.</p></div><Icon name="lock"/></div><form className="panel-body form-stack" onSubmit={(e) => { e.preventDefault(); setConfirm("freeze"); }}><label>Session ID<input required value={sessionId} onChange={(e) => setSessionId(e.target.value)} placeholder="Enter the session ID"/></label><p className="field-help">This sensitive action requires recent identity verification.</p><button type="button" disabled={busy} onClick={() => void stepUp()}>Verify identity</button><button disabled={busy || !sessionId.trim()}>Freeze evidence</button></form></section>}
    </div>
    <section className="panel"><div className="panel-heading"><h2>Appeal history</h2><button className="icon-button" aria-label="Refresh appeals" disabled={appeals.loading} onClick={appeals.retry}><Icon name="refresh"/></button></div><ErrorNotice error={appeals.error} retry={appeals.retry}/>{appeals.loading ? <Loading label="Loading appeals…"/> : appeals.data?.items.length ? <div className="table-scroll"><table><thead><tr><th>Appeal</th><th>Finding</th><th>Assigned reviewer</th><th>Outcome</th></tr></thead><tbody>{appeals.data.items.map((a) => <tr key={a.id}><td className="mono">{a.id.slice(0, 8)}</td><td className="mono">{a.findingId.slice(0, 8)}</td><td className="mono">{a.appealReviewer || "Unassigned"}</td><td><Status value={a.outcome || "Pending"}/></td></tr>)}</tbody></table></div> : !appeals.error && <EmptyState icon="appeals" title="No appeals recorded" description="Appeals will appear here after an independent review is requested."/>}</section>
    {confirm && <ConfirmDialog title={confirm === "freeze" ? "Freeze session evidence?" : "Request an independent appeal?"} description={confirm === "freeze" ? "Evidence for this session will be placed on legal hold. This change is audited and prevents automatic deletion." : "This creates an appeal, assigns the selected reviewer, and protects supporting evidence."} confirmLabel={confirm === "freeze" ? "Freeze evidence" : "Request appeal"} busy={busy} onConfirm={() => void submit()} onCancel={() => setConfirm(null)}/>}
  </main>;
}
