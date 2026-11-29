import React from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, useResource } from "../components/ui";
import { QUEUE_PAGE_SIZE, queueWindow } from "../queue-page";
import { needsRefresh, usePush } from "../push";
import { queueOrder } from "../attention";
import { ACTION_LABELS, actionsFor, activeMediaOutage, ago, canClaim, collapseFindings, describeEvidence, describeFinding, handledLabel, itemSummary, severityChip, type ActionSpec, type QueueItem, type QueueList } from "../queue";
import { AiChecksAlarm, AiChecksBehind } from "../components/AiChecksAlarm";
import { MediaOutageAlarm } from "../components/MediaOutageAlarm";
import { ClipList, StillStrip } from "../components/EvidenceMedia";
import "./queue.css";

const POLL_MS = 4000;

/**
 * Shared invigilator queue for one exam (#102). Items come from the server-side AI checks and
 * random spot checks; an invigilator claims one, looks at the candidate and records what they did.
 */
export function Queue() {
  const { id = "" } = useParams();
  const auth = useAuth();
  const [view, setView] = React.useState<"open" | "resolved">("open");
  const exam = useResource<{ title?: string; code?: string }>(() => api(`/api/v1/exams/${id}`), [id]);
  // The server lists 500 items per page; longer queues page with ?offset= (queue-page.ts, #145).
  const [offset, setOffset] = React.useState(0);
  React.useEffect(() => setOffset(0), [id, view]);
  const list = useResource<QueueList & { offset?: number }>(() => api(`/api/v1/exams/${id}/queue?status=${view}&offset=${offset}`), [id, view, offset]);
  const page = list.data ? queueWindow(list.data) : undefined;
  // A later page emptied by handling its items steps back a page.
  React.useEffect(() => { if (list.data && !list.loading && !list.data.items.length && page?.previousOffset != null) setOffset(page.previousOffset); }, [list.data, list.loading]);
  // Queue changes are pushed (exam.queue); polling every 4 s resumes while push is down.
  usePush(id ? { topic: "exam.queue", exam_id: id } : null, (event) => { if (needsRefresh(event)) list.refresh(); },
    { poll: list.refresh, intervalMs: POLL_MS, immediate: false });
  const [pending, setPending] = React.useState<{ item: QueueItem; spec: ActionSpec } | null>(null);
  const [reason, setReason] = React.useState(""); const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(""); const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState("");
  const canHandle = auth.can("queue.handle");
  // Waiting items: exam-wide alarms first, then escalated and by severity (attention.ts, #134).
  const items = React.useMemo(() => view === "open" ? queueOrder(list.data?.items ?? []) : list.data?.items ?? [], [list.data, view]);
  const now = list.data?.server_time ?? Date.now();
  const mediaOutage = activeMediaOutage(list.data?.items);
  // A link to one item (#item-<id>, from a candidate's timeline or the live desk) scrolls to it once it is listed.
  const target = useLocation().hash.replace(/^#item-/, "");
  const scrolled = React.useRef("");
  React.useEffect(() => {
    if (!target || scrolled.current === target || !items.some((item) => item.id === target)) return;
    scrolled.current = target;
    document.getElementById(`item-${target}`)?.scrollIntoView({ block: "center" });
  }, [target, items]);

  async function call(item: QueueItem, path: "claim" | "release") {
    setBusy(item.id + path); setError(null); setNotice("");
    try { await api(`/api/v1/exams/${id}/queue/${item.id}/${path}`, { method: "POST", body: "{}" }); list.refresh(); }
    catch (err) { setError(err); list.refresh(); } finally { setBusy(""); }
  }

  async function resolve() {
    if (!pending) return;
    const { item, spec } = pending;
    setBusy(item.id + spec.button); setError(null); setNotice("");
    try {
      if (spec.clock) await api(`/api/v1/sessions/${item.session_id}/exam-clock`, { method: "POST", body: JSON.stringify({ action: spec.clock, reason: reason.trim() }) });
      if (spec.command) await api(`/api/v1/sessions/${item.session_id}/commands`, { method: "POST",
        body: JSON.stringify({ type: spec.command, idempotency_key: `queue:${item.id}:${spec.command}`, body: {} }) });
      await api(`/api/v1/exams/${id}/queue/${item.id}/resolve`, { method: "POST", body: JSON.stringify({
        action: spec.action, ...(reason.trim() ? { reason: reason.trim() } : {}), ...(spec.message && message.trim() ? { message: message.trim() } : {}) }) });
      setNotice(`${item.display_name}: ${spec.done ?? ACTION_LABELS[spec.action].toLowerCase()}.`);
      setPending(null); setReason(""); setMessage("");
      list.refresh();
    } catch (err) { setError(err); list.refresh(); } finally { setBusy(""); }
  }

  return <main className="queue-page">
    <PageHeader eyebrow={exam.data?.code} title="Queue" description="Flags from the automatic checks and random spot checks. The checks only point; an invigilator always decides."
      actions={<Link className="button" to={`/exams/${id}`}>Live desk</Link>}/>
    <section className="panel">
      <div className="list-toolbar">
        <div className="tabs" role="tablist" aria-label="Queue view">
          <button role="tab" className={`tab ${view === "open" ? "active" : ""}`} aria-selected={view === "open"} onClick={() => setView("open")}>Waiting</button>
          <button role="tab" className={`tab ${view === "resolved" ? "active" : ""}`} aria-selected={view === "resolved"} onClick={() => setView("resolved")}>Handled</button>
        </div>
        {page && <span className="muted queue-total">{page.text}</span>}
      </div>
      {page?.truncated && <div className="notice queue-more" role="status"><Icon name="alert"/>
        <span>{view === "open" ? "This queue is longer than one page: the most urgent items come first." : "Only part of the handled items is shown, newest first."}</span>
        {page.previousOffset != null && <button className="button-small" disabled={list.loading} onClick={() => setOffset(page.previousOffset!)}>Show the previous {QUEUE_PAGE_SIZE}</button>}
        {page.nextOffset != null && <button className="button-small" disabled={list.loading} onClick={() => setOffset(page.nextOffset!)}>Show the next {QUEUE_PAGE_SIZE}</button>}
      </div>}
      <ErrorNotice error={list.error} retry={list.retry}/>
      {list.data?.ai_worker?.state === "down" && <AiChecksAlarm silentS={list.data.ai_worker.silent_s}/>}
      {list.data?.ai_worker?.state === "behind" && <AiChecksBehind status={list.data.ai_worker} now={now}/>}
      {view === "open" && mediaOutage?.alarm && <MediaOutageAlarm since={mediaOutage.alarm.since} now={now}/>}
      <ErrorNotice error={error}/>
      {notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
      {list.loading && !list.data ? <Loading label="Loading the queue…"/>
        : items.length ? <ul className="queue-list">{items.map((item) => {
          const chip = severityChip(item);
          const evidence = describeEvidence(item.evidence);
          const summary = itemSummary(item, now);
          return <li key={item.id} id={`item-${item.id}`} className={[item.claimed_by_me ? "is-mine" : "", item.id === target ? "is-target" : ""].filter(Boolean).join(" ")}>
            <div className="queue-row">
              <span className={`status status-${chip.tone}`}><span aria-hidden="true"/>{chip.label}</span>
              <div className="queue-main">
                <strong>{item.session_id ? <Link className="record-title" to={`/sessions/${item.session_id}`}>{item.display_name}</Link> : item.display_name}</strong>
                {summary && <p>{summary}</p>}
                {!!item.findings?.length && <ul className="queue-findings" aria-label="Flags">
                  {collapseFindings(item.findings, now).map((finding, index) => <li key={`${finding.type}-${finding.started_at}-${index}`}>{describeFinding(finding, now)}</li>)}
                </ul>}
                <small>
                  {view === "open" ? `Raised ${ago(item.created_at, now)}` : `${handledLabel(item)} ${ago(item.resolved_at ?? item.updated_at, now)}`}
                  {item.note ? ` · “${item.note}”` : ""}
                  {evidence.length ? ` · Evidence: ${evidence.join(", ")}` : ""}
                </small>
                <StillStrip stills={item.stills ?? []} fallbackFlag={item.types[0]}/>
                <ClipList clips={item.clips ?? []}/>
              </div>
              {view === "open" && <div className="queue-claim">
                {item.claimed_by_me ? <span className="muted">You are handling this</span>
                  : item.claimed_by ? <span className="muted">Another invigilator is handling this</span>
                  : item.escalated && !canClaim(item, auth.can) ? <span className="muted">Waiting for a lead invigilator</span> : null}
                {canHandle && canClaim(item, auth.can) && <button className="button-small" disabled={!!busy} onClick={() => void call(item, "claim")} aria-label={`Claim ${item.display_name}`}>{busy === item.id + "claim" ? "Claiming…" : "Claim"}</button>}
                {item.claimed_by_me && <button className="button-small" disabled={!!busy} onClick={() => void call(item, "release")}>Release</button>}
              </div>}
            </div>
            {view === "open" && item.claimed_by_me && <div className="queue-actions" role="group" aria-label={`Actions for ${item.display_name}`}>
              {actionsFor(item, auth.can).map((spec) => <button key={spec.button} className={`button-small ${spec.danger ? "button-danger-quiet" : ""}`} disabled={!!busy}
                onClick={() => { setPending({ item, spec }); setReason(""); setMessage(""); }}>{spec.button}</button>)}
            </div>}
          </li>;
        })}</ul>
          : !list.error && <EmptyState icon="check" title={view === "open" ? "Nothing waiting" : "Nothing handled yet"}
            description={view === "open" ? "Flags from the automatic checks and random spot checks of quiet candidates appear here." : "Items invigilators have handled in this exam appear here."}/>}
    </section>
    {pending && <ConfirmDialog title={pending.spec.title} description={`${pending.item.display_name}. ${pending.spec.description}`}
      confirmLabel={pending.spec.confirm} busyLabel={pending.spec.busy} busy={busy === pending.item.id + pending.spec.button} danger={pending.spec.danger}
      confirmDisabled={!!pending.spec.needsReason && reason.trim().length < 3}
      onConfirm={() => void resolve()} onCancel={() => setPending(null)}>
      {pending.spec.message && <label className="form-stack">Message to the candidate<textarea maxLength={500} rows={3} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="For example: Please keep your face in view of the webcam."/><span className="field-help">Leave empty to send a standard reminder to follow the exam rules.</span></label>}
      {(pending.spec.needsReason || pending.spec.note) && <label className="form-stack">{pending.spec.needsReason ? "What did you see?" : "Note for the lead invigilator (optional)"}<textarea maxLength={500} rows={3} value={reason} onChange={(e) => setReason(e.target.value)}
        placeholder={pending.spec.needsReason ? "For example: Candidate bent down to pick up a pen; face back after 20 seconds." : ""} required={pending.spec.needsReason}/></label>}
    </ConfirmDialog>}
  </main>;
}
