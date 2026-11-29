import React from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ExamsContext, isOpen } from "../exams";
import { EmptyState, Icon, PageHeader, SquareIcon, Status, useResource } from "../components/ui";
import { plural } from "../labels";
import { ALARM_MARKERS, examAttention } from "../attention";
import type { QueueList } from "../queue";

/**
 * Entry point to the live desk: every exam currently open for candidates, each with its open queue
 * items ("Needs attention", attention.ts) and a marker while an exam-wide alarm is on (#134).
 */
export function LiveDesk() {
  const auth = useAuth();
  const { exams } = React.useContext(ExamsContext);
  const open = exams.filter(isOpen);
  const canWatch = auth.can("session.live_view");
  const openKey = open.map((e) => e.id).join(",");
  const attention = useResource<Record<string, ReturnType<typeof examAttention> | undefined>>(async () => {
    if (!canWatch) return {};
    const rows = await Promise.all(open.slice(0, 50).map(async (exam) => {
      try { return [exam.id, examAttention(await api(`/api/v1/exams/${exam.id}/queue?status=open`) as QueueList)] as const; }
      catch { return [exam.id, undefined] as const; }
    }));
    return Object.fromEntries(rows.filter((row) => row[1]));
  }, [openKey, canWatch]);
  React.useEffect(() => { const timer = setInterval(attention.refresh, 15_000); return () => clearInterval(timer); }, [openKey, canWatch]);
  // Exams with an alarm first, then the most open items; otherwise the list's own order.
  const rows = open.map((exam, index) => ({ exam, index, info: attention.data?.[exam.id] }))
    .sort((a, b) => Number(!!b.info?.alarm) - Number(!!a.info?.alarm) || (b.info?.count ?? 0) - (a.info?.count ?? 0) || a.index - b.index);
  return <main>
    <PageHeader title="Live desk" description="Choose an open exam to watch candidates, start sessions and respond to alerts."/>
    <section className="panel">
      <div className="panel-heading"><h2>Open exams</h2><span className="muted">{plural(open.length, "exam")}</span></div>
      {open.length ? <ul className="row-list live-desk-exams" style={{ borderTop: 0 }}>{rows.map(({ exam, info }) => <li key={exam.id} style={{ padding: "8px 20px" }}>
        <SquareIcon seed={exam.id} label={exam.title} large/>
        <div><strong><Link className="record-title" to={`/exams/${exam.id}`}>{exam.title}</Link></strong><small>{exam.code}</small></div>
        {info?.alarm && (info.alarms ?? ["checks"]).map((kind) => <span key={kind} className={kind === "behind" ? "status status-warning" : "status status-bad"} title={ALARM_MARKERS[kind].title}><Icon name="alert" size={12}/>{ALARM_MARKERS[kind].label}</span>)}
        {canWatch && info && (info.count
          ? <Link className="status status-warning live-desk-open" to={`/exams/${exam.id}/queue`} aria-label={`${exam.title}: ${plural(info.count, "open item")} in the queue`}><span aria-hidden="true"/>{plural(info.count, "open item")}</Link>
          : <span className="muted live-desk-open">Nothing open</span>)}
        <Status value={exam.status}/><Link className="button button-small" to={`/exams/${exam.id}`}>Open live desk</Link>
      </li>)}</ul>
        : <EmptyState large icon="live" title="No exams are open" description="Open enrollment on an exam to supervise its candidates here." action={<Link className="button" to="/exams">Go to exams</Link>}/>}
    </section>
  </main>;
}
