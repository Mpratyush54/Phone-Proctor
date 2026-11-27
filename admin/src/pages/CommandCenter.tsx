import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { LIVE_ROOM_LIMIT, ProctorDesk, rosterOrder } from "../components/ProctorDesk";
import { ConfirmDialog, ErrorNotice, Icon, Loading, PageHeader, Status } from "../components/ui";
import { applyDelta, type Snapshot } from "../stream";
export function CommandCenter() {
  const { id = "" } = useParams(); const auth = useAuth();
  const [snap, setSnap] = React.useState<Snapshot | null>(null); const [exam, setExam] = React.useState<any>(null);
  const [error, setError] = React.useState<unknown>(null); const [connection, setConnection] = React.useState("connecting");
  const [revision, setRevision] = React.useState(0);
  const [busy, setBusy] = React.useState(false); const [confirm, setConfirm] = React.useState(false); const [receipt, setReceipt] = React.useState<string>("");
  const [startBatch, setStartBatch] = React.useState<{ ids: string[]; key: string }>();
  const warningKey = React.useRef<string | null>(null);
  const eligible = (snap?.sessions || []).filter((s) => s.lifecycle !== "ENDED" && s.desired !== "ENDED");
  const ready = rosterOrder(snap?.sessions ?? []).slice(0, LIVE_ROOM_LIMIT).filter((s) => s.connectivity === "online" && s.lifecycle === "READY" && (s.desired ?? s.lifecycle) === "READY" && s.desktop_ready === true);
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
      const result = await api(`/api/v1/exams/${id}/commands/bulk`, { method: "POST", body: JSON.stringify({ session_ids: eligible.map((s) => s.session_id), type: "WARN", idempotency_key: warningKey.current }) });
      const rows = Array.isArray(result) ? result : result.results || [];
      const accepted = rows.filter((r: { ok: boolean }) => r.ok).length;
      setReceipt(`Warning accepted for ${accepted} session(s). ${rows.length - accepted} rejected. Device acknowledgment is shown in each session’s command history.`);
      warningKey.current = null;
      if (accepted !== rows.length) setError(new Error(rows.filter((r: { ok: boolean }) => !r.ok).map((r: { session_id: string; error: string }) => `Session ${r.session_id.slice(0, 8)}: ${r.error.replaceAll("_", " ").toLowerCase()}`).join("; ")));
    } catch (e) { setError(e); } finally { setBusy(false); setConfirm(false); }
  }
  async function startReady() {
    if (!startBatch) return;
    setBusy(true); setError(null);
    try {
      const result = await api(`/api/v1/exams/${id}/commands/bulk`, { method: "POST", body: JSON.stringify({
        session_ids: startBatch.ids, type: "EXAM_START", idempotency_key: startBatch.key,
      }) });
      const accepted = result.results.filter((row: { ok: boolean }) => row.ok).length;
      setReceipt(`Start accepted for ${accepted} of ${startBatch.ids.length} candidates. Each laptop still needs to acknowledge.`);
      setStartBatch(undefined);
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return <main className="command-center"><Link className="back-link" to="/exams"><Icon name="back" size={15}/>All exams</Link><PageHeader eyebrow={exam?.code || "EXAM WORKSPACE"} title={exam?.title || "Exam workspace"} description="Live supervision and review alerts in one room." actions={<><Status value={connection}/><button className="icon-button" aria-label="Refresh exam" onClick={() => setRevision((n) => n + 1)}><Icon name="refresh"/></button></>}/>
    <div className="exam-state-rail"><div><span>Enrollment</span><Status value={exam?.status}/></div><div><span>Readiness</span><Status value={snap?.readiness}/></div><div><span>Candidate sessions</span><strong>{snap?.sessions.length ?? "—"}</strong></div><p>Commands take effect only after the connected device acknowledges them.</p></div>
    <div className="command-center-actions"><Link className="button" to={`/exams/${id}/setup`}>Exam setup</Link>
      {auth.can("exam.write") && <Link className="button" to={`/exams/${id}/assessment`}>Assessment and submissions</Link>}
      {auth.can("session.command") && <button disabled={busy || connection !== "connected" || exam?.status !== "OPEN" || !ready.length}
        onClick={() => setStartBatch({ ids: ready.map((row) => row.session_id), key: crypto.randomUUID() })}>Start ready candidates</button>}
      {auth.can("session.warn") && <button disabled={busy || !eligible.length || connection !== "connected"} onClick={() => setConfirm(true)}>Warn all candidates</button>}</div>
    <ErrorNotice error={error} retry={() => setRevision((n) => n + 1)}/>{receipt && <div className="notice notice-success" role="status">{receipt}</div>}
    {snap ? <ProctorDesk key={id} examId={id} sessions={snap.sessions} canWatch={auth.can("session.live_view")}/> : <Loading label="Connecting to exam…"/>}
    {confirm && <ConfirmDialog title="Warn all candidates?" description={`A warning will be sent to all ${eligible.length} active candidate sessions shown in this exam. Each device will record its own receipt.`} confirmLabel="Send warnings" busy={busy} onConfirm={() => void bulkWarn()} onCancel={() => setConfirm(false)}/>}
    {startBatch && <ConfirmDialog title="Start ready candidates?" description={`Request a start for ${startBatch.ids.length} ready candidates. Each exam opens once the corresponding laptop acknowledges the command.`}
      confirmLabel="Start candidates" busy={busy} onConfirm={() => void startReady()} onCancel={() => setStartBatch(undefined)}/>}
  </main>;
}
