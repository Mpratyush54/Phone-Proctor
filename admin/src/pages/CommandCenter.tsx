import React from "react";
import { Link, useParams } from "react-router-dom";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth";
import { LIVE_ROOM_LIMIT, ProctorDesk, rosterOrder } from "../components/ProctorDesk";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, MoreMenu, PageHeader, Status, useMediaQuery, useResource } from "../components/ui";
import { plural } from "../labels";
import { applyBatch, applyDelta, type DeltaBatch, type Snapshot } from "../stream";
import { needsRefresh, usePush, type PushEvent } from "../push";
import { AiChecksAlarm, AiChecksBehind } from "../components/AiChecksAlarm";
import { MediaOutageAlarm } from "../components/MediaOutageAlarm";
import { activeMediaOutage, itemHeadline, itemSummary, type AiWorkerStatus, type QueueList } from "../queue";
import { attentionCount, badgesBySession, openItems, queueOrder } from "../attention";
import { describeOutcome, runInBatches } from "../bulk";
import { LatestOnly } from "../refresh-gate";
import { joinedLabel, liveIndicatorLabel, messageUnavailableReason, readinessReason, resumeUnavailableReason, startUnavailableReason } from "../desk-status";
const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404;

export function CommandCenter() {
  const { id = "" } = useParams(); const auth = useAuth();
  /** Below this width the secondary page links move into a More menu so the breadcrumb keeps room. */
  const compact = useMediaQuery("(max-width: 1439px)");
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
  /** Candidates with a check before the exam waiting for a person. */
  const checksReview = (snap?.sessions || []).filter((s) => Number((s.checks as { review?: number } | undefined)?.review || 0) > 0).length;
  const checksUsed = (snap?.sessions || []).some((s) => Number((s.checks as { required?: number } | undefined)?.required || 0) > 0);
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
  // Open queue items: what "needs attention" means everywhere (attention.ts), the tile badges and the
  // exam-wide alarm when the automatic checks stop (#118). Queue pushes refresh it.
  const [queue, setQueue] = React.useState<QueueList | undefined>();
  // A late answer for the previous exam is aborted and ignored; an older answer never replaces a newer one (#145).
  const queueGate = React.useRef(new LatestOnly());
  React.useEffect(() => { queueGate.current.reset(id); setQueue(undefined); return () => queueGate.current.reset(); }, [id]);
  const refreshQueue = () => {
    if (!auth.can("session.live_view")) return;
    const request = queueGate.current.begin(id);
    api(`/api/v1/exams/${id}/queue?status=open`, { signal: request.signal })
      .then((q: QueueList) => { if (request.accept()) setQueue(q); }).catch(() => request.settle());
  };
  usePush(id ? { topic: "exam.queue", exam_id: id } : null, (event) => { if (needsRefresh(event)) refreshQueue(); }, { poll: refreshQueue, intervalMs: 10_000 });
  const aiStatus = queue?.ai_worker ?? (snap as (Snapshot & { ai_worker?: AiWorkerStatus }) | null)?.ai_worker;
  const attention = queue ? attentionCount(queue) : undefined;
  const mediaOutage = activeMediaOutage(queue?.items);
  const badges = React.useMemo(() => badgesBySession(queue?.items ?? [], queue?.server_time), [queue]);
  // Exam-wide open items head the Alerts list (#134).
  const systemAlerts = React.useMemo(() => queueOrder(openItems(queue?.items ?? []).filter((item) => item.kind === "system"))
    .map((item) => ({ id: item.id, headline: itemHeadline(item, queue!.server_time), text: itemSummary(item, queue!.server_time) ?? "Affects every candidate in this exam." })), [queue]);
  /** Header indicator: Live while pushed, Reconnecting… while the console falls back to polling. */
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
  if (isNotFound(error) && !snap) return <main className="command-center">
    <Link className="back-link" to="/live"><Icon name="back" size={15}/>Live desk</Link>
    <PageHeader title="Exam not found"/>
    <EmptyState large icon="exams" title="This exam isn't available" description="The link may be out of date, or the exam belongs to another workspace. Choose an exam from the live desk."
      action={<Link className="button" to="/live">Back to Live desk</Link>}/>
  </main>;
  const sessions = snap?.sessions ?? [];
  const joined = sessions.length;
  const rosterSize = roster.data?.items.length;
  const connected = connection === "connected";
  const active = (s: (typeof sessions)[number]) => s.desired !== "ENDED" && s.lifecycle !== "ENDED";
  const nameOf = (s: (typeof sessions)[number]) => String(s.display_name || "Unnamed candidate");
  const reason = snap ? readinessReason({ examStatus: exam?.status, readiness: snap.readiness, joined, roster: rosterSize,
    blocked: sessions.filter((s) => s.lifecycle === "BLOCKED").length,
    unsettled: sessions.filter((s) => active(s) && (s.connectivity !== "online" || s.lifecycle === "DEGRADED")).length,
    offlineNames: rosterOrder(sessions).filter((s) => active(s) && s.connectivity !== "online").map(nameOf),
    interruptedNames: rosterOrder(sessions).filter((s) => active(s) && s.connectivity === "online" && s.lifecycle === "DEGRADED").map(nameOf) }) : null;
  const startReason = startUnavailableReason({ connected, examStatus: exam?.status, joined, ready: ready.length, startable: startable.length, liveRequired, phoneMissing });
  const resumeReason = resumeUnavailableReason({ connected, interrupted: interrupted.length, recoverable: recoverable.length });
  const messageReason = messageUnavailableReason({ connected, active: eligible.length });
  const pageLinks = [{ label: "Exam setup", to: `/exams/${id}/setup` },
    ...(auth.can("exam.write") ? [{ label: "Question paper", to: `/exams/${id}/assessment` }] : []),
    ...(auth.can("results.mark") ? [{ label: "Results", to: `/exams/${id}/results` }] : [])];
  return <main className="command-center"><PageHeader eyebrow={exam?.code} title={exam?.title || "Live desk"} actions={<><span className="connection-state" data-testid="connection-state" data-push={live ? "live" : "polling"} data-state={indicator}><span className={`live-indicator is-${indicator}`}><span aria-hidden="true"/>{liveIndicatorLabel(indicator)}</span></span><button className="icon-button" aria-label="Refresh live desk" onClick={() => setRevision((n) => n + 1)}><Icon name="refresh"/></button>{auth.can("session.live_view") && <Link className="button" to={`/exams/${id}/queue`} aria-label={attention ? `Queue, ${attention} open` : "Queue"}>Queue{attention ? <span className="count">{attention}</span> : null}</Link>}{checksUsed && <Link className="button" to={`/exams/${id}/checks`}>Checks{checksReview ? <span className="count">{checksReview}</span> : null}</Link>}{compact ? <MoreMenu items={pageLinks}/> : pageLinks.map((link) => <Link key={link.to} className="button" to={link.to}>{link.label}</Link>)}</>}/>
    <div className="exam-state-rail"><div><span>Enrollment</span><Status value={exam?.status}/></div><div><span>Readiness</span><Status value={snap?.readiness}/></div><div><span>Candidates</span><strong>{snap ? joinedLabel(joined, rosterSize) : "—"}</strong></div><div><span>Needs attention</span><strong>{attention == null ? "—" : attention ? <Link className="text-link" to={`/exams/${id}/queue`}>{plural(attention, "open item")}</Link> : "Nothing open"}</strong></div></div>
    <p className="rail-note">{reason && <span className="rail-reason" data-testid="readiness-reason"><Icon name="alert" size={14}/>{reason}{(exam?.status === "DRAFT" || rosterSize === 0) && <Link className="text-link" to={`/exams/${id}/setup`}>Go to Exam setup</Link>}</span>}<span>Changes apply once each candidate's laptop confirms them.</span></p>
    <div className="command-center-actions">
      {auth.can("session.command") && <button disabled={busy || !!startReason} title={startReason ?? undefined} aria-describedby={startReason ? "desk-actions-help" : undefined}
        onClick={() => setStartBatch({ ids: startable.map((row) => row.session_id), key: crypto.randomUUID() })}>{startable.length ? `Start ${plural(startable.length, "ready candidate")}` : "Start ready candidates"}</button>}
      {auth.can("session.command") && <button disabled={busy || !!resumeReason} title={resumeReason ?? undefined}
        onClick={() => setRecoverBatch({ ids: recoverable.map((row) => row.session_id), key: crypto.randomUUID() })}>{recoverable.length ? `Resume ${plural(recoverable.length, "interrupted candidate")}` : "Resume interrupted candidates"}</button>}
      {auth.can("session.warn") && <button disabled={busy || !!messageReason} title={messageReason ?? undefined} onClick={() => setConfirm(true)}>Message all candidates</button>}
      {auth.can("session.command") && startReason && <span className="field-help" id="desk-actions-help">{startReason}</span>}</div>
    {liveRequired && auth.can("session.command") && (ready.length > startable.length || interrupted.length > recoverable.length) && <div className="notice notice-warning" role="status"><Icon name="alert"/><span>Candidates can only start or resume while an invigilator watches them live. Select “Start live viewing” below first.</span></div>}
    {aiStatus?.state === "down" && <AiChecksAlarm silentS={aiStatus.silent_s}/>}
    {aiStatus?.state === "behind" && <AiChecksBehind status={aiStatus} now={queue?.server_time ?? Date.now()}/>}
    {mediaOutage?.alarm && <MediaOutageAlarm since={mediaOutage.alarm.since} now={queue!.server_time}/>}
    <ErrorNotice error={error} retry={() => setRevision((n) => n + 1)}/>{progress && <div className="notice" role="status"><span>{progress}</span></div>}{receipt && <div className="notice notice-success" role="status"><Icon name="check"/><span>{receipt}</span></div>}
    {failures && <div className="notice notice-warning" role="alert"><Icon name="alert"/><span>{failures}</span></div>}
    {snap ? <ProctorDesk key={id} examId={id} sessions={snap.sessions} badges={badges} attention={attention} systemAlerts={systemAlerts} queueLink={`/exams/${id}/queue`} rosterCount={rosterSize} setupLink={`/exams/${id}/setup`} canWatch={auth.can("session.live_view")} onCoverage={setCovered} mediaTransport={exam?.media_available ? exam?.media_transport : undefined}/> : <Loading label="Connecting to the live desk…"/>}
    {confirm && <ConfirmDialog title="Message all candidates?" description={`Your message appears on the laptops of ${plural(eligible.length, "active candidate")}. Each laptop confirms when it is on screen.`} confirmLabel="Send message" busyLabel="Sending…" busy={busy} onConfirm={() => void bulkWarn()} onCancel={() => setConfirm(false)}>
      <label className="form-stack">Message to candidates<textarea maxLength={500} rows={3} value={warningText} onChange={(e) => setWarningText(e.target.value)} placeholder="For example: Please keep your eyes on your own screen."/><span className="field-help">Leave empty to send a standard reminder to follow the exam rules.</span></label></ConfirmDialog>}
    {startBatch && <ConfirmDialog title={`Start ${plural(startBatch.ids.length, "candidate")}?`} description="Each candidate's exam opens as soon as their laptop confirms the start."
      confirmLabel="Start exams" busyLabel="Starting…" busy={busy} onConfirm={() => void startReady()} onCancel={() => setStartBatch(undefined)}/>}
    {recoverBatch && <ConfirmDialog title={`Resume ${plural(recoverBatch.ids.length, "candidate")}?`} description="These candidates' laptops reconnected after an interruption. Each laptop runs its checks again before the exam continues, and lost time is added back automatically."
      confirmLabel="Resume exams" busyLabel="Resuming…" busy={busy} onConfirm={() => void recoverAll()} onCancel={() => setRecoverBatch(undefined)}/>}
  </main>;
}
