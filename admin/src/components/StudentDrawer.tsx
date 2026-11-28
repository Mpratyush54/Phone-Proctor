import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "./ui";
import { shortReference, statusLabel } from "../labels";
import { needsRefresh, usePush } from "../push";
import { ObservationMedia } from "./ObservationMedia";
import { PhoneCameras } from "./PhoneCameras";
import { ChecksPanel } from "./ChecksPanel";
import { EvidencePanel } from "./EvidenceMedia";
import { useUnsavedChanges } from "../unsaved";
import { buildTimeline, linkTimeline, type ServerEvent } from "../timeline";
import { controlUnavailableReason, sessionNotice } from "../desk-status";
import type { QueueList } from "../queue";
type SessionData = { my_permissions?: string[]; candidate?: { display_name?: string; student_external_id?: string }; server_events?: ServerEvent[]; phone_evidence_enabled?: boolean; assessment_ready: boolean; legal_hold?: boolean; session: { id: string; examId: string; desired: string; observed: string; connectivity: string; attention: string; controlGen: number; claimOwner?: string; claimUntil?: number }; commands: Array<{ id: string; type: string; status: string; expectedObserved?: string; createdAt?: number; result?: { ok?: boolean; observed?: string; reason?: string } }>; events: Array<{ seq: number; payload: Record<string, unknown> }> };
const names: Record<string, string> = { EXAM_START: "Start exam", EXAM_PAUSE: "Pause exam", EXAM_RESUME: "Resume exam", EXAM_END: "End exam", WARN: "Send message", RECOVER: "Let candidate continue" };
const busyNames: Record<string, string> = { EXAM_START: "Starting…", EXAM_PAUSE: "Pausing…", EXAM_RESUME: "Resuming…", EXAM_END: "Ending…", WARN: "Sending…", RECOVER: "Approving…" };
const tabs = [{ id: "timeline", label: "Timeline" }, { id: "commands", label: "Requests" }, { id: "media", label: "Phone and snapshots" }] as const;
const lifecycle = ["EXAM_START", "START", "EXAM_PAUSE", "PAUSE", "EXAM_RESUME", "RESUME", "EXAM_END", "END", "KICK"];

function transition(data: SessionData | null) {
  if (!data) return;
  const { desired, observed } = data.session;
  const latest = [...data.commands].reverse().find((row) => lifecycle.includes(row.type) && row.expectedObserved === desired);
  if (latest && ["accepted", "dispatched"].includes(latest.status)) return;
  const retry = latest && ["expired", "failed"].includes(latest.status);
  if (["READY", "DEGRADED"].includes(desired) || retry && desired === "IN_EXAM" && ["READY", "DEGRADED"].includes(observed) && ["START", "EXAM_START"].includes(latest.type)) return "EXAM_START";
  if (desired === "PAUSED" && observed === "IN_EXAM") return retry ? "EXAM_PAUSE" : undefined;
  if (desired === "PAUSED" || retry && desired === "IN_EXAM" && observed === "PAUSED") return "EXAM_RESUME";
  if (desired === "IN_EXAM" && observed === "DEGRADED") return "RECOVER";
  if (desired === "IN_EXAM" && observed === "IN_EXAM") return "EXAM_PAUSE";
}

function receipt(row: SessionData["commands"][number]) {
  if (row.result?.reason) return row.result.reason;
  if (["accepted", "dispatched"].includes(row.status)) return "Waiting for the laptop";
  if (row.status === "expired") return "The laptop didn't respond in time";
  if (row.status === "failed") return "The laptop couldn't apply it";
  return "Confirmed by device";
}
export function StudentDrawer() {
  const { id = "" } = useParams(); const auth = useAuth();
  const detail = useResource<SessionData>(() => api(`/api/v1/sessions/${id}`), [id]);
  const [tab, setTab] = React.useState<(typeof tabs)[number]["id"]>("timeline"); const [command, setCommand] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(""); const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState(""); const [note, setNote] = React.useState("");
  const [warning, setWarning] = React.useState(""); const [holdConfirm, setHoldConfirm] = React.useState(false);
  const keys = React.useRef(new Map<string, string>());
  useUnsavedChanges(!!note.trim());
  // Timeline and command receipts: pushed (session.<id>), polled every 5 s while push is down.
  usePush(id ? { topic: `session.${id}` } : null, (event) => { if (needsRefresh(event)) detail.refresh(); },
    { poll: detail.refresh, intervalMs: 5000, immediate: false });
  const candidateName = detail.data?.candidate?.display_name;
  const session = detail.data?.session; const terminal = session?.desired === "ENDED" || session?.observed === "ENDED";
  const action = transition(detail.data);
  // The candidate's open queue items: an automatic resume's interrupted time links to its review item (#134).
  const examId = session?.examId;
  const autoResumed = !!detail.data?.server_events?.some((event) => event.event_type === "LAPTOP_AUTO_RESUMED");
  const queue = useResource<QueueList | null>(() => examId && autoResumed && auth.can("session.live_view")
    ? api(`/api/v1/exams/${examId}/queue?status=open`).catch(() => null) : Promise.resolve(null), [examId, autoResumed]);
  React.useEffect(() => { if (autoResumed) queue.refresh(); }, [detail.data]);
  const timeline = React.useMemo(() => linkTimeline(buildTimeline(detail.data?.server_events, detail.data?.events), queue.data?.items, id, examId ?? ""), [detail.data, queue.data, id, examId]);
  const pendingRequest = !!detail.data?.commands.some((c) => lifecycle.includes(c.type) && ["accepted", "dispatched"].includes(c.status));
  const stateNotice = session ? sessionNotice({ desired: session.desired, observed: session.observed, connectivity: session.connectivity, pendingRequest }) : null;
  // Actions follow the roles assigned on this candidate's exam (the server's my_permissions), not organisation roles.
  const can = (permission: string) => detail.data?.my_permissions ? detail.data.my_permissions.includes(permission) : auth.can(permission);
  async function send() {
    if (!command || busy) return; setBusy(command); setError(null); setNotice("");
    const key = keys.current.get(command) || crypto.randomUUID(); keys.current.set(command, key);
    try { const result = await api(`/api/v1/sessions/${id}/commands`, { method: "POST", body: JSON.stringify({ type: command === "RECOVER" ? "EXAM_RESUME" : command, idempotency_key: key, body: command === "RECOVER" ? { expected_control_generation: session?.controlGen } : command === "WARN" && warning.trim() ? { message: warning.trim() } : {} }) }); keys.current.delete(command); if (command === "WARN") setWarning(""); setNotice(`${names[command]}: ${statusLabel(result.status).toLowerCase()}. The status updates once the laptop confirms it.`); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); setCommand(null); }
  }
  async function stepUp() {
    setBusy("verify"); setError(null);
    try { const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" }); if (result.url) window.location.assign(result.url); else setNotice("Identity verified. You can now end the exam."); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function placeHold() {
    setBusy("hold"); setError(null); setNotice("");
    try { await api(`/api/v1/sessions/${id}/legal-hold`, { method: "POST", body: "{}" }); setNotice("Legal hold placed. Evidence for this session is protected from retention deletion."); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); setHoldConfirm(false); }
  }
  async function claim() {
    setBusy("claim"); setError(null);
    try { await api(`/api/v1/sessions/${id}/claim`, { method: "POST", body: "{}" }); setNotice("You're handling this candidate for the next 30 seconds. Renew to keep it."); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function addFinding(e: React.FormEvent) {
    e.preventDefault(); setBusy("finding"); setError(null);
    try { await api(`/api/v1/sessions/${id}/findings`, { method: "POST", body: JSON.stringify({ label: note.trim() }) }); setNote(""); setNotice("Finding recorded. It now awaits review by two reviewers."); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  return <main>{session && <Link className="back-link" to={`/exams/${session.examId}`}><Icon name="back" size={15}/>Live desk</Link>}<PageHeader eyebrow="Candidate" title={candidateName || (detail.data ? "Unnamed candidate" : "Candidate")} description={[detail.data?.candidate?.student_external_id ? `Candidate ID ${detail.data.candidate.student_external_id}` : "", session ? `Reference ${shortReference(session.id)}` : ""].filter(Boolean).join(" · ") || undefined} actions={<button disabled={detail.loading} onClick={detail.retry}><Icon name="refresh" size={16}/>Refresh</button>}/>
    <ErrorNotice error={detail.error} retry={detail.retry}/><ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    {detail.loading && !detail.data ? <Loading label="Loading candidate…"/> : session && <>
    <div className="exam-state-rail"><div><span>Requested</span><Status value={session.desired}/></div><div><span>Laptop reports</span><Status value={session.observed}/></div><div><span>Connection</span><Status value={session.connectivity}/></div></div>
    {stateNotice && <div className={stateNotice.tone === "warning" ? "notice notice-warning" : "notice"} role="status"><Icon name="alert"/><span>{stateNotice.text}</span></div>}
    <section className="panel"><div className="panel-heading"><div><h2>Exam controls</h2><p>{terminal ? "This exam has ended and can no longer be changed." : "Every action is recorded with your name and the time."}</p></div></div><div className="control-actions">
      {can("session.command") && action && <button className="button-primary" disabled={!!busy || terminal || (action !== "EXAM_PAUSE" && !detail.data?.assessment_ready)} onClick={() => setCommand(action)}>{names[action]}</button>}
      {can("session.warn") && <button disabled={!!busy || terminal} onClick={() => setCommand("WARN")}>Send message</button>}
      {can("assignment.claim") && <button disabled={!!busy || terminal} onClick={() => void claim()}>{busy === "claim" ? "Claiming…" : session.claimOwner === auth.staff?.user_id && (session.claimUntil || 0) > Date.now() ? "Keep handling" : "Handle this candidate"}</button>}
      {(can("exam.end") || can("evidence.hold")) && <button disabled={!!busy} onClick={() => void stepUp()}><Icon name="lock" size={14}/>{busy === "verify" ? "Verifying…" : "Verify identity"}</button>}
      {can("exam.end") && <button className="button-danger-quiet" disabled={!!busy || terminal} onClick={() => setCommand("EXAM_END")}>End exam</button>}
      {can("evidence.hold") && (detail.data?.legal_hold ? <Status value="Legal hold"/> : <button disabled={!!busy} onClick={() => setHoldConfirm(true)}>Place legal hold</button>)}
    </div>{action && action !== "EXAM_PAUSE" && !detail.data?.assessment_ready && !terminal && <p className="panel-caption">{controlUnavailableReason(action, session)}</p>}{session.claimOwner && <p className="panel-caption">Handled by {session.claimOwner === auth.staff?.user_id ? "you" : "another invigilator"} · {(session.claimUntil || 0) > Date.now() ? "until " + new Date(session.claimUntil!).toLocaleTimeString() : "expired"}</p>}</section>
    <ChecksPanel sessionId={id} examId={session.examId} terminal={terminal}/>
    <EvidencePanel sessionId={id}/>
    <div className="page-tabs" role="tablist" aria-label="Candidate details" onKeyDown={(event) => {
      const index = tabs.findIndex((t) => t.id === tab);
      const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
      if (next < 0) return; event.preventDefault(); setTab(tabs[next].id); document.getElementById(`tab-${tabs[next].id}`)?.focus();
    }}>{tabs.map((t) => <button key={t.id} id={`tab-${t.id}`} role="tab" aria-selected={tab === t.id} aria-controls={`panel-${t.id}`} tabIndex={tab === t.id ? 0 : -1} onClick={() => setTab(t.id)}>{t.label}{t.id === "timeline" && <span className="count">{timeline.length}</span>}{t.id === "commands" && <span className="count">{detail.data?.commands.length || 0}</span>}</button>)}</div>
    <section className="panel" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} tabIndex={0}>{tab === "timeline" ? timeline.length ? <ol className="timeline">{timeline.map((entry) => <li className="timeline-event" key={entry.key}><span className="timeline-dot"/><div><strong>{entry.title}</strong><span className="muted">{entry.at != null ? new Date(entry.at).toLocaleTimeString() : "Time not reported"}{entry.source === "laptop" ? " · from the laptop" : ""}</span>{entry.text && <p>{entry.text}</p>}{entry.link && <Link className="text-link" to={entry.link.to}>{entry.link.label}</Link>}</div></li>)}</ol>
      : <EmptyState title="Nothing recorded yet" description="Events appear here once the candidate's laptop starts reporting."/> : tab === "commands" ? detail.data?.commands.length ? <div className="table-scroll"><table><thead><tr><th>Request</th><th>Sent</th><th>Status</th><th>Laptop result</th></tr></thead><tbody>{[...detail.data.commands].reverse().map((c) => <tr key={c.id}><td>{names[c.type] || c.type}</td><td>{c.createdAt ? new Date(c.createdAt).toLocaleTimeString() : "Unknown"}</td><td><Status value={c.status}/></td><td>{c.result?.observed && <Status value={c.result.observed}/>} {(!c.result?.observed || c.status === "failed") && <span className="muted">{receipt(c)}</span>}</td></tr>)}</tbody></table></div> : <EmptyState title="No requests yet" description="Requests you send to the laptop, and its confirmations, appear here."/> : <><PhoneCameras examId={session.examId} sessionId={id} active={!terminal}/><ObservationMedia id={id} terminal={terminal} pairingEnabled={detail.data?.phone_evidence_enabled === true} canPair={can("session.command")}/></>}</section>
    {can("review.annotate") && <section className="panel"><div className="panel-heading"><div><h2>Record a finding</h2><p>Describe what you observed. Two reviewers decide whether it stands.</p></div></div><form className="panel-body" onSubmit={addFinding}><label htmlFor="finding-note">What you observed</label><textarea id="finding-note" required maxLength={2000} rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Describe what happened and where in the evidence to look…"/><div className="form-footer"><span className="field-help">Describe what you saw, not intent. One signal is never a verdict.</span><button className="button-primary" disabled={!!busy || !note.trim()}>{busy === "finding" ? "Recording…" : "Record finding"}</button></div></form></section>}
    </>}
    {holdConfirm && <ConfirmDialog title="Place a legal hold?" description="This candidate's evidence will be kept and excluded from retention deletion until the hold is released. The action is recorded, and you need to have verified your identity recently." confirmLabel="Place legal hold" busyLabel="Placing hold…" busy={busy === "hold"} onConfirm={() => void placeHold()} onCancel={() => setHoldConfirm(false)}/>}
    {command && <ConfirmDialog title={names[command] + "?"} description={command === "EXAM_END" ? "This permanently ends the candidate's exam. It can't be restarted. You need to have verified your identity recently." : command === "RECOVER" ? "The candidate's laptop reconnected after an interruption. It runs its checks again before the exam continues, and lost time is added back. This applies to this interruption only." : "The request is sent to the candidate's laptop. Requests shows when the laptop confirms it."} confirmLabel={names[command]} busyLabel={busyNames[command]} danger={command === "EXAM_END"} busy={!!busy} onConfirm={() => void send()} onCancel={() => setCommand(null)}>{command === "WARN" && <label className="form-stack">Message to the candidate<textarea maxLength={500} rows={3} value={warning} onChange={(e) => setWarning(e.target.value)} placeholder="For example: Keep your eyes on your own screen."/><span className="field-help">Shown on the candidate's laptop. Leave empty to send a standard reminder to follow the exam rules.</span></label>}</ConfirmDialog>}
  </main>;
}
