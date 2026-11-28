import React from "react";
import { api, getCsrf, ApiError } from "../api/client";
import { needsStepUp, verifyIdentity } from "../step-up";
import { ConfirmDialog, ErrorNotice, Icon, Loading, PageHeader, useResource } from "../components/ui";
import { loadAllExams, type Exam } from "../exams";
import "../components/exam-tools.css";
import { daysLabel, erasureExpired, erasureRequest, lastRunLine, PRIVACY_GUIDE_URL, RETENTION_FIELDS, retentionProblems,
  type ErasureReason, type RetentionPolicy, type RetentionView } from "../privacy";

// GET /exams/:id/enrollments (#142): guardianConsentRef only for roster.import or privacy.manage.
type Enrollment = { id: string; studentExternalId: string; displayName: string; minor?: boolean; guardian_consent_recorded?: boolean; guardianConsentRef?: string; erasedAt?: number | null };
type Preview = { totals: { sessions: number; media_assets: number; media_bytes: number; ai_episodes: number; triage_items: number };
  blocked: { session_id: string; blocked: string }[]; upcoming_sessions: number; next_due_at: string | null; open_exams: number };
type AuditItem = { id: string; at: string | null; actor_id: string | null; action: string; payload: Record<string, unknown> };

const when = (value: string | number | null | undefined) => value ? new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—";

/** Verify identity in place (development) or at the identity provider, then retry `action`. */
function useStepUp() {
  const [needed, setNeeded] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const run = async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    try { const result = await action(); setNeeded(false); return result; }
    catch (error) { if (needsStepUp(error)) { setNeeded(true); return undefined; } throw error; }
  };
  const verify = async () => { setBusy(true); try { if (await verifyIdentity() === "verified") setNeeded(false); } finally { setBusy(false); } };
  const notice = needed ? <div className="notice notice-warning" role="alert"><Icon name="lock"/><span>Verify your identity, then try again.</span>
    <button className="button-small" disabled={busy} onClick={() => void verify()}>{busy ? "Verifying…" : "Verify identity"}</button></div> : null;
  return { run, notice };
}

function RetentionSettings({ view, onSaved }: { view: RetentionView; onSaved: () => void }) {
  const [draft, setDraft] = React.useState<RetentionPolicy>(view.policy);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  const [saved, setSaved] = React.useState(false);
  const stepUp = useStepUp();
  const problems = retentionProblems(draft, view.bounds);
  const dirty = RETENTION_FIELDS.some(({ key }) => draft[key] !== view.policy[key]);
  async function save(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(null); setSaved(false);
    try {
      const result = await stepUp.run(() => api("/api/v1/retention", { method: "PUT", body: JSON.stringify(draft) }));
      if (result) { setSaved(true); onSaved(); }
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return <section className="panel">
    <div className="panel-heading"><div><h2>Retention</h2><p>How long evidence and the access log are kept. Periods count from when the exam closes. {view.customized ? `Changed ${when(view.updated_at)}.` : "Platform defaults."}</p></div></div>
    <form className="panel-body form-stack" onSubmit={(e) => void save(e)} noValidate>
      {RETENTION_FIELDS.map(({ key, label, help }) => <label key={key}>{label}
        <span className="input-suffix"><input type="number" inputMode="numeric" min={view.bounds[key][0]} max={view.bounds[key][1]} value={Number.isFinite(draft[key]) ? draft[key] : ""}
          aria-invalid={!!problems[key]} aria-describedby={`${key}-unit ${key}-help`} onChange={(e) => setDraft({ ...draft, [key]: e.target.value === "" ? NaN : Number(e.target.value) })}/><span id={`${key}-unit`}>days</span></span>
        <span className="field-help" id={`${key}-help`}>{problems[key] || `${help} Default ${daysLabel(view.defaults[key])}.`}</span></label>)}
      <ul className="dialog-list">
        <li>Live views are watched as they happen and never stored.</li>
        <li>The identity check keeps a face template (embedding) only in the AI worker's memory, never stored, and deletes it when the candidate's exam ends or the exam closes. Voice templates are not collected.</li>
        <li>Nothing is deleted while a session is under legal hold or an appeal is undecided.</li>
      </ul>
      {stepUp.notice}<ErrorNotice error={error}/>
      {saved && <div className="notice notice-success" role="status"><Icon name="check"/>Retention settings saved. The change is in the access log.</div>}
      <div className="heading-actions"><button className="button-primary" disabled={busy || !dirty || Object.keys(problems).length > 0}>{busy ? "Saving…" : "Save retention"}</button>
        {dirty && <button type="button" onClick={() => setDraft(view.policy)}>Undo changes</button>}</div>
    </form>
  </section>;
}

function RetentionRunPanel({ view }: { view: RetentionView }) {
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  async function load() {
    setLoading(true); setError(null);
    try { setPreview(await api("/api/v1/retention/preview")); } catch (e) { setError(e); } finally { setLoading(false); }
  }
  const run = view.last_run;
  const totals = preview?.totals;
  return <section className="panel">
    <div className="panel-heading"><div><h2>Retention job</h2><p>{view.job_enabled ? "Runs at most once an hour and records each deletion batch in the access log." : "Automatic deletion is turned off on this server. Ask your platform operator to turn it on."}</p></div>
      <button disabled={loading} onClick={() => void load()}><Icon name="search" size={16}/>{loading ? "Checking…" : "Preview deletions"}</button></div>
    <div className="panel-body form-stack">
      <p>{lastRunLine(run, when)}</p>
      <ErrorNotice error={error}/>
      {totals && preview && <p role="status">
        If the job ran now it would delete the evidence of {totals.sessions} {totals.sessions === 1 ? "session" : "sessions"} ({totals.media_assets} files, {totals.triage_items} queue items).
        {preview.blocked.length ? ` ${preview.blocked.length} kept for a legal hold or appeal.` : ""}
        {preview.next_due_at ? ` Next due: ${when(preview.next_due_at)}.` : ""}
        {preview.open_exams ? ` ${preview.open_exams} open ${preview.open_exams === 1 ? "exam is" : "exams are"} not counting yet.` : ""}</p>}
    </div>
  </section>;
}

async function downloadExport(enrollment: Enrollment, includeImages: boolean) {
  const response = await fetch(`/api/v1/enrollments/${enrollment.id}/export`, { method: "POST", credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": getCsrf() }, body: JSON.stringify({ include_images: includeImages }) });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(response.status, body.code || "REQUEST_FAILED", body.error || "The export could not be created.");
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url; link.download = `candidate-${enrollment.studentExternalId.replace(/[^A-Za-z0-9_-]/g, "_")}.zip`;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function DataRequests() {
  const exams = useResource<Exam[]>(() => loadAllExams(), []);
  const [examId, setExamId] = React.useState("");
  const roster = useResource<{ items: Enrollment[] } | null>(() => examId ? api(`/api/v1/exams/${examId}/enrollments`) : Promise.resolve(null), [examId]);
  const [enrollmentId, setEnrollmentId] = React.useState("");
  const enrollment = roster.data?.items.find((e) => e.id === enrollmentId);
  const [images, setImages] = React.useState(false);
  const [reason, setReason] = React.useState<ErasureReason>("verified_request");
  const [requestRef, setRequestRef] = React.useState("");
  const [busy, setBusy] = React.useState("");
  const [error, setError] = React.useState<unknown>(null);
  const [notice, setNotice] = React.useState("");
  const [pending, setPending] = React.useState<{ token: string; expires_at: string; summary: Record<string, unknown> } | null>(null);
  const stepUp = useStepUp();
  async function exportData() {
    if (!enrollment) return;
    setBusy("export"); setError(null); setNotice("");
    try { const done = await stepUp.run(async () => { await downloadExport(enrollment, images); return true; }); if (done) setNotice("Export downloaded. The export is recorded in the access log."); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function previewErasure() {
    if (!enrollment) return;
    const body = erasureRequest(reason, requestRef);
    if (typeof body === "string") { setError(new Error(body)); return; }
    setBusy("preview"); setError(null); setNotice("");
    try { const result = await stepUp.run(() => api(`/api/v1/enrollments/${enrollment.id}/erasure/preview`, { method: "POST", body: JSON.stringify(body) })); if (result) setPending(result); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function confirmErasure() {
    if (!enrollment || !pending) return;
    if (erasureExpired(pending.expires_at)) { setPending(null); setError(new Error("The confirmation expired. Preview the erasure again.")); return; }
    setBusy("erase"); setError(null);
    try {
      await api(`/api/v1/enrollments/${enrollment.id}/erasure/confirm`, { method: "POST", body: JSON.stringify({ token: pending.token }) });
      setPending(null); setNotice("The candidate's data was erased. The roster keeps an anonymous entry."); setEnrollmentId(""); roster.retry();
    } catch (e) { setPending(null); setError(e); } finally { setBusy(""); }
  }
  return <section className="panel">
    <div className="panel-heading"><div><h2>Candidate data requests</h2><p>Export a candidate's data, or erase it after retention or on a verified request. Both need recent identity verification and are recorded in the access log.</p></div></div>
    <div className="panel-body form-stack">
      <label>Exam<select value={examId} onChange={(e) => { setExamId(e.target.value); setEnrollmentId(""); }}>
        <option value="">{exams.loading ? "Loading exams…" : "Choose an exam"}</option>
        {(exams.data || []).map((exam) => <option key={exam.id} value={exam.id}>{exam.code} · {exam.title}</option>)}</select></label>
      <label>Candidate<select value={enrollmentId} disabled={!examId} onChange={(e) => setEnrollmentId(e.target.value)}>
        <option value="">{roster.loading && examId ? "Loading candidates…" : "Choose a candidate"}</option>
        {(roster.data?.items || []).filter((e) => !e.erasedAt).map((e) => <option key={e.id} value={e.id}>{e.displayName} ({e.studentExternalId}){e.minor ? " · under 18" : ""}</option>)}</select></label>
      <fieldset className="form-stack"><legend>Export</legend>
        <label className="dialog-check"><input type="checkbox" checked={images} onChange={(e) => setImages(e.target.checked)}/><span>Include evidence images (otherwise only their list and fingerprints)</span></label>
        <div className="heading-actions"><button disabled={!enrollment || !!busy} onClick={() => void exportData()}>{busy === "export" ? "Preparing…" : "Download export"}</button></div></fieldset>
      <fieldset className="form-stack"><legend>Erase</legend>
        <label>Reason<select value={reason} onChange={(e) => setReason(e.target.value as ErasureReason)}>
          <option value="verified_request">Verified request from the candidate or guardian</option>
          <option value="retention_expired">Retention period has ended</option></select></label>
        <label>Request reference<input value={requestRef} maxLength={200} onChange={(e) => setRequestRef(e.target.value)} placeholder="Your institution's ticket or letter number"/>
          <span className="field-help">Stored only as a fingerprint in the access log.</span></label>
        <div className="heading-actions"><button className="button-danger-quiet" disabled={!enrollment || !!busy} onClick={() => void previewErasure()}>{busy === "preview" ? "Checking…" : "Review erasure"}</button></div></fieldset>
      {stepUp.notice}<ErrorNotice error={error}/>
      {notice && <div className="notice notice-success" role="status"><Icon name="check"/>{notice}</div>}
    </div>
    {pending && enrollment && <ConfirmDialog danger title={`Erase ${enrollment.displayName}'s data?`} busy={busy === "erase"} busyLabel="Erasing…"
      description={`This can't be undone. Confirm before ${when(pending.expires_at)}, or start again.`} confirmLabel="Erase permanently"
      onConfirm={() => void confirmErasure()} onCancel={() => setPending(null)}>
      <ul className="dialog-list">
        <li>{String(pending.summary.evidence_files ?? 0)} evidence files, {String(pending.summary.triage_items ?? 0)} queue items and {String(pending.summary.findings ?? 0)} findings</li>
        <li>{String(pending.summary.consent_records ?? 0)} consent records, answers and the session timeline</li>
        <li>{String(pending.summary.prechecks ?? 0)} pre-exam checks, with their notes and redo reasons</li>
        <li>Kept: an anonymous roster entry and access-log entries that contain no personal data.</li>
      </ul>
    </ConfirmDialog>}
  </section>;
}

function AccessLog() {
  const [items, setItems] = React.useState<AuditItem[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [action, setAction] = React.useState("evidence.*");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  async function load(reset: boolean) {
    setLoading(true); setError(null);
    try {
      const query = new URLSearchParams({ limit: "25", ...(action ? { action } : {}), ...(!reset && cursor ? { cursor } : {}) });
      const page = await api("/api/v1/audit?" + query.toString());
      setItems(reset ? page.items : [...items, ...page.items]); setCursor(page.next_cursor);
    } catch (e) { setError(e); } finally { setLoading(false); }
  }
  React.useEffect(() => { void load(true); }, [action]);
  return <section className="panel">
    <div className="panel-heading"><div><h2>Access log</h2><p>Evidence views, exports, erasures and retention runs, newest first.</p></div>
      <select aria-label="Filter the access log" value={action} onChange={(e) => setAction(e.target.value)}>
        <option value="evidence.*">Evidence views</option><option value="privacy.*">Exports</option><option value="candidate.*">Erasures</option>
        <option value="retention.*">Retention</option><option value="consent.*">Consent</option><option value="">Everything</option></select></div>
    <div className="panel-body">
      <ErrorNotice error={error} retry={() => void load(true)}/>
      {!items.length && !loading ? <p className="muted">No entries.</p> : <ul className="row-list">{items.map((item) =>
        <li key={item.id}><div><strong>{item.action}</strong><small>{when(item.at)}{item.actor_id ? ` · staff ${item.actor_id.slice(0, 8)}` : " · system"}</small></div></li>)}</ul>}
      {cursor && <button disabled={loading} onClick={() => void load(false)}>{loading ? "Loading…" : "Load more"}</button>}
    </div>
  </section>;
}

export function Privacy() {
  const view = useResource<RetentionView>(() => api("/api/v1/retention"));
  return <main>
    <PageHeader title="Privacy" description="Your institution decides what is kept and for how long. Phone-Proctor stores exam data in India and deletes it on this schedule."/>
    <ErrorNotice error={view.error} retry={view.retry}/>
    {view.loading && !view.data ? <Loading label="Loading privacy settings…"/> : view.data && <>
      <RetentionSettings key={JSON.stringify(view.data.policy)} view={view.data} onSaved={view.retry}/>
      <RetentionRunPanel view={view.data}/>
      <DataRequests/>
      <AccessLog/>
    </>}
    <p className="workspace-footnote">Roles, what each device collects and the breach runbook are described in the <a className="text-link" href={PRIVACY_GUIDE_URL} target="_blank" rel="noopener noreferrer">privacy guide for institutions</a>.</p>
  </main>;
}
