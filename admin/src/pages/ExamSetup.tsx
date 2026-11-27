import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ExamsContext } from "../exams";
import { parseRosterCsv } from "../roster";
import { useUnsavedChanges } from "../unsaved";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
import { plural } from "../labels";
import { ExamStaff } from "../components/ExamStaff";
import { CloseExam } from "../components/CloseExam";
import "../components/exam-tools.css";
type Exam = { id: string; code: string; title: string; status: string; version: number; policy?: { body: Record<string, unknown>; version: number; immutable: boolean } };
type Enrollment = { id: string; studentExternalId: string; displayName: string };
export function ExamSetup({ embedded, onChanged }: { embedded?: boolean; onChanged?: () => void | Promise<unknown> }) {
  const { id = "" } = useParams(); const auth = useAuth(); const examList = React.useContext(ExamsContext);
  const exam = useResource<Exam>(() => api(`/api/v1/exams/${id}`), [id]);
  const roster = useResource<{ items: Enrollment[] }>(() => api(`/api/v1/exams/${id}/enrollments`), [id]);
  const [csv, setCsv] = React.useState("student_external_id,display_name\n");
  const [busy, setBusy] = React.useState(""); const [error, setError] = React.useState<unknown>(null);
  const [notice, setNotice] = React.useState(""); const [confirmation, setConfirmation] = React.useState(false);
  const [token, setToken] = React.useState<{ token: string; expires_at?: number | string; candidate: string } | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [tokenFor, setTokenFor] = React.useState<Enrollment | null>(null);
  const [policyDirty, setPolicyDirty] = React.useState(false);
  const dirty = csv !== "student_external_id,display_name\n";
  useUnsavedChanges(dirty);
  React.useEffect(() => { if (!dirty) return; const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); }; window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, [dirty]);
  async function changed() { exam.retry(); roster.retry(); if (onChanged) await onChanged(); }
  async function open() {
    setBusy("open"); setError(null); setNotice("");
    try { await api(`/api/v1/exams/${id}/open`, { method: "POST", body: "{}" }); setConfirmation(false); setNotice("Enrollment is open. The observation policy is now locked."); await changed(); } catch (e) { setConfirmation(false); setError(e); } finally { setBusy(""); }
  }
  async function importRoster(e: React.FormEvent) {
    e.preventDefault(); setError(null); setNotice(""); setBusy("import");
    try {
      const rows = parseRosterCsv(csv);
      const result = await api(`/api/v1/exams/${id}/roster`, { method: "POST", body: JSON.stringify({ rows }) });
      const failed = (result.results || []).filter((r: { ok: boolean }) => !r.ok);
      const count = result.results?.length ?? rows.length;
      setNotice(`${plural(count - failed.length, "candidate")} imported.${failed.length ? ` ${plural(failed.length, "row")} rejected — see the details below.` : ""}`);
      if (failed.length) setError(new Error(failed.map((r: any) => r.error || r.code || r.reason || JSON.stringify(r)).join("; ")));
      else setCsv("student_external_id,display_name\n");
      await changed();
    } catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function issueToken(candidate: Enrollment) {
    setBusy(candidate.id); setError(null); setToken(null); setCopied(false);
    try { const result = await api(`/api/v1/enrollments/${candidate.id}/token`, { method: "POST", body: "{}" }); setToken({ ...result, candidate: candidate.displayName }); }
    catch (e) { setError(e); } finally { setBusy(""); setTokenFor(null); }
  }
  const content = <>
    {auth.can("exam.write") && <section className="panel"><div className="panel-heading"><div><h2>Question paper</h2><p>Write the questions before opening enrollment. Afterwards, issue candidate codes and review submissions there.</p></div><Link className="button" to={`/exams/${id}/assessment`}>Open question paper</Link></div></section>}
    <ErrorNotice error={exam.error} retry={exam.retry}/><ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/>{notice}</div>}
    {exam.loading ? <Loading label="Loading exam setup…"/> : exam.data && <>
    <section className="panel"><div className="panel-heading"><div><h2>Enrollment and policy</h2><p>Check these settings before inviting candidates.</p></div><Status value={exam.data.status}/></div>
      <div className="policy-summary"><div><Icon name="shield"/><div><strong>Observation policy · version {exam.data.policy?.version ?? exam.data.version}</strong><p>Settings lock when enrollment opens. Outcomes are always decided by people.</p></div></div>{auth.can("exam.write") && <button className="button-primary" disabled={!!busy || policyDirty || exam.data.status.toLowerCase() !== "draft"} onClick={() => setConfirmation(true)}>{exam.data.status.toLowerCase() === "draft" ? policyDirty ? "Save policy first" : "Open enrollment" : exam.data.status.toLowerCase() === "closed" ? "Exam closed" : "Enrollment is open"}</button>}</div>
      {exam.data.policy && <PolicyEditor key={exam.data.policy.version} id={id} policy={exam.data.policy} editable={auth.can("exam.write") && exam.data.status === "DRAFT" && !exam.data.policy.immutable} onChanged={changed} onDirtyChange={setPolicyDirty}/>}
    </section>
    <ExamStaff examId={id} canManage={auth.can("exam.write")}/>
    {auth.can("roster.import") && exam.data.status !== "CLOSED" && <section className="panel"><div className="panel-heading"><div><h2>Import candidates</h2><p>Paste a CSV with a unique candidate ID and a display name for each candidate.</p></div><Icon name="people"/></div><form className="panel-body" onSubmit={importRoster}><label htmlFor="roster-csv">Candidate CSV {dirty && <span className="unsaved-label">Unsaved</span>}</label><textarea id="roster-csv" className="csv-input" rows={5} spellCheck={false} value={csv} onChange={(e) => setCsv(e.target.value)}/><div className="form-footer"><span className="field-help">First line: student_external_id,display_name. Names containing commas can be quoted.</span><button disabled={!!busy || !dirty} className="button-primary">{busy === "import" ? "Importing…" : "Import candidates"}</button></div></form></section>}
    <section className="panel"><div className="panel-heading"><h2>Candidate roster</h2><span className="muted">{roster.data ? plural(roster.data.items.length, "candidate") : "—"}</span></div><ErrorNotice error={roster.error} retry={roster.retry}/>{roster.loading ? <Loading label="Loading candidates…"/> : roster.data?.items.length ? <div className="table-scroll"><table><thead><tr><th>Candidate</th><th>Candidate ID</th>{auth.can("roster.import") && exam.data.status !== "CLOSED" && <th>Laptop token</th>}</tr></thead><tbody>{roster.data.items.map((candidate) => <tr key={candidate.id}><td>{candidate.displayName}</td><td className="mono">{candidate.studentExternalId}</td>{auth.can("roster.import") && exam.data?.status !== "CLOSED" && <td><button className="button-small" disabled={!!busy} onClick={() => setTokenFor(candidate)}>{busy === candidate.id ? "Issuing…" : "Issue laptop token"}</button></td>}</tr>)}</tbody></table></div> : !roster.error && <EmptyState title="No candidates yet" description="Import your roster above to add candidates to this exam."/>}</section>
    {exam.data.status === "OPEN" && auth.can("exam.end") && <CloseExam examId={id} title={exam.data.title} onClosed={async (message) => { setNotice(message); examList.reload(); await changed(); }}/>}
    </>}
    {token && <section className="panel token-panel"><div className="panel-heading"><div><h2>Laptop token</h2><p>For {token.candidate}. Share it privately — it works once, on the candidate's laptop.</p></div><button className="icon-button" aria-label="Hide laptop token" onClick={() => setToken(null)}><Icon name="close"/></button></div><div className="panel-body"><code className="token-value">{token.token}</code><button onClick={async () => { try { await navigator.clipboard.writeText(token.token); setCopied(true); } catch { setError(new Error("Clipboard access is unavailable. Select and copy the token above.")); } }}>{copied ? "Copied" : "Copy laptop token"}</button></div></section>}
    {tokenFor && <ConfirmDialog title={`Issue a laptop token for ${tokenFor.displayName}?`} description="The token works once and links this candidate to their laptop. Share it only with this candidate." confirmLabel="Issue laptop token" busyLabel="Issuing…" busy={busy === tokenFor.id} onConfirm={() => void issueToken(tokenFor)} onCancel={() => setTokenFor(null)}/>}
    {confirmation && <ConfirmDialog title="Open enrollment?" description="This locks the observation policy and the question paper. Save the question paper first if this exam uses one." confirmLabel="Open enrollment" busyLabel="Opening…" busy={busy === "open"} onConfirm={() => void open()} onCancel={() => setConfirmation(false)}/>}
  </>;
  return embedded ? <div className="setup-content">{content}</div> : <main><Link className="back-link" to={`/exams/${id}`}><Icon name="back" size={15}/>Live desk</Link><PageHeader eyebrow={exam.data?.code} title={exam.data ? exam.data.title : "Exam setup"} description="Set the observation policy, add candidates and open enrollment."/>{content}</main>;
}

const capabilityLabels: Record<string, { title: string; description: string; unavailable?: boolean }> = {
  camera: { title: "Camera", description: "Observe face presence and the exam environment." },
  microphone: { title: "Microphone", description: "Not available yet.", unavailable: true },
  screen: { title: "Live screen sharing", description: "Candidates use one display and grant screen access before their session can start." },
  keystrokes: { title: "Keystroke signals", description: "Not available yet.", unavailable: true },
  network_monitor: { title: "Network signals", description: "Not available yet.", unavailable: true },
  phone_evidence: { title: "Phone evidence", description: "Allow evidence from a paired companion phone." },
  prechecks: { title: "Checks before the exam", description: "Candidates show their ID, room, desk and phone placement before the exam can start." },
};
/** Policy settings stored at the top level of the policy body rather than under `capabilities`. */
const topLevel = new Set(["prechecks"]);
const enabledPrechecks = (value: unknown) => value === true || (!!value && typeof value === "object" && (value as { enabled?: unknown }).enabled !== false);
function PolicyEditor({ id, policy, editable, onChanged, onDirtyChange }: { id: string; policy: { body: Record<string, unknown>; version: number; immutable: boolean }; editable: boolean; onChanged: () => Promise<void>; onDirtyChange: (dirty: boolean) => void }) {
  const existing = (policy.body.capabilities && typeof policy.body.capabilities === "object" ? policy.body.capabilities : policy.body) as Record<string, unknown>;
  const initial = Object.fromEntries(Object.keys(capabilityLabels).map((key) => [key, key === "prechecks" ? enabledPrechecks(policy.body.prechecks) : existing[key] === true]));
  const [values, setValues] = React.useState(initial);
  const [error, setError] = React.useState<unknown>(null); const [busy, setBusy] = React.useState(false); const [confirm, setConfirm] = React.useState(false);
  const dirty = Object.keys(values).some((key) => values[key] !== initial[key]);
  useUnsavedChanges(dirty);
  React.useEffect(() => { onDirtyChange(dirty); return () => onDirtyChange(false); }, [dirty, onDirtyChange]);
  React.useEffect(() => { if (!dirty) return; const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); }; window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, [dirty]);
  async function save() {
    setBusy(true); setError(null);
    try {
      const capabilities = Object.fromEntries(Object.entries(values).filter(([key]) => !topLevel.has(key)));
      const body: Record<string, unknown> = { ...policy.body, capabilities: { ...(typeof policy.body.capabilities === "object" ? policy.body.capabilities : {}), ...capabilities } };
      for (const key of Object.keys(capabilityLabels)) if (!topLevel.has(key) && key in body) body[key] = values[key];
      // Keep a configured list of required checks when the setting stays on.
      body.prechecks = values.prechecks ? (enabledPrechecks(policy.body.prechecks) ? policy.body.prechecks : true) : false;
      await api(`/api/v1/exams/${id}/policy`, { method: "PATCH", headers: { "If-Match": String(policy.version) }, body: JSON.stringify(body) });
      await onChanged();
    } catch (e) { setError(e); } finally { setBusy(false); setConfirm(false); }
  }
  return <div className="policy-editor"><ErrorNotice error={error}/><div className="capability-grid">{Object.entries(capabilityLabels).map(([key, label]) => <label className="capability-option" key={key}><input type="checkbox" checked={values[key]} disabled={!editable || busy || label.unavailable} onChange={(e) => setValues({ ...values, [key]: e.target.checked })}/><span><strong>{label.title}</strong><small>{label.description}</small></span><span className="capability-state">{label.unavailable ? "Not available" : values[key] ? "On" : "Off"}</span></label>)}</div><div className="form-footer"><span className="field-help">{policy.immutable ? "Policy locked. These settings cannot change after enrollment opens." : dirty ? "Unsaved changes. Save the policy before opening enrollment." : "Saved. Candidates are asked to consent to each setting that is on."}</span>{editable && <button className="button-primary" disabled={!dirty || busy} onClick={() => setConfirm(true)}>{busy ? "Saving…" : "Save policy"}</button>}</div>{confirm && <ConfirmDialog title="Save observation policy?" description="These settings determine which observation capabilities candidates will be asked to consent to. Review every enabled capability before saving." confirmLabel="Save policy" busyLabel="Saving…" busy={busy} onConfirm={() => void save()} onCancel={() => setConfirm(false)}/>}</div>;
}
