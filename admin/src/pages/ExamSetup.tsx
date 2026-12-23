import React from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { ExamsContext } from "../exams";
import { parseRosterCsv, ROSTER_HEADER, rosterRowErrors } from "../roster";
import { useUnsavedChanges } from "../unsaved";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, useResource } from "../components/ui";
import { plural } from "../labels";
import { ExamStaff } from "../components/ExamStaff";
import { CloseExam } from "../components/CloseExam";
import "../components/exam-tools.css";
import { credentialsCsv, credentialSlipsHtml, signInLabel, type CredentialBatch, type SignInStatus } from "../credentials";
import { publicApiOrigin } from "../pairing";
import { isSetupStep, setupSteps, type SetupStepId } from "../navigation";
import { AssessmentSetup } from "./AssessmentSetup";
import { useWorkspace } from "./ExamWorkspace";
type Exam = { id: string; code: string; title: string; status: string; version: number; policy?: { body: Record<string, unknown>; version: number; immutable: boolean }; has_question_paper?: boolean };
type Enrollment = { id: string; studentExternalId: string; displayName: string; erasedAt?: number | null; sign_in?: SignInStatus };
/**
 * The Setup tab: a stepper. 1 Question paper (the paper editor, unchanged), 2 Candidates & sign-in,
 * 3 Rules (only settings that work), 4 Open enrollment. Each step says what is still missing.
 */
export function ExamSetup() {
  const { id = "" } = useParams(); const examList = React.useContext(ExamsContext);
  const workspace = useWorkspace();
  const can = workspace.can;
  const [params, setParams] = useSearchParams();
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
  async function changed() { exam.retry(); roster.retry(); workspace.reload(); }
  async function open() {
    setBusy("open"); setError(null); setNotice("");
    try { await api(`/api/v1/exams/${id}/open`, { method: "POST", body: "{}" }); setConfirmation(false); setNotice("Enrollment is open. The rules and the question paper are now locked."); examList.reload(); await changed(); } catch (e) { setConfirmation(false); setError(e); } finally { setBusy(""); }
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
      roster.retry(); workspace.reload();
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
  const status = exam.data?.status ?? workspace.data?.exam.status ?? "DRAFT";
  const canIssue = can("roster.import") && status !== "CLOSED";
  const rows = roster.data?.items ?? [];
  const withoutSignIn = rows.filter((row) => !row.erasedAt && row.sign_in && !row.sign_in.issued).length;
  const ws = workspace.data;
  const steps = setupSteps({ status, question_paper: ws?.setup.question_paper ?? !paperMissing, question_count: ws?.exam.question_count ?? 0,
    roster: ws?.setup.roster ?? rows.length, sign_in_issued: ws?.setup.sign_in_issued ?? null, policy_locked: ws?.setup.policy_locked ?? false });
  const requested = params.get("step");
  const firstMissing = steps.find((step) => !step.done)?.id ?? "candidates";
  const step: SetupStepId = isSetupStep(requested) ? requested : status === "DRAFT" ? firstMissing : "candidates";
  const index = steps.findIndex((s) => s.id === step);
  const go = (next: SetupStepId) => { const query = new URLSearchParams(params); query.set("step", next); setParams(query); document.querySelector(".workspace-content")?.scrollTo(0, 0); };
  const draft = status === "DRAFT";

  const paperStep = <div className="setup-paper">
    {can("exam.write") || can("paper.read") ? <AssessmentSetup/> : <EmptyState title="The question paper is for exam administrators" description="Your role on this exam does not include the question paper."/>}
  </div>;

  const candidatesStep = <>
    {canIssue && <section className="panel"><div className="panel-heading"><div><h2>Add candidates</h2><p>Paste a CSV with a unique candidate ID and a display name for each candidate.</p></div><Icon name="people"/></div><form className="panel-body" onSubmit={importRoster}><label htmlFor="roster-csv">Candidate CSV {dirty && <span className="unsaved-label">Unsaved</span>}</label><textarea id="roster-csv" className="csv-input" rows={4} spellCheck={false} value={csv} placeholder={`${ROSTER_HEADER}\nS1001,Ada Lovelace\nS1002,"Hopper, Grace"`} aria-invalid={csvProblems.length > 0} aria-describedby={csvProblems.length ? "roster-csv-help roster-csv-problems" : "roster-csv-help"} onChange={(e) => { setCsv(e.target.value); if (csvProblems.length) setCsvProblems([]); }}/>
      {csvProblems.length > 0 && <ul className="csv-problems" id="roster-csv-problems" role="alert">{csvProblems.map((problem) => <li key={problem} className="field-error">{problem}</li>)}</ul>}
      <div className="form-footer"><span className="field-help" id="roster-csv-help">First line: {ROSTER_HEADER}. Names containing commas can be quoted.</span><button disabled={!!busy || !dirty}>{busy === "import" ? "Importing…" : "Import candidates"}</button></div></form></section>}
    <section className="panel"><div className="panel-heading"><div><h2>Candidates and sign-in</h2>
      {canIssue && <p>Candidates sign in to the Phone-Proctor app with their User ID (their candidate ID) and a password from you. Generate sign-in details, then hand each candidate their slip.</p>}</div>
      <span className="heading-actions"><span className="muted">{roster.data ? plural(rows.length, "candidate") : "—"}{canIssue && rows.length > 0 ? ` · ${plural(withoutSignIn, "without sign-in details", "without sign-in details")}` : ""}</span>
      {canIssue && rows.length > 0 && withoutSignIn > 0 && <button className="button-primary" disabled={!!busy} onClick={() => setGenerateAsk(true)}>{busy === "generate" ? "Generating…" : "Generate sign-in details"}</button>}</span></div>
      <ErrorNotice error={roster.error} retry={roster.retry}/>{roster.loading ? <Loading label="Loading candidates…"/> : rows.length ? <div className="table-scroll setup-roster"><table><thead><tr><th>Candidate</th><th>User ID</th>{canIssue && <th>Sign-in</th>}{canIssue && <th><span className="sr-only">Actions</span></th>}</tr></thead><tbody>{rows.map((candidate) => <tr key={candidate.id}><td>{candidate.displayName}</td><td className="mono">{candidate.studentExternalId}</td>
        {canIssue && <td>{candidate.erasedAt ? "Erased" : signInLabel(candidate.sign_in)}</td>}
        {canIssue && <td>{!candidate.erasedAt && candidate.sign_in?.issued && <button className="button-small" disabled={!!busy} onClick={() => setResetFor(candidate)}>{busy === "reset:" + candidate.id ? "Resetting…" : "Reset password"}</button>}</td>}</tr>)}</tbody></table></div> : !roster.error && <EmptyState title="No candidates yet" description="Paste your roster above to add candidates to this exam."/>}
      {canIssue && rows.length > 0 && <details className="other-ways"><summary>Other ways to connect</summary>
        <p className="field-help">For managed laptops set up by IT, or when sign-in isn't possible: a laptop token connects a laptop once (the candidate types it in the app under Other ways to connect), and the candidate then enters a candidate code on the exam page (issue it in step 1, Question paper).</p>
        <div className="form-footer"><label>Candidate<select value={tokenCandidate} onChange={(e) => setTokenCandidate(e.target.value)}>
          <option value="">Select a candidate</option>{rows.filter((row) => !row.erasedAt).map((row) => <option key={row.id} value={row.id}>{row.displayName} ({row.studentExternalId})</option>)}</select></label>
          <button disabled={!!busy || !tokenCandidate} onClick={() => setTokenFor(rows.find((row) => row.id === tokenCandidate) ?? null)}>{busy && busy === tokenCandidate ? "Issuing…" : "Issue laptop token"}</button></div>
      </details>}</section>
  </>;

  const rulesStep = exam.data?.policy ? <section className="panel"><div className="panel-heading"><div><h2>Rules</h2><p>{exam.data.policy.immutable ? "These rules are locked: enrollment is open." : "What candidates are asked to allow, and what must hold before their exam can start. Candidates consent to each rule that is on."}</p></div><Icon name="shield"/></div>
    <PolicyEditor key={exam.data.policy.version} id={id} policy={exam.data.policy} editable={can("exam.write") && draft && !exam.data.policy.immutable} onChanged={changed} onDirtyChange={setPolicyDirty}/></section>
    : exam.loading ? <Loading label="Loading the rules…"/> : null;

  const openStep = <>
    <section className="panel"><div className="panel-heading"><div><h2>{draft ? "Open enrollment" : status === "OPEN" ? "Enrollment is open" : "This exam is closed"}</h2>
      <p>{draft ? "Opening lets candidates sign in and locks the rules and the question paper." : status === "OPEN" ? "Candidates can sign in. Start them from the Live tab or the Candidates tab." : "No one can join or start this exam. Results stay available."}</p></div>
      {can("exam.write") && draft && <button className="button-primary" disabled={!!busy || policyDirty} onClick={() => setConfirmation(true)}>{policyDirty ? "Save the rules first" : "Open enrollment"}</button>}</div>
      <ul className="setup-checklist">{steps.filter((s) => s.id !== "open").map((s) => <li key={s.id} className={s.done ? "is-done" : "is-missing"}>
        <span className="setup-check" aria-hidden="true">{s.done ? <Icon name="check" size={14}/> : <Icon name="alert" size={14}/>}</span>
        <span><strong>{s.label}</strong>{s.missing ? <small>{s.missing}</small> : <small>Done</small>}</span>
        {!s.done && <button className="button-small" onClick={() => go(s.id)}>Go to step</button>}</li>)}</ul>
      {paperMissing && draft && <p className="field-help panel-caption" data-testid="paper-missing"><Icon name="alert" size={14}/> No question paper yet. Add the questions in step 1 before opening enrollment, or confirm that this exam runs without one.</p>}
    </section>
    <ExamStaff examId={id} canManage={can("exam.write")}/>
    {status === "OPEN" && can("exam.end") && <CloseExam examId={id} title={exam.data?.title ?? ""} onClosed={async (message) => { setNotice(message); examList.reload(); await changed(); }}/>}
  </>;

  return <main className="setup-tab">
    <ol className="stepper" aria-label="Setup steps">{steps.map((s, i) => <li key={s.id}>
      <button className={`stepper-step ${s.id === step ? "active" : ""} ${s.done ? "is-done" : ""}`} aria-current={s.id === step ? "step" : undefined} onClick={() => go(s.id)}>
        <span className="stepper-index" aria-hidden="true">{s.done ? <Icon name="check" size={13}/> : i + 1}</span>
        <span className="stepper-text"><strong>{s.label}</strong><small>{s.missing ?? (s.id === "rules" ? (exam.data?.policy?.immutable ? "Locked" : "Review before opening") : "Done")}</small></span>
      </button></li>)}</ol>
    <ErrorNotice error={exam.error} retry={exam.retry}/><ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/>{notice}</div>}
    <div className={`setup-step setup-step-${step}`}>
      {step === "paper" ? paperStep : step === "candidates" ? candidatesStep : step === "rules" ? rulesStep : openStep}
    </div>
    <div className="stepper-nav">
      {index > 0 ? <button onClick={() => go(steps[index - 1].id)}><Icon name="back" size={15}/>{steps[index - 1].label}</button> : <span/>}
      {index < steps.length - 1 && <button onClick={() => go(steps[index + 1].id)}>Next: {steps[index + 1].label}<Icon name="arrow" size={15}/></button>}
    </div>
    {token && <TokenDialog token={token.token} candidate={token.candidate} onClose={() => setToken(null)}/>}
    {generateAsk && <ConfirmDialog title={`Generate sign-in details for ${plural(withoutSignIn, "candidate")}?`} description="Each candidate without sign-in details gets a password. The passwords are shown only now: download or print them before you close the next window. Candidates who already have sign-in details keep theirs." confirmLabel="Generate" busyLabel="Generating…" busy={busy === "generate"} onConfirm={() => void generateCredentials()} onCancel={() => setGenerateAsk(false)}/>}
    {resetFor && <ConfirmDialog title={`Reset the password for ${resetFor.displayName}?`} description="Their old password stops working at once, in every exam of your institution, and any sign-in lockout is cleared. A laptop they have already signed in on keeps working." confirmLabel="Reset password" busyLabel="Resetting…" busy={busy === "reset:" + resetFor.id} onConfirm={() => void resetCredential(resetFor)} onCancel={() => setResetFor(null)}/>}
    {issued && <IssuedDialog batch={issued} onClose={() => setIssued(null)}/>}
    {tokenFor && <ConfirmDialog title={`Issue a laptop token for ${tokenFor.displayName}?`} description="The token works once and links this candidate to their laptop. Share it only with this candidate." confirmLabel="Issue laptop token" busyLabel="Issuing…" busy={busy === tokenFor.id} onConfirm={() => void issueToken(tokenFor)} onCancel={() => setTokenFor(null)}/>}
    {confirmation && <ConfirmDialog title="Open enrollment?" description={paperMissing ? "This exam has no question paper. Opening locks the rules, and a paper can't be added afterwards." : "This locks the rules and the question paper."}
      confirmLabel={paperMissing ? "Open without a paper" : "Open enrollment"} busyLabel="Opening…" busy={busy === "open"} confirmDisabled={paperMissing && !openWithoutPaper}
      onConfirm={() => void open()} onCancel={() => { setConfirmation(false); setOpenWithoutPaper(false); }}>
      {paperMissing && <label className="dialog-check"><input type="checkbox" checked={openWithoutPaper} onChange={(e) => setOpenWithoutPaper(e.target.checked)}/><span>Open without a question paper. Candidates won't answer questions in Phone-Proctor.</span></label>}
    </ConfirmDialog>}
  </main>;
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

const capabilityLabels: Record<string, { title: string; description: string }> = {
  camera: { title: "Camera", description: "Watch the candidate's face and room through the laptop webcam." },
  screen: { title: "Live screen", description: "Candidates share one display; staff see it live." },
  phone_evidence: { title: "Phone evidence", description: "A paired phone films the desk and sends evidence." },
  lockdown: { title: "Lock the laptop during the exam (Windows)", description: "While the exam runs, the Windows desktop app blocks Alt+Tab, the Windows key and other ways out of the exam window, keeps it in front and reports attempts. Released when the exam is paused or ends. Narrator, Magnifier and the On-Screen Keyboard stay available. Mac laptops are not locked; leaving the exam window is still reported." },
  prechecks: { title: "Checks before the exam", description: "ID, room, desk and phone placement are checked before the exam can start." },
  network_lock_required: { title: "Block other internet access on the laptop during the exam (Windows)",
    description: "Only the exam app can reach the internet. Laptops that can't apply the block (macOS, Windows without the installer) can't start." },
  hotspot_required: { title: "Require the laptop to use the phone's hotspot",
    description: "The laptop must be on the candidate's phone hotspot to start; staff are alerted if it leaves." },
};
/** Settings the server knows but the console does not offer (not available yet): kept as they are when saving. */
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
  return <div className="policy-editor"><ErrorNotice error={error}/><div className="capability-grid">{Object.entries(capabilityLabels).map(([key, label]) => <label className="capability-option" key={key}><input type="checkbox" checked={values[key]} disabled={!editable || busy} onChange={(e) => setValues({ ...values, [key]: e.target.checked })}/><span><strong>{label.title}</strong><small>{label.description}</small></span><span className="capability-state">{values[key] ? "On" : "Off"}</span></label>)}</div><div className="form-footer"><span className="field-help">{policy.immutable ? "Locked. Rules cannot change after enrollment opens." : dirty ? "Unsaved changes. Save the rules before opening enrollment." : "Saved. Candidates are asked to consent to each rule that is on."}</span>{editable && <button disabled={!dirty || busy} onClick={() => setConfirm(true)}>{busy ? "Saving…" : "Save rules"}</button>}</div>{confirm && <ConfirmDialog title="Save the rules?" description="These rules decide what candidates are asked to consent to. Review every rule that is on before saving." confirmLabel="Save rules" busyLabel="Saving…" busy={busy} onConfirm={() => void save()} onCancel={() => setConfirm(false)}/>}</div>;
}
