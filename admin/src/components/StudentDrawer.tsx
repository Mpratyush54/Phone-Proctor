import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "./ui";
import { plural, statusLabel } from "../labels";
import { needsRefresh, usePush } from "../push";
import { ObservationMedia } from "./ObservationMedia";
import { PhoneCameras } from "./PhoneCameras";
import { SLOT_LABELS } from "../livekit-view";
import { ChecksPanel } from "./ChecksPanel";
import { EvidencePanel } from "./EvidenceMedia";
import { describeReasons, stepName } from "../checks";
import { useUnsavedChanges } from "../unsaved";
import { FINDING_LABELS, describeFindingDetails, type FindingDetailValue } from "../queue";
type ServerEvent = { id: number; at: number; event_type: string; details?: Record<string, unknown> };
type SessionData = { my_permissions?: string[]; candidate?: { display_name?: string; student_external_id?: string }; server_events?: ServerEvent[]; phone_evidence_enabled?: boolean; assessment_ready: boolean; legal_hold?: boolean; session: { id: string; examId: string; desired: string; observed: string; connectivity: string; attention: string; controlGen: number; claimOwner?: string; claimUntil?: number }; commands: Array<{ id: string; type: string; status: string; expectedObserved?: string; createdAt?: number; result?: { ok?: boolean; observed?: string; reason?: string } }>; events: Array<{ seq: number; payload: Record<string, unknown> }> };
const names: Record<string, string> = { EXAM_START: "Start exam", EXAM_PAUSE: "Pause exam", EXAM_RESUME: "Resume exam", EXAM_END: "End exam", WARN: "Send message", RECOVER: "Let candidate continue" };
const busyNames: Record<string, string> = { EXAM_START: "Starting…", EXAM_PAUSE: "Pausing…", EXAM_RESUME: "Resuming…", EXAM_END: "Ending…", WARN: "Sending…", RECOVER: "Approving…" };
const tabs = [{ id: "timeline", label: "Timeline" }, { id: "commands", label: "Requests" }, { id: "media", label: "Phone and snapshots" }] as const;
const serverEventLabels: Record<string, string> = {
  DISCONNECTED: "Laptop disconnected", RECONNECTED: "Laptop reconnected", PHONE_LOST: "Phone stopped responding",
  PHONE_RESTORED: "Phone responding again", PHONE_UNPAIRED: "Phone unpaired by the candidate",
  EXAM_CLOCK_STOPPED: "Exam clock stopped", EXAM_CLOCK_ADJUSTED: "Exam time added back",
  STREAM_LOST: "Live stream stopped", STREAM_RESTORED: "Live stream restored",
  AI_FLAG: "Automatic check", PLACEMENT_ACCEPTED: "Phone placement accepted",
  CHECK_STARTED: "Check started", CHECK_SUBMITTED: "Check sent", CHECK_PASSED: "Check passed", CHECK_NEEDS_REVIEW: "Check needs review",
  CHECK_FAILED: "Check not passed", CHECK_APPROVED: "Check approved", CHECK_REDO: "Asked to redo a check",
};
const streamNames: Record<string, string> = { "laptop:camera": "Webcam", "laptop:screen_share": "Screen share", "laptop:microphone": "Microphone",
  "phone:camera": SLOT_LABELS.phone, "phone:front": SLOT_LABELS.phoneFront };
const clockReasons: Record<string, string> = {
  paused_by_staff: "paused by staff", device_offline: "laptop offline", device_interrupted: "laptop interrupted", server_unavailable: "exam service unavailable",
  supervision_lost: "live supervision lost",
};
function describeServerEvent(event: ServerEvent) {
  const d = event.details || {};
  if (event.event_type === "EXAM_CLOCK_ADJUSTED") return `${plural(Math.round(Number(d.credited_ms || 0) / 1000), "second")} added back (${clockReasons[String(d.reason)] || "interruption"})${d.cap_reached ? ". The extension limit was reached." : "."}`;
  if (event.event_type === "EXAM_CLOCK_STOPPED") return `Clock stopped: ${clockReasons[String(d.reason)] || "interruption"}.`;
  if (event.event_type === "STREAM_LOST") return `${streamNames[String(d.stream)] || "Stream"} stopped${d.reason === "participant_left" ? " (device left the media room)" : ""}.`;
  if (event.event_type === "STREAM_RESTORED") return `${streamNames[String(d.stream)] || "Stream"} back after ${plural(Math.round(Number(d.lost_ms || 0) / 1000), "second")}.`;
  if (event.event_type === "AI_FLAG") {
    // The phone's front camera (#115) reports its findings with details.view = room.
    const label = (FINDING_LABELS[String(d.type)] || "Flag") + ((d.details as Record<string, unknown> | undefined)?.view === "room" ? " (Phone – room view)" : "");
    // Details in plain words (displays, apps, windows); laptop and exam-page reports say where they came from.
    const detail = describeFindingDetails(String(d.type), (d.details || {}) as Record<string, FindingDetailValue>);
    const name = detail ? `${label} (${detail})` : label;
    const from = d.source === "laptop" ? " Reported by the candidate's laptop." : d.source === "exam_page" ? " Reported by the exam page." : "";
    if (d.type === "LOOKING_AWAY_PATTERN" && detail) return `${label}: ${detail}.`;
    return (d.phase === "end" ? `${name}: ended after ${plural(Math.round(Number(d.duration_ms || 0) / 1000), "second")}.` : d.phase === "instant" ? `${name}.` : `${name}: started.`) + from;
  }
  if (event.event_type.startsWith("CHECK_")) {
    const reasons = describeReasons(Array.isArray(d.reasons) ? d.reasons.map(String) : []);
    return `${stepName(String(d.step))}, attempt ${Number(d.attempt || 1)}${reasons.length ? `: ${reasons.join(", ")}` : ""}.`;
  }
  if (event.event_type === "PHONE_LOST") return `No contact from the phone for ${plural(Math.round(Number(d.silent_ms || 0) / 1000), "second")}.`;
  return "";
}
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
    try { await api(`/api/v1/sessions/${id}/findings`, { method: "POST", body: JSON.stringify({ label: note.trim() }) }); setNote(""); setNotice("Finding recorded. It now awaits review."); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  return <main>{session && <Link className="back-link" to={`/exams/${session.examId}`}><Icon name="back" size={15}/>Live desk</Link>}<PageHeader eyebrow="Candidate" title={candidateName || (detail.data ? "Unnamed candidate" : "Candidate")} description={detail.data?.candidate?.student_external_id ? `Candidate ID ${detail.data.candidate.student_external_id}` : undefined} actions={<button disabled={detail.loading} onClick={detail.retry}><Icon name="refresh" size={16}/>Refresh</button>}/>
    <ErrorNotice error={detail.error} retry={detail.retry}/><ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    {detail.loading && !detail.data ? <Loading label="Loading candidate…"/> : session && <>
    <div className="exam-state-rail"><div><span>Requested</span><Status value={session.desired}/></div><div><span>Laptop reports</span><Status value={session.observed}/></div><div><span>Connection</span><Status value={session.connectivity}/></div></div>
    {session.desired !== session.observed && <div className="notice notice-warning" role="status"><Icon name="alert"/><span>The laptop hasn't confirmed the latest request yet. See Requests below.</span></div>}
    <section className="panel"><div className="panel-heading"><div><h2>Exam controls</h2><p>{terminal ? "This exam has ended and can no longer be changed." : "Every action is recorded with your name and the time."}</p></div></div><div className="control-actions">
      {can("session.command") && action && <button className="button-primary" disabled={!!busy || terminal || (action !== "EXAM_PAUSE" && !detail.data?.assessment_ready)} onClick={() => setCommand(action)}>{names[action]}</button>}
      {can("session.warn") && <button disabled={!!busy || terminal} onClick={() => setCommand("WARN")}>Send message</button>}
      {can("assignment.claim") && <button disabled={!!busy || terminal} onClick={() => void claim()}>{busy === "claim" ? "Claiming…" : session.claimOwner === auth.staff?.user_id && (session.claimUntil || 0) > Date.now() ? "Keep handling" : "Handle this candidate"}</button>}
      {(can("exam.end") || can("evidence.hold")) && <button disabled={!!busy} onClick={() => void stepUp()}><Icon name="lock" size={14}/>{busy === "verify" ? "Verifying…" : "Verify identity"}</button>}
      {can("exam.end") && <button className="button-danger-quiet" disabled={!!busy || terminal} onClick={() => setCommand("EXAM_END")}>End exam</button>}
      {can("evidence.hold") && (detail.data?.legal_hold ? <Status value="Legal hold"/> : <button disabled={!!busy} onClick={() => setHoldConfirm(true)}>Place legal hold</button>)}
    </div>{action && action !== "EXAM_PAUSE" && !detail.data?.assessment_ready && <p className="panel-caption">Waiting for the candidate to join in the installed app and allow the required permissions.</p>}{session.claimOwner && <p className="panel-caption">Handled by {session.claimOwner === auth.staff?.user_id ? "you" : "another invigilator"} · {(session.claimUntil || 0) > Date.now() ? "until " + new Date(session.claimUntil!).toLocaleTimeString() : "expired"}</p>}</section>
    <ChecksPanel sessionId={id} examId={session.examId} terminal={terminal}/>
    <EvidencePanel sessionId={id}/>
    <div className="page-tabs" role="tablist" aria-label="Candidate details" onKeyDown={(event) => {
      const index = tabs.findIndex((t) => t.id === tab);
      const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
      if (next < 0) return; event.preventDefault(); setTab(tabs[next].id); document.getElementById(`tab-${tabs[next].id}`)?.focus();
    }}>{tabs.map((t) => <button key={t.id} id={`tab-${t.id}`} role="tab" aria-selected={tab === t.id} aria-controls={`panel-${t.id}`} tabIndex={tab === t.id ? 0 : -1} onClick={() => setTab(t.id)}>{t.label}{t.id === "timeline" && <span className="count">{(detail.data?.events.length || 0) + (detail.data?.server_events?.length || 0)}</span>}{t.id === "commands" && <span className="count">{detail.data?.commands.length || 0}</span>}</button>)}</div>
    <section className="panel" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} tabIndex={0}>{tab === "timeline" && !!detail.data?.server_events?.length && <div className="timeline">{[...detail.data.server_events].reverse().map((event) => <article className="timeline-event" key={"server-" + event.id}><span className="timeline-dot"/><div><strong>{serverEventLabels[event.event_type] || event.event_type.replaceAll("_", " ").toLowerCase()}</strong><span className="muted">{new Date(event.at).toLocaleTimeString()}</span>{describeServerEvent(event) && <p>{describeServerEvent(event)}</p>}</div></article>)}</div>}{tab === "timeline" ? detail.data?.events.length ? <div className="timeline">{detail.data.events.map((event) => <article className="timeline-event" key={event.seq}><span className="timeline-dot"/><div><strong>{statusLabel(event.payload.event_type || event.payload.type || "Observation")}</strong><span className="muted">#{event.seq}</span><dl className="event-fields">{Object.entries(event.payload).filter(([key]) => !["event_type", "type", "image", "frame", "audio"].includes(key)).slice(0, 12).map(([key, value]) => <React.Fragment key={key}><dt>{key.replaceAll("_", " ")}</dt><dd>{typeof value === "object" ? JSON.stringify(value) : String(value)}</dd></React.Fragment>)}</dl></div></article>)}</div> : (!detail.data?.server_events?.length && <EmptyState title="Nothing recorded yet" description="Events appear here once the candidate's laptop starts reporting."/>) : tab === "commands" ? detail.data?.commands.length ? <div className="table-scroll"><table><thead><tr><th>Request</th><th>Sent</th><th>Status</th><th>Laptop result</th></tr></thead><tbody>{[...detail.data.commands].reverse().map((c) => <tr key={c.id}><td>{names[c.type] || c.type}</td><td>{c.createdAt ? new Date(c.createdAt).toLocaleTimeString() : "Unknown"}</td><td><Status value={c.status}/></td><td>{c.result?.observed && <Status value={c.result.observed}/>} {(!c.result?.observed || c.status === "failed") && <span className="muted">{receipt(c)}</span>}</td></tr>)}</tbody></table></div> : <EmptyState title="No requests yet" description="Requests you send to the laptop, and its confirmations, appear here."/> : <><PhoneCameras examId={session.examId} sessionId={id} active={!terminal}/><ObservationMedia id={id} terminal={terminal} pairingEnabled={detail.data?.phone_evidence_enabled === true} canPair={can("session.command")}/></>}</section>
    {can("review.annotate") && <section className="panel"><div className="panel-heading"><div><h2>Record a finding</h2><p>Describe what you observed. Two reviewers decide whether it stands.</p></div></div><form className="panel-body" onSubmit={addFinding}><label htmlFor="finding-note">What you observed</label><textarea id="finding-note" required maxLength={2000} rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Describe what happened and where in the evidence to look…"/><div className="form-footer"><span className="field-help">Describe what you saw, not intent. One signal is never a verdict.</span><button className="button-primary" disabled={!!busy || !note.trim()}>{busy === "finding" ? "Recording…" : "Record finding"}</button></div></form></section>}
    </>}
    {holdConfirm && <ConfirmDialog title="Place a legal hold?" description="This candidate's evidence will be kept and excluded from retention deletion until the hold is released. The action is recorded, and you need to have verified your identity recently." confirmLabel="Place legal hold" busyLabel="Placing hold…" busy={busy === "hold"} onConfirm={() => void placeHold()} onCancel={() => setHoldConfirm(false)}/>}
    {command && <ConfirmDialog title={names[command] + "?"} description={command === "EXAM_END" ? "This permanently ends the candidate's exam. It can't be restarted. You need to have verified your identity recently." : command === "RECOVER" ? "The candidate's laptop reconnected after an interruption. It runs its checks again before the exam continues, and lost time is added back. This applies to this interruption only." : "The request is sent to the candidate's laptop. Requests shows when the laptop confirms it."} confirmLabel={names[command]} busyLabel={busyNames[command]} danger={command === "EXAM_END"} busy={!!busy} onConfirm={() => void send()} onCancel={() => setCommand(null)}>{command === "WARN" && <label className="form-stack">Message to the candidate<textarea maxLength={500} rows={3} value={warning} onChange={(e) => setWarning(e.target.value)} placeholder="For example: Keep your eyes on your own screen."/><span className="field-help">Shown on the candidate's laptop. Leave empty to send a standard reminder to follow the exam rules.</span></label>}</ConfirmDialog>}
  </main>;
}
