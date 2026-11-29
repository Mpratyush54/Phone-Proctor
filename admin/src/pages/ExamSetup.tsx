import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ExamsContext } from "../exams";
import { parseRosterCsv, ROSTER_HEADER, rosterRowErrors } from "../roster";
import { useUnsavedChanges } from "../unsaved";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
import { plural } from "../labels";
import { ExamStaff } from "../components/ExamStaff";
import { CloseExam } from "../components/CloseExam";
import "../components/exam-tools.css";
import { credentialsCsv, credentialSlipsHtml, signInLabel, type CredentialBatch, type SignInStatus } from "../credentials";
import { publicApiOrigin } from "../pairing";
type Exam = { id: string; code: string; title: string; status: string; version: number; policy?: { body: Record<string, unknown>; version: number; immutable: boolean }; has_question_paper?: boolean };
type Enrollment = { id: string; studentExternalId: string; displayName: string; erasedAt?: number | null; sign_in?: SignInStatus };
export function ExamSetup({ embedded, onChanged }: { embedded?: boolean; onChanged?: () => void | Promise<unknown> }) {
  const { id = "" } = useParams(); const auth = useAuth(); const examList = React.useContext(ExamsContext);
  const exam = useResource<Exam>(() => api(`/api/v1/exams/${id}`), [id]);
  const roster = useResource<{ items: Enrollment[] }>(() => api(`/api/v1/exams/${id}/enrollments`), [id]);
  /** Opening without a question paper needs an explicit choice; a paper can't be added afterwards. */
  const paperMissing = exam.data?.has_question_paper === false;
  const [openWithoutPaper, setOpenWithoutPaper] = React.useState(false);
  const [csv, setCsv] = React.useState("");
  const [busy, setBusy] = React.useState(""); const [error, setError] = React.useState<unknown>(null);
  /** Problems with the pasted CSV, shown under the text box: a parse error, or rejected rows after an import. */
  const [csvProblems, setCsvProblems] = React.useState<string[]>([]);
  const [notice, setNotice] = React.useState(""); const [confirmation, setConfirmation] = React.useState(false);
  const [token, setToken] = React.useState<{ token: string; expires_at?: number | string; candidate: string } | null>(null);
  const [tokenFor, setTokenFor] = React.useState<Enrollment | null>(null);
  /** Sign-in details: confirm generating for everyone without one, confirm one reset, and the one-time view. */
  const [generateAsk, setGenerateAsk] = React.useState(false);
  const [resetFor, setResetFor] = React.useState<Enrollment | null>(null);
  const [issued, setIssued] = React.useState<CredentialBatch | null>(null);
  const [tokenCandidate, setTokenCandidate] = React.useState("");
  const [policyDirty, setPolicyDirty] = React.useState(false);
  const dirty = csv.trim() !== "";
  useUnsavedChanges(dirty);
  React.useEffect(() => { if (!dirty) return; const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); }; window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, [dirty]);
  async function changed() { exam.retry(); roster.retry(); if (onChanged) await onChanged(); }
  async function open() {
    setBusy("open"); setError(null); setNotice("");
    try { await api(`/api/v1/exams/${id}/open`, { method: "POST", body: "{}" }); setConfirmation(false); setNotice("Enrollment is open. The observation policy is now locked."); await changed(); } catch (e) { setConfirmation(false); setError(e); } finally { setBusy(""); }
  }
  async function importRoster(e: React.FormEvent) {
    e.preventDefault(); setError(null); setNotice(""); setCsvProblems([]);
    let rows;
    try { rows = parseRosterCsv(csv); } catch (problem) { setCsvProblems([(problem as Error).message]); document.getElementById("roster-csv")?.focus(); return; }
    setBusy("import");
    try {
      const result = await api(`/api/v1/exams/${id}/roster`, { method: "POST", body: JSON.stringify({ rows }) });
      const rejected = rosterRowErrors(result.results || []);
      const count = result.results?.length ?? rows.length;
      // Rejected rows are listed under the CSV box; the notice only reports what was added.
      if (count > rejected.length) setNotice(`${plural(count - rejected.length, "candidate")} imported.${rejected.length ? ` ${plural(rejected.length, "row")} rejected — see the details under the CSV box.` : ""}`);
      if (rejected.length) setCsvProblems(rejected.map((r) => `Row ${r.row}: ${r.message}`));
      else setCsv("");
      await changed();
    } catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function issueToken(candidate: Enrollment) {
    setBusy(candidate.id); setError(null); setToken(null);
    try { const result = await api(`/api/v1/enrollments/${candidate.id}/token`, { method: "POST", body: "{}" }); setToken({ ...result, candidate: candidate.displayName }); }
    catch (e) { setError(e); } finally { setBusy(""); setTokenFor(null); }
  }
  async function generateCredentials() {
    setBusy("generate"); setError(null); setNotice("");
    try {
      const result = await api(`/api/v1/exams/${id}/candidate-credentials`, { method: "POST", body: "{}" });
      if (result.items?.length) setIssued(result);
      else setNotice("Every candidate on this roster already has sign-in details. Use Reset password for a candidate who lost theirs.");
      roster.retry();
    } catch (e) { setError(e); } finally { setBusy(""); setGenerateAsk(false); }
  }
  async function resetCredential(candidate: Enrollment) {
    setBusy("reset:" + candidate.id); setError(null); setNotice("");
    try {
      const result = await api(`/api/v1/exams/${id}/candidate-credentials/${candidate.id}/reset`, { method: "POST", body: "{}" });
      setIssued({ exam: result.exam, items: [{ enrollment_id: result.enrollment_id, user_id: result.user_id, display_name: result.display_name, password: result.password }] });
      roster.retry();
    } catch (e) { setError(e); } finally { setBusy(""); setResetFor(null); }
  }
  const canIssue = auth.can("roster.import") && exam.data?.status !== "CLOSED";
  const rows = roster.data?.items ?? [];
  const withoutSignIn = rows.filter((row) => !row.erasedAt && row.sign_in && !row.sign_in.issued).length;
  const content = <>
    {auth.can("exam.write") && <section className="panel"><div className="panel-heading"><div><h2>Question paper</h2><p>Write the questions before opening enrollment. Afterwards, review submissions there.</p></div><Link className="button" to={`/exams/${id}/assessment`}>Open question paper</Link></div></section>}
    <ErrorNotice error={exam.error} retry={exam.retry}/><ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/>{notice}</div>}
    {exam.loading ? <Loading label="Loading exam setup…"/> : exam.data && <>
    <section className="panel"><div className="panel-heading"><div><h2>Enrollment and policy</h2><p>Check these settings before inviting candidates.</p></div><Status value={exam.data.status}/></div>
      <div className="policy-summary"><div><Icon name="shield"/><div><strong>Observation policy · version {exam.data.policy?.version ?? exam.data.version}</strong><p>Settings lock when enrollment opens. Outcomes are always decided by people.</p>{paperMissing && exam.data.status === "DRAFT" && <p className="field-help" data-testid="paper-missing"><Icon name="alert" size={14}/> No question paper yet. <Link className="text-link" to={`/exams/${id}/assessment`}>Add the questions</Link> before opening enrollment, or confirm that this exam runs without one.</p>}</div></div>{auth.can("exam.write") && <button className="button-primary" disabled={!!busy || policyDirty || exam.data.status.toLowerCase() !== "draft"} onClick={() => setConfirmation(true)}>{exam.data.status.toLowerCase() === "draft" ? policyDirty ? "Save policy first" : "Open enrollment" : exam.data.status.toLowerCase() === "closed" ? "Exam closed" : "Enrollment is open"}</button>}</div>
      {exam.data.policy && <PolicyEditor key={exam.data.policy.version} id={id} policy={exam.data.policy} editable={auth.can("exam.write") && exam.data.status === "DRAFT" && !exam.data.policy.immutable} onChanged={changed} onDirtyChange={setPolicyDirty}/>}
    </section>
    <ExamStaff examId={id} canManage={auth.can("exam.write")}/>
    {auth.can("roster.import") && exam.data.status !== "CLOSED" && <section className="panel"><div className="panel-heading"><div><h2>Import candidates</h2><p>Paste a CSV with a unique candidate ID and a display name for each candidate.</p></div><Icon name="people"/></div><form className="panel-body" onSubmit={importRoster}><label htmlFor="roster-csv">Candidate CSV {dirty && <span className="unsaved-label">Unsaved</span>}</label><textarea id="roster-csv" className="csv-input" rows={5} spellCheck={false} value={csv} placeholder={`${ROSTER_HEADER}\nS1001,Ada Lovelace\nS1002,"Hopper, Grace"`} aria-invalid={csvProblems.length > 0} aria-describedby={csvProblems.length ? "roster-csv-help roster-csv-problems" : "roster-csv-help"} onChange={(e) => { setCsv(e.target.value); if (csvProblems.length) setCsvProblems([]); }}/>
      {csvProblems.length > 0 && <ul className="csv-problems" id="roster-csv-problems" role="alert">{csvProblems.map((problem) => <li key={problem} className="field-error">{problem}</li>)}</ul>}
      <div className="form-footer"><span className="field-help" id="roster-csv-help">First line: {ROSTER_HEADER}. Names containing commas can be quoted.</span><button disabled={!!busy || !dirty}>{busy === "import" ? "Importing…" : "Import candidates"}</button></div></form></section>}
    <section className="panel"><div className="panel-heading"><div><h2>Candidate roster</h2>
      {canIssue && <p>Candidates sign in to the Phone-Proctor app with their User ID (their candidate ID) and a password from you. Generate sign-in details, then hand each candidate their slip.</p>}</div>
      <span className="heading-actions"><span className="muted">{roster.data ? plural(rows.length, "candidate") : "—"}</span>
      {canIssue && rows.length > 0 && <button className="button-primary" disabled={!!busy || withoutSignIn === 0} onClick={() => setGenerateAsk(true)}>{busy === "generate" ? "Generating…" : "Generate sign-in details"}</button>}</span></div>
      <ErrorNotice error={roster.error} retry={roster.retry}/>{roster.loading ? <Loading label="Loading candidates…"/> : rows.length ? <div className="table-scroll"><table><thead><tr><th>Candidate</th><th>User ID</th>{canIssue && <th>Sign-in</th>}{canIssue && <th><span className="sr-only">Actions</span></th>}</tr></thead><tbody>{rows.map((candidate) => <tr key={candidate.id}><td>{candidate.displayName}</td><td className="mono">{candidate.studentExternalId}</td>
        {canIssue && <td>{candidate.erasedAt ? "Erased" : signInLabel(candidate.sign_in)}</td>}
        {canIssue && <td>{!candidate.erasedAt && candidate.sign_in?.issued && <button className="button-small" disabled={!!busy} onClick={() => setResetFor(candidate)}>{busy === "reset:" + candidate.id ? "Resetting…" : "Reset password"}</button>}</td>}</tr>)}</tbody></table></div> : !roster.error && <EmptyState title="No candidates yet" description="Import your roster above to add candidates to this exam."/>}
      {canIssue && rows.length > 0 && <details className="other-ways"><summary>Other ways to connect</summary>
        <p className="field-help">For managed laptops set up by IT, or when sign-in isn't possible: a laptop token connects a laptop once (the candidate types it in the app under Other ways to connect), and the candidate then enters a candidate code on the exam page (issue it on the question paper page).</p>
        <div className="form-footer"><label>Candidate<select value={tokenCandidate} onChange={(e) => setTokenCandidate(e.target.value)}>
          <option value="">Select a candidate</option>{rows.filter((row) => !row.erasedAt).map((row) => <option key={row.id} value={row.id}>{row.displayName} ({row.studentExternalId})</option>)}</select></label>
          <button disabled={!!busy || !tokenCandidate} onClick={() => setTokenFor(rows.find((row) => row.id === tokenCandidate) ?? null)}>{busy && busy === tokenCandidate ? "Issuing…" : "Issue laptop token"}</button></div>
      </details>}</section>
    {exam.data.status === "OPEN" && auth.can("exam.end") && <CloseExam examId={id} title={exam.data.title} onClosed={async (message) => { setNotice(message); examList.reload(); await changed(); }}/>}
    </>}
    {token && <TokenDialog token={token.token} candidate={token.candidate} onClose={() => setToken(null)}/>}
    {generateAsk && <ConfirmDialog title={`Generate sign-in details for ${plural(withoutSignIn, "candidate")}?`} description="Each candidate without sign-in details gets a password. The passwords are shown only now: download or print them before you close the next window. Candidates who already have sign-in details keep theirs." confirmLabel="Generate" busyLabel="Generating…" busy={busy === "generate"} onConfirm={() => void generateCredentials()} onCancel={() => setGenerateAsk(false)}/>}
    {resetFor && <ConfirmDialog title={`Reset the password for ${resetFor.displayName}?`} description="Their old password stops working at once, in every exam of your institution, and any sign-in lockout is cleared. A laptop they have already signed in on keeps working." confirmLabel="Reset password" busyLabel="Resetting…" busy={busy === "reset:" + resetFor.id} onConfirm={() => void resetCredential(resetFor)} onCancel={() => setResetFor(null)}/>}
    {issued && <IssuedDialog batch={issued} onClose={() => setIssued(null)}/>}
    {tokenFor && <ConfirmDialog title={`Issue a laptop token for ${tokenFor.displayName}?`} description="The token works once and links this candidate to their laptop. Share it only with this candidate." confirmLabel="Issue laptop token" busyLabel="Issuing…" busy={busy === tokenFor.id} onConfirm={() => void issueToken(tokenFor)} onCancel={() => setTokenFor(null)}/>}
    {confirmation && <ConfirmDialog title="Open enrollment?" description={paperMissing ? "This exam has no question paper. Opening locks the observation policy, and a paper can't be added afterwards." : "This locks the observation policy and the question paper."}
      confirmLabel={paperMissing ? "Open without a paper" : "Open enrollment"} busyLabel="Opening…" busy={busy === "open"} confirmDisabled={paperMissing && !openWithoutPaper}
      onConfirm={() => void open()} onCancel={() => { setConfirmation(false); setOpenWithoutPaper(false); }}>
      {paperMissing && <label className="dialog-check"><input type="checkbox" checked={openWithoutPaper} onChange={(e) => setOpenWithoutPaper(e.target.checked)}/><span>Open without a question paper. Candidates won't answer questions in Phone-Proctor.</span></label>}
    </ConfirmDialog>}
  </>;
  const draft = exam.data?.status === "DRAFT";
  return embedded ? <div className="setup-content">{content}</div> : <main>{draft ? <Link className="back-link" to="/exams"><Icon name="back" size={15}/>Exams</Link> : <Link className="back-link" to={`/exams/${id}`}><Icon name="back" size={15}/>Live desk</Link>}<PageHeader eyebrow={exam.data?.code} title={exam.data ? exam.data.title : "Exam setup"} description="Set the observation policy, add candidates and open enrollment."/>{content}</main>;
}

/** The issued laptop token, in a dialog with focus on the token so it is seen and easy to copy (#120). */
function TokenDialog({ token, candidate, onClose }: { token: string; candidate: string; onClose: () => void }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const value = React.useRef<HTMLElement>(null);
  const id = React.useId();
  const [copied, setCopied] = React.useState(false);
  const [copyFailed, setCopyFailed] = React.useState(false);
  React.useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); value.current?.focus(); return () => dialog?.close(); }, []);
  const select = () => { const node = value.current; if (node) window.getSelection()?.selectAllChildren(node); };
  async function copy() {
    try { await navigator.clipboard.writeText(token); setCopied(true); setCopyFailed(false); }
    catch { setCopyFailed(true); value.current?.focus(); }
  }
  return <dialog ref={ref} className="confirm-dialog token-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} onCancel={(e) => { e.preventDefault(); onClose(); }}>
    <h2 id={`${id}-title`}>Laptop token for {candidate}</h2>
    <p id={`${id}-description`}>Share it privately. It works once, on this candidate's laptop, in the installed Phone-Proctor app.</p>
    <code ref={value} tabIndex={-1} className="token-value" aria-label="Laptop token" onFocus={select}>{token}</code>
    {copyFailed && <p className="field-help" role="status">Clipboard access is unavailable. The token is selected: copy it with Ctrl+C or ⌘C.</p>}
    <div className="dialog-actions"><button onClick={() => void copy()}>{copied ? "Copied" : "Copy laptop token"}</button><button className="button-primary" onClick={onClose}>Done</button></div>
  </dialog>;
}

/**
 * Just-generated or reset sign-in details. Passwords are shown only now (the server keeps a hash),
 * so staff download them as CSV or print slips before closing.
 */
function IssuedDialog({ batch, onClose }: { batch: CredentialBatch; onClose: () => void }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const id = React.useId();
  const [saved, setSaved] = React.useState(false);
  const [note, setNote] = React.useState("");
  const server = publicApiOrigin(import.meta.env.VITE_PUBLIC_API_ORIGIN, window.location.origin);
  React.useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  const fileName = (ext: string) => `sign-in-${(batch.exam.code || batch.exam.id).replace(/[^\w-]+/g, "_")}.${ext}`;
  function download(content: string, type: string, name: string) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement("a");
    link.href = url; link.download = name; document.body.appendChild(link); link.click(); link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setSaved(true);
  }
  function printSlips() {
    const html = credentialSlipsHtml(batch, server);
    const view = window.open("", "_blank");
    if (!view) {
      download(html, "text/html", fileName("html"));
      setNote("Pop-ups are blocked, so the slips were downloaded instead. Open the file and print it.");
      return;
    }
    view.document.open(); view.document.write(html); view.document.close();
    view.focus(); view.print();
    setSaved(true);
  }
  const one = batch.items.length === 1;
  return <dialog ref={ref} className="confirm-dialog token-dialog credentials-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} onCancel={(e) => { e.preventDefault(); onClose(); }}>
    <h2 id={`${id}-title`}>{one ? `New password for ${batch.items[0].display_name}` : `Sign-in details for ${plural(batch.items.length, "candidate")}`}</h2>
    <p id={`${id}-description`}>These passwords are shown only now. Download or print them before closing; they can't be shown again (reset a password if one is lost). Share each one only with its candidate.</p>
    <div className="table-scroll credentials-table"><table><thead><tr><th>Candidate</th><th>User ID</th><th>Password</th></tr></thead>
      <tbody>{batch.items.map((item) => <tr key={item.enrollment_id}><td>{item.display_name}</td><td className="mono">{item.user_id}</td><td className="mono credential-password">{item.password}</td></tr>)}</tbody></table></div>
    <p className="field-help">Server address on the slips: <span className="mono">{server}</span></p>
    {note && <p className="field-help" role="status">{note}</p>}
    <div className="dialog-actions">
      <button onClick={() => download(credentialsCsv(batch, server), "text/csv", fileName("csv"))}>Download CSV</button>
      <button onClick={printSlips}>Print slips</button>
      <button className="button-primary" onClick={onClose}>{saved ? "Done" : "Close without saving"}</button>
    </div>
  </dialog>;
}

const capabilityLabels: Record<string, { title: string; description: string; unavailable?: boolean }> = {
  camera: { title: "Camera", description: "Observe face presence and the exam environment." },
  microphone: { title: "Microphone", description: "Not available yet.", unavailable: true },
  screen: { title: "Live screen sharing", description: "Candidates use one display and grant screen access before their session can start." },
  keystrokes: { title: "Keystroke signals", description: "Not available yet.", unavailable: true },
  network_monitor: { title: "Network signals", description: "Not available yet.", unavailable: true },
  phone_evidence: { title: "Phone evidence", description: "Allow evidence from a paired companion phone." },
  lockdown: { title: "Lock the laptop during the exam (Windows)", description: "While the exam runs, the Windows desktop app blocks Alt+Tab, the Windows key and other ways out of the exam window, keeps it in front and reports attempts. Released when the exam is paused or ends. Narrator, Magnifier and the On-Screen Keyboard stay available. Mac laptops are not locked; leaving the exam window is still reported." },
  prechecks: { title: "Checks before the exam", description: "Candidates show their ID, room, desk and phone placement before the exam can start." },
  network_lock_required: { title: "Block other internet access on the laptop during the exam (Windows)",
    description: "Only the exam app can reach the internet while the exam runs. Laptops that cannot apply the block (macOS, or Windows without the institution's installer) cannot start the exam; staff are alerted if the block is removed." },
  hotspot_required: { title: "Require the laptop to use the phone's hotspot",
    description: "The laptop must be on the candidate's phone hotspot over Wi-Fi to start. Staff are alerted if it leaves the hotspot or other devices join it. Off by default." },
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
  return <div className="policy-editor"><ErrorNotice error={error}/><div className="capability-grid">{Object.entries(capabilityLabels).map(([key, label]) => <label className="capability-option" key={key}><input type="checkbox" checked={values[key]} disabled={!editable || busy || label.unavailable} onChange={(e) => setValues({ ...values, [key]: e.target.checked })}/><span><strong>{label.title}</strong><small>{label.description}</small></span><span className="capability-state">{label.unavailable ? "Not available" : values[key] ? "On" : "Off"}</span></label>)}</div><div className="form-footer"><span className="field-help">{policy.immutable ? "Policy locked. These settings cannot change after enrollment opens." : dirty ? "Unsaved changes. Save the policy before opening enrollment." : "Saved. Candidates are asked to consent to each setting that is on."}</span>{editable && <button disabled={!dirty || busy} onClick={() => setConfirm(true)}>{busy ? "Saving…" : "Save policy"}</button>}</div>{confirm && <ConfirmDialog title="Save observation policy?" description="These settings determine which observation capabilities candidates will be asked to consent to. Review every enabled capability before saving." confirmLabel="Save policy" busyLabel="Saving…" busy={busy} onConfirm={() => void save()} onCancel={() => setConfirm(false)}/>}</div>;
}
