import React from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../api/client";
import { LIVE_ROOM_LIMIT, ProctorDesk, rosterOrder } from "../components/ProctorDesk";
import { CandidatePanel } from "../components/CandidatePanel";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, useResource } from "../components/ui";
import { plural } from "../labels";
import { applyBatch, applyDelta, type DeltaBatch, type Snapshot } from "../stream";
import { needsRefresh, usePush, type PushEvent } from "../push";
import { AiChecksAlarm, AiChecksBehind } from "../components/AiChecksAlarm";
import { MediaOutageAlarm } from "../components/MediaOutageAlarm";
import { activeMediaOutage, itemHeadline, itemSummary, type AiWorkerStatus, type QueueList } from "../queue";
import { attentionCount, badgesBySession, openItems, queueOrder } from "../attention";
import { describeOutcome, runInBatches } from "../bulk";
import { LatestOnly } from "../refresh-gate";
import { liveIndicatorLabel, messageUnavailableReason, readinessReason, resumeUnavailableReason, startUnavailableReason } from "../desk-status";
import { parseTileSize, type TileSize } from "../navigation";
import { useWorkspace } from "./ExamWorkspace";
const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404;

/** A per-viewer preference kept in this browser only. */
function usePreference<T extends string | boolean>(key: string, fallback: T, parse: (raw: string) => T): [T, (value: T) => void] {
  const [value, setValue] = React.useState<T>(() => { try { const raw = localStorage.getItem(key); return raw == null ? fallback : parse(raw); } catch { return fallback; } });
  const set = (next: T) => { setValue(next); try { localStorage.setItem(key, String(next)); } catch { /* preference only */ } };
  return [value, set];
}

/**
 * The Live tab: one slim status bar (joined, in exam, needs attention; live viewing; tile size;
 * needs-attention filter), the candidate wall filling the rest, alerts in a right rail, and the
 * selected candidate's panel (?candidate=<session id>, linkable; Esc closes).
 */
export function CommandCenter() {
  const { id = "" } = useParams(); const workspace = useWorkspace();
  const can = workspace.can;
  const [params, setParams] = useSearchParams();
  const selected = params.get("candidate") ?? undefined;
  const select = React.useCallback((sessionId?: string) => {
    const next = new URLSearchParams(params);
    if (sessionId) next.set("candidate", sessionId); else next.delete("candidate");
    setParams(next, { replace: !!selected && !!sessionId });
  }, [params, selected]);
  const [size, setSize] = usePreference<TileSize>("pp.wallSize", "m", parseTileSize);
  const [attentionOnly, setAttentionOnly] = usePreference<boolean>("pp.wallAttentionOnly", false, (raw) => raw === "true");
  const [railOpen, setRailOpen] = usePreference<boolean>("pp.wallRail", true, (raw) => raw !== "false");
  const roster = useResource<{ items: unknown[] }>(() => api(`/api/v1/exams/${id}/enrollments`), [id]);
  const [snap, setSnap] = React.useState<Snapshot | null>(null); const [exam, setExam] = React.useState<any>(null);
  const [error, setError] = React.useState<unknown>(null); const [connection, setConnection] = React.useState("connecting");
  const [revision, setRevision] = React.useState(0);
  const [busy, setBusy] = React.useState(false); const [confirm, setConfirm] = React.useState(false); const [receipt, setReceipt] = React.useState<string>("");
  const [startBatch, setStartBatch] = React.useState<{ ids: string[]; key: string }>();
  const [recoverBatch, setRecoverBatch] = React.useState<{ ids: string[]; key: string }>();
  const [warningText, setWarningText] = React.useState("");
  const [progress, setProgress] = React.useState("");
  const [failures, setFailures] = React.useState("");
  const [covered, setCovered] = React.useState<string[]>([]);
  const [startAsked, setStartAsked] = React.useState(params.get("start") === "1");
  const warningKey = React.useRef<string | null>(null);
  const eligible = (snap?.sessions || []).filter((s) => s.lifecycle !== "ENDED" && s.desired !== "ENDED");
  const names = new Map((snap?.sessions || []).map((s) => [s.session_id, String(s.display_name || "Candidate")]));
  const ready = rosterOrder(snap?.sessions ?? []).slice(0, LIVE_ROOM_LIMIT).filter((s) => s.connectivity === "online" && s.lifecycle === "READY" && (s.desired ?? s.lifecycle) === "READY" && s.desktop_ready === true
    // The server refuses a start until every required check before the exam has passed.
    && (s.checks as { ready?: boolean } | undefined)?.ready !== false
    // ... and until the phone the policy requires is paired and connected (PHONE_NOT_PAIRED).
    && s.phone_ready !== false);
  const phoneMissing = (snap?.sessions ?? []).filter((s) => s.connectivity === "online" && s.lifecycle === "READY" && (s.desired ?? s.lifecycle) === "READY"
    && s.desktop_ready === true && s.phone_ready === false).length;
  const interrupted = (snap?.sessions || []).filter((s) => s.desired === "IN_EXAM" && s.lifecycle === "DEGRADED" && s.connectivity === "online");
  const liveRequired = exam?.start_requires_live_viewing === true;
  const coveredSet = new Set(covered);
  const startable = liveRequired ? ready.filter((s) => coveredSet.has(s.session_id)) : ready;
  const recoverable = liveRequired ? interrupted.filter((s) => coveredSet.has(s.session_id)) : interrupted;
  async function bulk(type: string, ids: string[], key: string, label: string, extra: Record<string, unknown> = {}) {
    setFailures(""); setProgress(`Sending to 0 of ${plural(ids.length, "candidate")}…`);
    const outcome = await runInBatches(ids, (batch, index) => api(`/api/v1/exams/${id}/commands/bulk`, { method: "POST", body: JSON.stringify({
      session_ids: batch, type, idempotency_key: `${key}:${index}`, ...extra }) }), (done, total) => setProgress(`Sending to ${done} of ${plural(total, "candidate")}…`));
    setProgress("");
    const text = describeOutcome(label, outcome, names);
    setReceipt(text.summary + " Each laptop confirms when the change is applied.");
    setFailures(text.failures);
    workspace.reload();
    return outcome;
  }
  // Snapshot plus deltas: pushed over the console socket (#92), polled every 2 s while push is down.
  const current = React.useRef<Snapshot | null>(null);
  const lastSnapshot = React.useRef(0);
  const aborter = React.useRef(new AbortController());
  React.useLayoutEffect(() => {
    const controller = new AbortController(); aborter.current = controller;
    current.current = null; setSnap(null); setError(null); setConnection("connecting");
    return () => controller.abort();
  }, [id]);
  async function snapshot(signal: AbortSignal) {
    const result: Snapshot = await api(`/api/v1/console/snapshot?exam_id=${id}&limit=500`, { signal });
    let cursor = (result as any).next_cursor;
    while (cursor != null && result.sessions.length < Number((result as any).total || Infinity)) {
      const page = await api(`/api/v1/console/snapshot?exam_id=${id}&limit=500&cursor=${cursor}`, { signal });
      if (!page.sessions.length || page.next_cursor === cursor) break;
      result.sessions.push(...page.sessions); cursor = page.next_cursor;
    }
    const detail = await api(`/api/v1/exams/${id}`, { signal });
    if (!signal.aborted) setExam(detail);
    lastSnapshot.current = Date.now();
    return result;
  }
  async function poll() {
    const { signal } = aborter.current;
    if (signal.aborted) return;
    try {
      if (!current.current || Date.now() - lastSnapshot.current > 15_000) current.current = await snapshot(signal);
      else {
        const deltas = await api(`/api/v1/console/deltas?exam_id=${id}&after_seq=${current.current.stream_seq}`, { signal });
        for (const delta of deltas.items || []) {
          const next = applyDelta(current.current!, delta);
          if (next === "resnapshot") { current.current = await snapshot(signal); break; }
          current.current = next;
        }
      }
      if (!signal.aborted) { setSnap(current.current); setConnection("connected"); setError(null); }
    } catch (e) {
      if (signal.aborted) return;
      setError(e); setConnection("reconnecting"); current.current = null;
      // An exam that doesn't exist (or isn't visible to this person) won't appear later: stop polling.
      if (isNotFound(e)) aborter.current.abort();
    }
  }
  function onPush(event: PushEvent) {
    if (event.type === "deltas") {
      // While a snapshot loads, batches are skipped: the snapshot includes them or the next batch shows a gap.
      if (!current.current) return;
      const next = applyBatch(current.current, event as unknown as DeltaBatch);
      if (next === "resnapshot") { current.current = null; pollNow(); return; }
      if (next !== current.current) { current.current = next; setSnap(next); }
    } else if (event.type === "snapshot_required" || event.type === "resync" || (event.type === "subscribed" && event.snapshot_required)) {
      current.current = null; pollNow();
    }
  }
  const { live, pollNow } = usePush(id ? { topic: "exam.deltas", exam_id: id } : null, onPush,
    { poll, intervalMs: 2000, cursor: () => current.current?.stream_seq });
  React.useEffect(() => { if (revision) { current.current = null; pollNow(); } }, [revision]);
  // Open queue items: what "Needs attention" means everywhere (attention.ts), the tile badges and the
  // exam-wide alarm when the automatic checks stop (#118). Queue pushes refresh it.
  const [queue, setQueue] = React.useState<QueueList | undefined>();
  // A late answer for the previous exam is aborted and ignored; an older answer never replaces a newer one (#145).
  const queueGate = React.useRef(new LatestOnly());
  React.useEffect(() => { queueGate.current.reset(id); setQueue(undefined); return () => queueGate.current.reset(); }, [id]);
  const refreshQueue = () => {
    if (!can("session.live_view")) return;
    const request = queueGate.current.begin(id);
    api(`/api/v1/exams/${id}/queue?status=open`, { signal: request.signal })
      .then((q: QueueList) => { if (request.accept()) setQueue(q); }).catch(() => request.settle());
  };
  usePush(id ? { topic: "exam.queue", exam_id: id } : null, (event) => { if (needsRefresh(event)) refreshQueue(); }, { poll: refreshQueue, intervalMs: 10_000 });
  const aiStatus = queue?.ai_worker ?? (snap as (Snapshot & { ai_worker?: AiWorkerStatus }) | null)?.ai_worker;
  const attention = queue ? attentionCount(queue) : undefined;
  const mediaOutage = activeMediaOutage(queue?.items);
  const badges = React.useMemo(() => badgesBySession(queue?.items ?? [], queue?.server_time), [queue]);
  // Exam-wide open items head the Alerts rail (#134).
  const systemAlerts = React.useMemo(() => queueOrder(openItems(queue?.items ?? []).filter((item) => item.kind === "system"))
    .map((item) => ({ id: item.id, headline: itemHeadline(item, queue!.server_time), text: itemSummary(item, queue!.server_time) ?? "Affects every candidate in this exam." })), [queue]);
  /** Live while pushed, Reconnecting… while the console falls back to polling. */
  const indicator = !snap && connection === "connecting" ? "connecting" : live && connection === "connected" ? "connected" : "reconnecting";
  async function bulkWarn() {
    setBusy(true); setError(null); setReceipt("");
    try {
      warningKey.current ||= crypto.randomUUID();
      await bulk("WARN", eligible.map((s) => s.session_id), warningKey.current, "Message", warningText.trim() ? { message: warningText.trim() } : {});
      warningKey.current = null; setWarningText("");
    } catch (e) { setError(e); } finally { setBusy(false); setConfirm(false); }
  }
  async function startReady() {
    if (!startBatch) return;
    setBusy(true); setError(null); setReceipt("");
    try { await bulk("EXAM_START", startBatch.ids, startBatch.key, "Start"); setStartBatch(undefined); }
    catch (err) { setError(err); } finally { setBusy(false); }
  }
  async function recoverAll() {
    if (!recoverBatch) return;
    setBusy(true); setError(null); setReceipt("");
    try { await bulk("RECOVER", recoverBatch.ids, recoverBatch.key, "Resume"); setRecoverBatch(undefined); }
    catch (err) { setError(err); } finally { setBusy(false); }
  }
  const sessions = snap?.sessions ?? [];
  const joined = sessions.length;
  const rosterSize = roster.data?.items.length;
  const connected = connection === "connected";
  const startReason = startUnavailableReason({ connected, examStatus: exam?.status, joined, ready: ready.length, startable: startable.length, liveRequired, phoneMissing });
  const resumeReason = resumeUnavailableReason({ connected, interrupted: interrupted.length, recoverable: recoverable.length });
  const messageReason = messageUnavailableReason({ connected, active: eligible.length });
  // "Start ready candidates" from the workspace header: ask once the desk has loaded; say why when it can't.
  React.useEffect(() => {
    if (!startAsked || !snap || !exam) return;
    if (!startReason) setStartBatch({ ids: startable.map((row) => row.session_id), key: crypto.randomUUID() });
    else setFailures(startReason);
    setStartAsked(false);
    const next = new URLSearchParams(params); next.delete("start"); setParams(next, { replace: true });
  }, [startAsked, snap, exam, startReason]);
  if (isNotFound(error) && !snap) return <main><EmptyState large icon="exams" title="This exam isn't available" description="The link may be out of date, or the exam belongs to another workspace."
    action={<Link className="button" to="/exams">Back to Exams</Link>}/></main>;
  const active = (s: (typeof sessions)[number]) => s.desired !== "ENDED" && s.lifecycle !== "ENDED";
  const nameOf = (s: (typeof sessions)[number]) => String(s.display_name || "Unnamed candidate");
  const reason = snap ? readinessReason({ examStatus: exam?.status, readiness: snap.readiness, joined, roster: rosterSize,
    blocked: sessions.filter((s) => s.lifecycle === "BLOCKED").length,
    unsettled: sessions.filter((s) => active(s) && (s.connectivity !== "online" || s.lifecycle === "DEGRADED")).length,
    offlineNames: rosterOrder(sessions).filter((s) => active(s) && s.connectivity !== "online").map(nameOf),
    interruptedNames: rosterOrder(sessions).filter((s) => active(s) && s.connectivity === "online" && s.lifecycle === "DEGRADED").map(nameOf) }) : null;
  // In the exam and online: the server's Candidates count (an offline laptop counts as offline, an interrupted one as interrupted).
  const inExam = sessions.filter((s) => s.lifecycle === "IN_EXAM" && s.desired !== "ENDED" && s.connectivity === "online").length;
  const chips = <>
    <span className="chip"><strong>{joined}</strong>{rosterSize != null ? ` of ${rosterSize}` : ""} joined</span>
    <span className="chip"><strong>{inExam}</strong> in exam</span>
    {/* Needs attention: the exam's open queue items (attention.ts), the same count as Alerts and the Flags tab. */}
    <Link className={`chip ${attention ? "is-attention" : ""}`} to={`/exams/${id}/flags`} title="Needs attention: flags waiting in this exam"><strong>{attention ?? "—"}</strong> needs attention</Link>
    <span className={`live-indicator is-${indicator}`} data-testid="connection-state" data-push={live ? "live" : "polling"} data-state={indicator} title={liveIndicatorLabel(indicator)}><span aria-hidden="true"/><span className={indicator === "connected" ? "sr-only" : ""}>{liveIndicatorLabel(indicator)}</span></span>
  </>;
  const menu = <>
    {can("session.command") && !resumeReason && <button className="button-small" disabled={busy} onClick={() => setRecoverBatch({ ids: recoverable.map((row) => row.session_id), key: crypto.randomUUID() })}>{`Resume ${recoverable.length} interrupted`}</button>}
    {can("session.warn") && !messageReason && <button className="button-small" disabled={busy} onClick={() => setConfirm(true)}>Message all</button>}
    <button className="icon-button" aria-label="Refresh the wall" title="Refresh" onClick={() => setRevision((n) => n + 1)}><Icon name="refresh" size={16}/></button>
  </>;
  const notices = <>
    {aiStatus?.state === "down" && <AiChecksAlarm silentS={aiStatus.silent_s}/>}
    {aiStatus?.state === "behind" && <AiChecksBehind status={aiStatus} now={queue?.server_time ?? Date.now()}/>}
    {mediaOutage?.alarm && <MediaOutageAlarm since={mediaOutage.alarm.since} now={queue!.server_time}/>}
    {liveRequired && can("session.command") && (ready.length > startable.length || interrupted.length > recoverable.length) && <div className="notice notice-warning" role="status"><Icon name="alert"/><span>Candidates can only start or resume while an invigilator watches them live. Start live viewing first.</span></div>}
    {reason && (exam?.status === "DRAFT" || rosterSize === 0) && <div className="notice" role="status" data-testid="readiness-reason"><Icon name="alert"/><span>{reason}</span><Link className="text-link" to={`/exams/${id}/setup`}>Go to Setup</Link></div>}
    <ErrorNotice error={error} retry={() => setRevision((n) => n + 1)}/>{progress && <div className="notice" role="status"><span>{progress}</span></div>}
    {receipt && <div className="notice notice-success" role="status"><Icon name="check"/><span>{receipt}</span><button className="icon-button" aria-label="Dismiss" onClick={() => setReceipt("")}><Icon name="close" size={14}/></button></div>}
    {failures && <div className="notice notice-warning" role="alert"><Icon name="alert"/><span>{failures}</span><button className="icon-button" aria-label="Dismiss" onClick={() => setFailures("")}><Icon name="close" size={14}/></button></div>}
  </>;
  return <main className="live-tab">
    <div className="live-notices">{notices}</div>
    {snap ? <ProctorDesk key={id} examId={id} sessions={snap.sessions} badges={badges} attention={attention} canWatch={can("session.live_view")} onCoverage={setCovered}
      mediaTransport={exam?.media_available ? exam?.media_transport : undefined} autoWatch={startAsked && liveRequired}
      wall={{ chips, menu, rosterCount: rosterSize, setupLink: `/exams/${id}/setup`, queueLink: `/exams/${id}/flags`, systemAlerts,
        size, onSize: setSize, attentionOnly, onAttentionOnly: setAttentionOnly, railOpen, onRail: setRailOpen, selected, onSelect: select }}
      renderPanel={(seat, view) => selected && <CandidatePanel key={selected} sessionId={selected} examId={id} onClose={() => select(undefined)}
        feeds={seat ? { screen: seat.screen, webcam: seat.webcam, phone: seat.phone, phoneFront: seat.phoneFront } : {}} viewing={view.watching}
        onStartViewing={can("session.live_view") ? view.startViewing : undefined}/>}/> : <Loading label="Connecting to the live desk…"/>}
    {confirm && <ConfirmDialog title="Message all candidates?" description={`Your message appears on the laptops of ${plural(eligible.length, "active candidate")}. Each laptop confirms when it is on screen.`} confirmLabel="Send message" busyLabel="Sending…" busy={busy} onConfirm={() => void bulkWarn()} onCancel={() => setConfirm(false)}>
      <label className="form-stack">Message to candidates<textarea maxLength={500} rows={3} value={warningText} onChange={(e) => setWarningText(e.target.value)} placeholder="For example: Please keep your eyes on your own screen."/><span className="field-help">Leave empty to send a standard reminder to follow the exam rules.</span></label></ConfirmDialog>}
    {startBatch && <ConfirmDialog title={`Start ${plural(startBatch.ids.length, "candidate")}?`} description="Each candidate's exam opens as soon as their laptop confirms the start."
      confirmLabel="Start exams" busyLabel="Starting…" busy={busy} onConfirm={() => void startReady()} onCancel={() => setStartBatch(undefined)}/>}
    {recoverBatch && <ConfirmDialog title={`Resume ${plural(recoverBatch.ids.length, "candidate")}?`} description="These candidates' laptops reconnected after an interruption. Each laptop runs its checks again before the exam continues, and lost time is added back automatically."
      confirmLabel="Resume exams" busyLabel="Resuming…" busy={busy} onConfirm={() => void recoverAll()} onCancel={() => setRecoverBatch(undefined)}/>}
  </main>;
}
