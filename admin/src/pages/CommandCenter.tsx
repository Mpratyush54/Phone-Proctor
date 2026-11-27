import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { LIVE_ROOM_LIMIT, ProctorDesk, rosterOrder } from "../components/ProctorDesk";
import { ConfirmDialog, ErrorNotice, Icon, Loading, PageHeader, Status } from "../components/ui";
import { applyDelta, type Snapshot } from "../stream";
import { describeOutcome, runInBatches } from "../bulk";
export function CommandCenter() {
  const { id = "" } = useParams(); const auth = useAuth();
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
  const ready = rosterOrder(snap?.sessions ?? []).slice(0, LIVE_ROOM_LIMIT).filter((s) => s.connectivity === "online" && s.lifecycle === "READY" && (s.desired ?? s.lifecycle) === "READY" && s.desktop_ready === true);
  const interrupted = (snap?.sessions || []).filter((s) => s.desired === "IN_EXAM" && s.lifecycle === "DEGRADED" && s.connectivity === "online");
  const liveRequired = exam?.start_requires_live_viewing === true;
  const coveredSet = new Set(covered);
  const startable = liveRequired ? ready.filter((s) => coveredSet.has(s.session_id)) : ready;
  const recoverable = liveRequired ? interrupted.filter((s) => coveredSet.has(s.session_id)) : interrupted;
  async function bulk(type: string, ids: string[], key: string, label: string, extra: Record<string, unknown> = {}) {
    setFailures(""); setProgress(`Sending to 0 of ${ids.length} candidates…`);
    const outcome = await runInBatches(ids, (batch, index) => api(`/api/v1/exams/${id}/commands/bulk`, { method: "POST", body: JSON.stringify({
      session_ids: batch, type, idempotency_key: `${key}:${index}`, ...extra }) }), (done, total) => setProgress(`Sending to ${done} of ${total} candidates…`));
    setProgress("");
    const text = describeOutcome(label, outcome, names);
    setReceipt(text.summary + " Each laptop still needs to acknowledge.");
    setFailures(text.failures);
    return outcome;
  }
  React.useEffect(() => {
    let active = true; let current: Snapshot | null = null; let timer: ReturnType<typeof setTimeout>; let lastSnapshot = 0;
    const controller = new AbortController(); setSnap(null); setError(null); setConnection("connecting");
    async function snapshot() {
      const result: Snapshot = await api(`/api/v1/console/snapshot?exam_id=${id}&limit=500`, { signal: controller.signal });
      let cursor = (result as any).next_cursor;
      while (cursor != null && result.sessions.length < Number((result as any).total || Infinity)) {
        const page = await api(`/api/v1/console/snapshot?exam_id=${id}&limit=500&cursor=${cursor}`, { signal: controller.signal });
        if (!page.sessions.length || page.next_cursor === cursor) break;
        result.sessions.push(...page.sessions); cursor = page.next_cursor;
      }
      const detail = await api(`/api/v1/exams/${id}`, { signal: controller.signal });
      if (active) { setSnap(result); setExam(detail); } lastSnapshot = Date.now(); return result;
    }
    async function poll() {
      try {
        if (!current || Date.now() - lastSnapshot > 15_000) current = await snapshot();
        else {
          const deltas = await api(`/api/v1/console/deltas?exam_id=${id}&after_seq=${current.stream_seq}`, { signal: controller.signal });
          for (const delta of deltas.items || []) { const next = applyDelta(current, delta); if (next === "resnapshot") { current = await snapshot(); break; } current = next; }
        }
        if (active) { setSnap(current); setConnection("connected"); setError(null); }
      } catch (e) { if (active) { setError(e); setConnection("reconnecting"); current = null; } }
      if (active) timer = setTimeout(() => void poll(), 2000);
    }
    void poll(); return () => { active = false; controller.abort(); clearTimeout(timer); };
  }, [id, revision]);
  async function bulkWarn() {
    setBusy(true); setError(null); setReceipt("");
    try {
      warningKey.current ||= crypto.randomUUID();
      await bulk("WARN", eligible.map((s) => s.session_id), warningKey.current, "Warning", warningText.trim() ? { message: warningText.trim() } : {});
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
    try { await bulk("RECOVER", recoverBatch.ids, recoverBatch.key, "Recovery"); setRecoverBatch(undefined); }
    catch (err) { setError(err); } finally { setBusy(false); }
  }
  return <main className="command-center"><Link className="back-link" to="/exams"><Icon name="back" size={15}/>All exams</Link><PageHeader eyebrow={exam?.code || "EXAM WORKSPACE"} title={exam?.title || "Exam workspace"} description="Live supervision and review alerts in one room." actions={<><Status value={connection}/><button className="icon-button" aria-label="Refresh exam" onClick={() => setRevision((n) => n + 1)}><Icon name="refresh"/></button></>}/>
    <div className="exam-state-rail"><div><span>Enrollment</span><Status value={exam?.status}/></div><div><span>Readiness</span><Status value={snap?.readiness}/></div><div><span>Candidate sessions</span><strong>{snap?.sessions.length ?? "—"}</strong></div><p>Commands take effect only after the connected device acknowledges them.</p></div>
    <div className="command-center-actions"><Link className="button" to={`/exams/${id}/setup`}>Exam setup</Link>
      {auth.can("exam.write") && <Link className="button" to={`/exams/${id}/assessment`}>Assessment and submissions</Link>}
      {auth.can("session.command") && <button disabled={busy || connection !== "connected" || exam?.status !== "OPEN" || !startable.length}
        title={liveRequired && ready.length && !startable.length ? "Start live viewing first." : undefined}
        onClick={() => setStartBatch({ ids: startable.map((row) => row.session_id), key: crypto.randomUUID() })}>Start ready candidates{startable.length ? ` (${startable.length})` : ""}</button>}
      {auth.can("session.command") && <button disabled={busy || connection !== "connected" || !recoverable.length}
        onClick={() => setRecoverBatch({ ids: recoverable.map((row) => row.session_id), key: crypto.randomUUID() })}>Recover all interrupted{recoverable.length ? ` (${recoverable.length})` : ""}</button>}
      {auth.can("session.warn") && <button disabled={busy || !eligible.length || connection !== "connected"} onClick={() => setConfirm(true)}>Warn all candidates</button>}</div>
    {liveRequired && auth.can("session.command") && (ready.length > startable.length || interrupted.length > recoverable.length) && <p className="notice notice-warning" role="status">Candidates can only start or resume while an invigilator is watching them live. Select “Start live viewing” on the candidate wall below, then start or recover them.</p>}
    <ErrorNotice error={error} retry={() => setRevision((n) => n + 1)}/>{progress && <div className="notice" role="status">{progress}</div>}{receipt && <div className="notice notice-success" role="status">{receipt}</div>}
    {failures && <div className="notice notice-warning" role="alert">{failures}</div>}
    {snap ? <ProctorDesk key={id} examId={id} sessions={snap.sessions} canWatch={auth.can("session.live_view")} onCoverage={setCovered}/> : <Loading label="Connecting to exam…"/>}
    {confirm && <ConfirmDialog title="Warn all candidates?" description={`A warning will be shown on the laptops of all ${eligible.length} active candidates in this exam. Each laptop confirms when the warning is on screen.`} confirmLabel="Send warnings" busy={busy} onConfirm={() => void bulkWarn()} onCancel={() => setConfirm(false)}>
      <label className="form-stack">Message to candidates<textarea maxLength={500} rows={3} value={warningText} onChange={(e) => setWarningText(e.target.value)} placeholder="For example: Please keep your eyes on your own screen."/><span className="field-help">Leave empty to send a standard reminder to follow the exam rules.</span></label></ConfirmDialog>}
    {startBatch && <ConfirmDialog title="Start ready candidates?" description={`Request a start for ${startBatch.ids.length} ready candidates. Each exam opens once the corresponding laptop acknowledges the command.`}
      confirmLabel="Start candidates" busy={busy} onConfirm={() => void startReady()} onCancel={() => setStartBatch(undefined)}/>}
    {recoverBatch && <ConfirmDialog title="Recover interrupted candidates?" description={`Resume the exam for ${recoverBatch.ids.length} candidates whose laptop reconnected after an interruption. Each laptop runs its checks again before the exam continues. Time lost during the interruption is added back automatically.`}
      confirmLabel="Recover candidates" busy={busy} onConfirm={() => void recoverAll()} onCancel={() => setRecoverBatch(undefined)}/>}
  </main>;
}
