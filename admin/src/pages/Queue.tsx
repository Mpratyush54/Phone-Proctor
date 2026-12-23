import React from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, useResource } from "../components/ui";
import { QUEUE_PAGE_SIZE, queueWindow } from "../queue-page";
import { needsRefresh, usePush } from "../push";
import { queueOrder } from "../attention";
import { ACTION_LABELS, actionsFor, activeMediaOutage, ago, canClaim, collapseFindings, describeEvidence, describeFinding, handledLabel, itemHeadline, itemSummary, severityChip, type ActionSpec, type QueueItem, type QueueList } from "../queue";
import { AiChecksAlarm, AiChecksBehind } from "../components/AiChecksAlarm";
import { MediaOutageAlarm } from "../components/MediaOutageAlarm";
import { ClipList, StillStrip } from "../components/EvidenceMedia";
import { candidatePanelPath } from "../navigation";
import { Checks } from "./Checks";
import { useWorkspace } from "./ExamWorkspace";
import "./queue.css";

const POLL_MS = 4000;

/** Items of one candidate (or of the whole exam), in queue order, for the grouped list. */
export function groupByCandidate(items: readonly QueueItem[]): { key: string; name: string; sessionId: string | null; items: QueueItem[] }[] {
  const groups = new Map<string, { key: string; name: string; sessionId: string | null; items: QueueItem[] }>();
  for (const item of items) {
    const key = item.session_id ?? "exam";
    if (!groups.has(key)) groups.set(key, { key, name: item.session_id ? item.display_name : "Whole exam", sessionId: item.session_id, items: [] });
    groups.get(key)!.items.push(item);
  }
  return [...groups.values()];
}

/**
 * The Flags tab (#102): flags from the automatic checks and random spot checks, grouped by
 * candidate, with the selected flag's evidence and actions on the right. An invigilator claims a
 * flag, looks at the candidate and records what they did. "Checks before the exam" lists the checks
 * waiting for a person.
 */
export function Queue() {
  const { id = "" } = useParams();
  const auth = useAuth(); const workspace = useWorkspace(); const navigate = useNavigate();
  const can = workspace.data ? workspace.can : auth.can;
  const [params, setParams] = useSearchParams();
  const view = (params.get("view") === "resolved" ? "resolved" : params.get("view") === "checks" ? "checks" : "open") as "open" | "resolved" | "checks";
  const setView = (next: string) => { const query = new URLSearchParams(params); if (next === "open") query.delete("view"); else query.set("view", next); setParams(query, { replace: true }); };
  // The server lists 500 items per page; longer queues page with ?offset= (queue-page.ts, #145).
  const [offset, setOffset] = React.useState(0);
  React.useEffect(() => setOffset(0), [id, view]);
  const listView = view === "resolved" ? "resolved" : "open";
  const list = useResource<QueueList & { offset?: number }>(() => api(`/api/v1/exams/${id}/queue?status=${listView}&offset=${offset}`), [id, listView, offset]);
  const page = list.data ? queueWindow(list.data) : undefined;
  // A later page emptied by handling its items steps back a page.
  React.useEffect(() => { if (list.data && !list.loading && !list.data.items.length && page?.previousOffset != null) setOffset(page.previousOffset); }, [list.data, list.loading]);
  // Queue changes are pushed (exam.queue); polling every 4 s resumes while push is down.
  usePush(id ? { topic: "exam.queue", exam_id: id } : null, (event) => { if (needsRefresh(event)) list.refresh(); },
    { poll: list.refresh, intervalMs: POLL_MS, immediate: false });
  const [pending, setPending] = React.useState<{ item: QueueItem; spec: ActionSpec } | null>(null);
  const [reason, setReason] = React.useState(""); const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(""); const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState("");
  const canHandle = can("queue.handle");
  // Waiting items: exam-wide alarms first, then escalated and by severity (attention.ts, #134).
  const items = React.useMemo(() => listView === "open" ? queueOrder(list.data?.items ?? []) : list.data?.items ?? [], [list.data, listView]);
  const groups = React.useMemo(() => groupByCandidate(items), [items]);
  const now = list.data?.server_time ?? Date.now();
  const mediaOutage = activeMediaOutage(list.data?.items);
  // A link to one item (#item-<id>, from a candidate's timeline or the Live tab) selects and scrolls to it.
  const { hash } = useLocation();
  const target = hash.replace(/^#item-/, "");
  const selected = items.find((item) => item.id === target) ?? items[0];
  const scrolled = React.useRef("");
  React.useEffect(() => {
    if (!target || scrolled.current === target || !items.some((item) => item.id === target)) return;
    scrolled.current = target;
    document.getElementById(`item-${target}`)?.scrollIntoView({ block: "center" });
  }, [target, items]);
  const choose = (item: QueueItem) => navigate({ search: params.toString() ? `?${params}` : "", hash: `item-${item.id}` }, { replace: true });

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
      list.refresh(); workspace.reload();
    } catch (err) { setError(err); list.refresh(); } finally { setBusy(""); }
  }

  const counts = workspace.data?.counts;
  const checksUsed = !!workspace.data?.exam.policy.rules.prechecks;
  return <main className="flags-tab">
    <div className="list-toolbar flags-toolbar">
      <div className="tabs" role="tablist" aria-label="Flags view">
        <button role="tab" className={`tab ${view === "open" ? "active" : ""}`} aria-selected={view === "open"} onClick={() => setView("open")}>Waiting{counts?.flags_waiting ? <span className="count">{counts.flags_waiting}</span> : null}</button>
        <button role="tab" className={`tab ${view === "resolved" ? "active" : ""}`} aria-selected={view === "resolved"} onClick={() => setView("resolved")}>Handled</button>
        {checksUsed && <button role="tab" className={`tab ${view === "checks" ? "active" : ""}`} aria-selected={view === "checks"} onClick={() => setView("checks")}>Checks before the exam{counts?.checks_review ? <span className="count">{counts.checks_review}</span> : null}</button>}
      </div>
      {view !== "checks" && page && <span className="muted queue-total">{page.text}</span>}
    </div>
    {view === "checks" ? <Checks embedded/> : <>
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
      {list.loading && !list.data ? <Loading label="Loading flags…"/>
        : items.length ? <div className="flags-split">
          <ul className="flag-groups" aria-label="Flags by candidate">{groups.map((group) => <li key={group.key} className="flag-group">
            <div className="flag-group-heading"><strong>{group.name}</strong><span className="count">{group.items.length}</span>
              {group.sessionId && can("session.live_view") && <Link className="text-link" to={candidatePanelPath(id, group.sessionId)}>Watch</Link>}</div>
            <ul className="queue-list">{group.items.map((item) => {
              const chip = severityChip(item);
              const still = item.stills?.[0];
              return <li key={item.id} id={`item-${item.id}`} className={[item.claimed_by_me ? "is-mine" : "", item.id === selected?.id ? "is-target" : ""].filter(Boolean).join(" ")}>
                <button className="flag-row" aria-current={item.id === selected?.id ? "true" : undefined} onClick={() => choose(item)}>
                  <span className="flag-thumb">{still ? <img src={still.url} alt="" loading="lazy"/> : <Icon name={item.kind === "system" ? "alert" : "flag"} size={16}/>}</span>
                  <span className="flag-row-text"><strong>{itemHeadline(item, now)}</strong>
                    <small>{listView === "open" ? `Raised ${ago(item.created_at, now)}` : `${handledLabel(item)} ${ago(item.resolved_at ?? item.updated_at, now)}`}{item.claimed_by_me ? " · You are handling this" : item.claimed_by ? " · Being handled" : ""}</small></span>
                  <span className={`status status-${chip.tone}`}><span aria-hidden="true"/>{chip.label}</span>
                </button>
              </li>;
            })}</ul>
          </li>)}</ul>
          {selected && <FlagDetail key={selected.id} item={selected} examId={id} now={now} open={listView === "open"} canHandle={canHandle} can={can} busy={busy}
            onClaim={() => void call(selected, "claim")} onRelease={() => void call(selected, "release")} onAction={(spec) => { setPending({ item: selected, spec }); setReason(""); setMessage(""); }}/>}
        </div>
          : !list.error && <EmptyState large icon="check" title={view === "open" ? "Nothing waiting" : "Nothing handled yet"}
            description={view === "open" ? "Flags from the automatic checks and random spot checks of quiet candidates appear here." : "Flags invigilators have handled in this exam appear here."}/>}
    </>}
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

/** The selected flag: what was seen, the evidence, and (once claimed) what the invigilator can do. */
function FlagDetail({ item, examId, now, open, canHandle, can, busy, onClaim, onRelease, onAction }: { item: QueueItem; examId: string; now: number; open: boolean; canHandle: boolean;
  can: (permission: string) => boolean; busy: string; onClaim: () => void; onRelease: () => void; onAction: (spec: ActionSpec) => void }) {
  const chip = severityChip(item);
  const evidence = describeEvidence(item.evidence);
  const summary = itemSummary(item, now);
  return <section className="flag-detail" aria-label={`Flag: ${item.display_name}`}>
    <header className="flag-detail-header">
      <span className={`status status-${chip.tone}`}><span aria-hidden="true"/>{chip.label}</span>
      <h2>{item.session_id ? <Link className="record-title" to={candidatePanelPath(examId, item.session_id)}>{item.display_name}</Link> : item.display_name}</h2>
      {item.session_id && <Link className="button button-small" to={`/exams/${examId}/candidates/${item.session_id}`}>Full record</Link>}
    </header>
    <div className="flag-detail-body">
      <p className="flag-headline">{itemHeadline(item, now)}</p>
      {summary && <p>{summary}</p>}
      {!!item.findings?.length && <ul className="queue-findings" aria-label="Flags">
        {collapseFindings(item.findings, now).map((finding, index) => <li key={`${finding.type}-${finding.started_at}-${index}`}>{describeFinding(finding, now)}</li>)}
      </ul>}
      <p className="muted flag-meta">{open ? `Raised ${ago(item.created_at, now)}` : `${handledLabel(item)} ${ago(item.resolved_at ?? item.updated_at, now)}`}
        {item.note ? ` · “${item.note}”` : ""}{evidence.length ? ` · Evidence: ${evidence.join(", ")}` : ""}</p>
      <StillStrip stills={item.stills ?? []} fallbackFlag={item.types[0]}/>
      <ClipList clips={item.clips ?? []}/>
    </div>
    {open && <footer className="flag-detail-actions">
      {item.claimed_by_me ? <span className="muted">You are handling this flag.</span>
        : item.claimed_by ? <span className="muted">Another invigilator is handling this flag.</span>
        : item.escalated && !canClaim(item, can) ? <span className="muted">Waiting for a lead invigilator.</span>
        : !canHandle ? <span className="muted">Your role on this exam can see flags but not handle them.</span>
        : <span className="muted">Claim the flag to decide what to do.</span>}
      <div className="control-actions">
        {canHandle && canClaim(item, can) && <button className="button-primary button-small" disabled={!!busy} onClick={onClaim} aria-label={`Claim ${item.display_name}`}>{busy === item.id + "claim" ? "Claiming…" : "Claim"}</button>}
        {item.claimed_by_me && actionsFor(item, can).map((spec) => <button key={spec.button} className={`button-small ${spec.danger ? "button-danger-quiet" : ""}`} disabled={!!busy} onClick={() => onAction(spec)}>{spec.button}</button>)}
        {item.claimed_by_me && <button className="button-small button-quiet" disabled={!!busy} onClick={onRelease}>Release</button>}
      </div>
    </footer>}
  </section>;
}
