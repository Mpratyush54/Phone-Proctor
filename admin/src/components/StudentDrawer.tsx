import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "./ui";
import { ObservationMedia } from "./ObservationMedia";
import { useUnsavedChanges } from "../unsaved";
type ServerEvent = { id: number; at: number; event_type: string; details?: Record<string, unknown> };
type SessionData = { candidate?: { display_name?: string; student_external_id?: string }; server_events?: ServerEvent[]; phone_evidence_enabled?: boolean; assessment_ready: boolean; legal_hold?: boolean; session: { id: string; examId: string; desired: string; observed: string; connectivity: string; attention: string; controlGen: number; claimOwner?: string; claimUntil?: number }; commands: Array<{ id: string; type: string; status: string; expectedObserved?: string; createdAt?: number; result?: { ok?: boolean; observed?: string; reason?: string } }>; events: Array<{ seq: number; payload: Record<string, unknown> }> };
const names: Record<string, string> = { EXAM_START: "Start session", EXAM_PAUSE: "Pause session", EXAM_RESUME: "Resume session", EXAM_END: "End session", WARN: "Send warning", RECOVER: "Authorize device recovery" };
const serverEventLabels: Record<string, string> = {
  DISCONNECTED: "Laptop disconnected", RECONNECTED: "Laptop reconnected", PHONE_LOST: "Phone stopped responding",
  PHONE_RESTORED: "Phone responding again", PHONE_UNPAIRED: "Phone unpaired by the candidate",
  EXAM_CLOCK_STOPPED: "Exam clock stopped", EXAM_CLOCK_ADJUSTED: "Exam time added back",
};
const clockReasons: Record<string, string> = {
  paused_by_staff: "paused by staff", device_offline: "laptop offline", device_interrupted: "laptop interrupted", server_unavailable: "exam service unavailable",
};
function describeServerEvent(event: ServerEvent) {
  const d = event.details || {};
  if (event.event_type === "EXAM_CLOCK_ADJUSTED") return `${Math.round(Number(d.credited_ms || 0) / 1000)} seconds added back (${clockReasons[String(d.reason)] || "interruption"})${d.cap_reached ? ". The extension limit was reached." : "."}`;
  if (event.event_type === "EXAM_CLOCK_STOPPED") return `Clock stopped: ${clockReasons[String(d.reason)] || "interruption"}.`;
  if (event.event_type === "PHONE_LOST") return `No contact from the phone for ${Math.round(Number(d.silent_ms || 0) / 1000)} seconds.`;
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
  if (["accepted", "dispatched"].includes(row.status)) return "Awaiting device";
  if (row.status === "expired") return "Delivery deadline elapsed";
  if (row.status === "failed") return "Device rejected the command";
  return "Acknowledged";
}
export function StudentDrawer() {
  const { id = "" } = useParams(); const auth = useAuth();
  const detail = useResource<SessionData>(() => api(`/api/v1/sessions/${id}`), [id]);
  const [tab, setTab] = React.useState("timeline"); const [command, setCommand] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(""); const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState(""); const [note, setNote] = React.useState("");
  const [warning, setWarning] = React.useState(""); const [holdConfirm, setHoldConfirm] = React.useState(false);
  const keys = React.useRef(new Map<string, string>());
  useUnsavedChanges(!!note.trim());
  React.useEffect(() => { const timer = setInterval(detail.refresh, 5000); return () => clearInterval(timer); }, [id]);
  const candidateName = detail.data?.candidate?.display_name;
  const session = detail.data?.session; const terminal = session?.desired === "ENDED" || session?.observed === "ENDED";
  const action = transition(detail.data);
  async function send() {
    if (!command || busy) return; setBusy(command); setError(null); setNotice("");
    const key = keys.current.get(command) || crypto.randomUUID(); keys.current.set(command, key);
    try { const result = await api(`/api/v1/sessions/${id}/commands`, { method: "POST", body: JSON.stringify({ type: command === "RECOVER" ? "EXAM_RESUME" : command, idempotency_key: key, body: command === "RECOVER" ? { expected_control_generation: session?.controlGen } : command === "WARN" && warning.trim() ? { message: warning.trim() } : {} }) }); keys.current.delete(command); if (command === "WARN") setWarning(""); setNotice(`${names[command]} request ${result.status}. The device must acknowledge the change before its observed state changes.`); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); setCommand(null); }
  }
  async function stepUp() {
    setBusy("verify"); setError(null);
    try { const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" }); if (result.url) window.location.assign(result.url); else setNotice("Identity verification refreshed. You may now perform sensitive actions."); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function placeHold() {
    setBusy("hold"); setError(null); setNotice("");
    try { await api(`/api/v1/sessions/${id}/legal-hold`, { method: "POST", body: "{}" }); setNotice("Legal hold placed. Evidence for this session is protected from retention deletion."); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); setHoldConfirm(false); }
  }
  async function claim() {
    setBusy("claim"); setError(null);
    try { await api(`/api/v1/sessions/${id}/claim`, { method: "POST", body: "{}" }); setNotice("Session claimed for 30 seconds. Renew your claim to retain assignment."); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  async function addFinding(e: React.FormEvent) {
    e.preventDefault(); setBusy("finding"); setError(null);
    try { await api(`/api/v1/sessions/${id}/findings`, { method: "POST", body: JSON.stringify({ label: note.trim() }) }); setNote(""); setNotice("Provisional finding recorded for human review."); detail.retry(); }
    catch (e) { setError(e); } finally { setBusy(""); }
  }
  return <main>{session && <Link className="back-link" to={`/exams/${session.examId}`}><Icon name="back" size={15}/>Back to exam</Link>}<PageHeader eyebrow="CANDIDATE SESSION" title={candidateName || (detail.data ? "Unnamed candidate" : "Session details")} description={detail.data?.candidate?.student_external_id ? `Student ID ${detail.data.candidate.student_external_id}` : undefined} actions={<button disabled={detail.loading} onClick={detail.retry}><Icon name="refresh" size={16}/>Refresh</button>}/>
    <ErrorNotice error={detail.error} retry={detail.retry}/><ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status">{notice}</div>}
    {detail.loading && !detail.data ? <Loading label="Loading session…"/> : session && <>
    <div className="exam-state-rail"><div><span>Requested state</span><Status value={session.desired}/></div><div><span>Device state</span><Status value={session.observed}/></div><div><span>Connection</span><Status value={session.connectivity}/></div><div><span>Attention</span><Status value={session.attention}/></div></div>
    {session.desired !== session.observed && <div className="notice notice-warning" role="status">The requested state has not yet been confirmed by the device. Check command receipts below.</div>}
    <section className="panel"><div className="panel-heading"><div><h2>Session controls</h2><p>{terminal ? "This session has ended. Its lifecycle is locked." : "Each command is authorized and recorded by the server."}</p></div><Icon name="lock"/></div><div className="control-actions">
      {auth.can("session.command") && action && <button className="button-primary" disabled={!!busy || terminal || (action !== "EXAM_PAUSE" && !detail.data?.assessment_ready)} onClick={() => setCommand(action)}>{names[action]}</button>}
      {auth.can("session.warn") && <button disabled={!!busy || terminal} onClick={() => setCommand("WARN")}>Send warning</button>}
      {auth.can("assignment.claim") && <button disabled={!!busy || terminal} onClick={() => void claim()}>{busy === "claim" ? "Claiming…" : session.claimOwner === auth.staff?.user_id && (session.claimUntil || 0) > Date.now() ? "Renew claim" : "Claim session"}</button>}
      {(auth.can("exam.end") || auth.can("evidence.hold")) && <button disabled={!!busy} onClick={() => void stepUp()}><Icon name="lock" size={14}/>{busy === "verify" ? "Verifying…" : "Verify identity"}</button>}
      {auth.can("exam.end") && <button className="button-danger-quiet" disabled={!!busy || terminal} onClick={() => setCommand("EXAM_END")}>End session</button>}
      {auth.can("evidence.hold") && (detail.data?.legal_hold ? <Status value="Legal hold"/> : <button disabled={!!busy} onClick={() => setHoldConfirm(true)}>Place legal hold</button>)}
    </div>{action && action !== "EXAM_PAUSE" && !detail.data?.assessment_ready && <p className="panel-caption">Waiting for the candidate to join in the managed app with the required observation permissions.</p>}{session.claimOwner && <p className="panel-caption">Assignment: {session.claimOwner === auth.staff?.user_id ? "you" : "another staff member"} · {(session.claimUntil || 0) > Date.now() ? "active until " + new Date(session.claimUntil!).toLocaleTimeString() : "claim expired"}</p>}</section>
    <div className="page-tabs"><button className={tab === "timeline" ? "active" : ""} onClick={() => setTab("timeline")}>Event timeline <span className="count">{(detail.data?.events.length || 0) + (detail.data?.server_events?.length || 0)}</span></button><button className={tab === "commands" ? "active" : ""} onClick={() => setTab("commands")}>Command receipts <span className="count">{detail.data?.commands.length || 0}</span></button><button className={tab === "media" ? "active" : ""} onClick={() => setTab("media")}>Observation media</button></div>
    <section className="panel">{tab === "timeline" && !!detail.data?.server_events?.length && <div className="timeline">{[...detail.data.server_events].reverse().map((event) => <article className="timeline-event" key={"server-" + event.id}><span className="timeline-dot"/><div><strong>{serverEventLabels[event.event_type] || event.event_type.replaceAll("_", " ").toLowerCase()}</strong><span className="muted">Recorded by the server at {new Date(event.at).toLocaleTimeString()}</span>{describeServerEvent(event) && <p>{describeServerEvent(event)}</p>}</div></article>)}</div>}{tab === "timeline" ? detail.data?.events.length ? <div className="timeline">{detail.data.events.map((event) => <article className="timeline-event" key={event.seq}><span className="timeline-dot"/><div><strong>{String(event.payload.event_type || event.payload.type || "Observation").replaceAll("_", " ")}</strong><span className="mono muted">Event {event.seq}</span><dl className="event-fields">{Object.entries(event.payload).filter(([key]) => !["event_type", "type", "image", "frame", "audio"].includes(key)).slice(0, 12).map(([key, value]) => <React.Fragment key={key}><dt>{key.replaceAll("_", " ")}</dt><dd>{typeof value === "object" ? JSON.stringify(value) : String(value)}</dd></React.Fragment>)}</dl></div></article>)}</div> : (!detail.data?.server_events?.length && <EmptyState icon="review" title="No events received" description="Observations will appear here after the candidate’s device begins reporting."/>) : tab === "commands" ? detail.data?.commands.length ? <div className="table-scroll"><table><thead><tr><th>Command</th><th>Requested</th><th>Receipt</th><th>Device result</th></tr></thead><tbody>{[...detail.data.commands].reverse().map((c) => <tr key={c.id}><td>{names[c.type] || c.type}</td><td>{c.createdAt ? new Date(c.createdAt).toLocaleTimeString() : "Unknown"}</td><td><Status value={c.status}/></td><td>{c.result?.observed && <Status value={c.result.observed}/>} {(!c.result?.observed || c.status === "failed") && <span className="muted">{receipt(c)}</span>}</td></tr>)}</tbody></table></div> : <EmptyState icon="exams" title="No commands sent" description="Commands and their device acknowledgment will appear here."/> : <ObservationMedia id={id} terminal={terminal} pairingEnabled={detail.data?.phone_evidence_enabled === true}/>}</section>
    {auth.can("review.annotate") && <section className="panel"><div className="panel-heading"><div><h2>Add a review finding</h2><p>Record what you observed. Findings remain provisional until reviewed.</p></div></div><form className="panel-body" onSubmit={addFinding}><label htmlFor="finding-note">Observation</label><textarea id="finding-note" required maxLength={2000} rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Describe the observation and the evidence to review…"/><div className="form-footer"><span className="field-help">Do not infer intent or an exam outcome from a single signal.</span><button className="button-primary" disabled={!!busy || !note.trim()}>{busy === "finding" ? "Recording…" : "Record provisional finding"}</button></div></form></section>}
    </>}
    {holdConfirm && <ConfirmDialog title="Place a legal hold?" description="Evidence for this session will be preserved and excluded from automatic retention deletion. This action is audited and requires recent identity verification." confirmLabel="Place legal hold" busy={busy === "hold"} onConfirm={() => void placeHold()} onCancel={() => setHoldConfirm(false)}/>}
    {command && <ConfirmDialog title={names[command] + "?"} description={command === "EXAM_END" ? "This requests a permanent end to this candidate’s session. An ended session cannot be restarted. Recent identity verification is required." : command === "RECOVER" ? "Let this candidate continue after their laptop reconnected. The laptop runs its checks again before the exam continues, and time lost during the interruption is added back. This approval applies only to the current interruption." : `This sends an authorized command to this candidate’s device. Its receipt will confirm whether the change was applied.`} confirmLabel={names[command]} danger={command === "EXAM_END"} busy={!!busy} onConfirm={() => void send()} onCancel={() => setCommand(null)}>{command === "WARN" && <label className="form-stack">Message to the candidate<textarea maxLength={500} rows={3} value={warning} onChange={(e) => setWarning(e.target.value)} placeholder="For example: Keep your eyes on your own screen."/><span className="field-help">Shown on the candidate’s laptop. Leave empty to send a standard reminder to follow the exam rules.</span></label>}</ConfirmDialog>}
  </main>;
}
