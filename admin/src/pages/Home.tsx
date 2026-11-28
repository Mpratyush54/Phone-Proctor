import React from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ExamsContext, isOpen } from "../exams";
import { EmptyState, ErrorNotice, Icon, Loading, SquareIcon, Status, usePageTitle, useResource } from "../components/ui";
import { greeting, nameList, plural } from "../labels";
import { FINDING_LABELS, itemSummary, severityChip, type QueueItem, type QueueList } from "../queue";
import { attentionCount, openItems } from "../attention";

type Attention = { examId: string; examTitle: string; item: QueueItem; now: number };
type Appeal = { id: string; findingId: string; outcome?: string; appealReviewer?: string; requestedAt?: number };

/** The row's second line: the item's own summary, or its first flag, then the exam. */
function attentionLine(row: Attention): string {
  const flags = [...new Set((row.item.findings ?? []).map((f) => FINDING_LABELS[f.type] || "Flag"))];
  const listed = flags.length > 2 ? `${flags[0]} and ${plural(flags.length - 1, "more flag")}` : nameList(flags);
  return itemSummary(row.item, row.now) ?? (flags.length ? listed : "Waiting in the queue");
}

function firstName(name?: string, email?: string) {
  if (name?.trim()) return name.trim().split(/\s+/)[0];
  const local = email?.split("@")[0]?.split(/[._-]/)[0];
  return local ? local.charAt(0).toUpperCase() + local.slice(1) : "";
}

function Section({ title, count, link, children }: { title: string; count?: number; link?: { to: string; label: string }; children: React.ReactNode }) {
  const id = React.useId();
  return <section className="section" aria-labelledby={id}>
    <div className="section-heading"><h2 id={id}>{title}{count != null && <span className="count">{count}</span>}</h2>{link && <Link to={link.to}>{link.label}</Link>}</div>
    {children}
  </section>;
}

export function Home() {
  const auth = useAuth();
  usePageTitle("Home");
  const { exams } = React.useContext(ExamsContext);
  const open = exams.filter(isOpen);
  const openKey = open.map((e) => e.id).join(",");
  // "Needs attention" = each open exam's open queue items, exam-wide alarms included (attention.ts).
  const canWatch = auth.can("session.live_view");
  const attention = useResource<{ rows: Attention[]; total: number }>(async () => {
    if (!canWatch) return { rows: [], total: 0 };
    const rows: Attention[] = []; let total = 0;
    await Promise.all(open.slice(0, 10).map(async (exam) => {
      const queue: QueueList = await api(`/api/v1/exams/${exam.id}/queue?status=open`);
      total += attentionCount(queue);
      for (const item of openItems(queue.items)) rows.push({ examId: exam.id, examTitle: exam.title, item, now: queue.server_time });
    }));
    // Exam-wide alarms first, then the queue's own order (escalated, severity, oldest).
    const rank = (row: Attention) => (row.item.kind === "system" ? 10 : 0) + (row.item.escalated ? 5 : 0) + ({ high: 3, medium: 2, low: 1 }[row.item.severity] ?? 0);
    rows.sort((a, b) => rank(b) - rank(a) || a.item.created_at - b.item.created_at);
    return { rows, total };
  }, [openKey, canWatch]);
  const canReview = auth.can("review.annotate");
  const appeals = useResource<Appeal[]>(async () => canReview ? (await api("/api/v1/appeals")).items.filter((a: Appeal) => !a.outcome) : [], [canReview]);
  const name = firstName(auth.staff?.name, auth.staff?.email);
  const hello = `${greeting(new Date().getHours())}${name ? ", " + name : ""}.`;

  return <main>
    <h1 className="greeting">{hello}</h1>
    <Section title="Open exams" count={open.length} link={{ to: "/exams", label: "View all" }}>
      {open.length ? <ul className="row-list">{open.slice(0, 6).map((exam) => <li key={exam.id}>
        <SquareIcon seed={exam.id} label={exam.title} large/>
        <div><strong><Link className="record-title" to={`/exams/${exam.id}`}>{exam.title}</Link></strong><small>{exam.code}</small></div>
        <Status value={exam.status}/><Link className="button button-small" to={`/exams/${exam.id}`}>Open live desk</Link>
      </li>)}</ul>
        : <EmptyState title="No exams are open" description="Open enrollment on an exam to see it here and on the live desk."
          action={auth.can("exam.write") ? <Link className="button" to="/exams?create=1"><Icon name="plus" size={16}/>New exam</Link> : <Link className="button" to="/exams">View exams</Link>}/>}
    </Section>

    {canWatch && <Section title="Needs attention" count={attention.data?.total} link={open.length ? { to: "/live", label: "Live desk" } : undefined}>
      <ErrorNotice error={attention.error} retry={attention.retry}/>
      {attention.loading && open.length ? <Loading label="Checking the queues…"/> : attention.data?.rows.length ? <ul className="row-list">{attention.data.rows.slice(0, 8).map((row) => {
        const chip = severityChip(row.item);
        return <li key={row.item.id}>
          <span className="record-icon"><Icon name="alert" size={16}/></span>
          <div><strong>{row.item.display_name}</strong><small>{attentionLine(row)} · {row.examTitle}</small></div>
          <span className={`status status-${chip.tone}`}><span aria-hidden="true"/>{chip.label}</span>
          <Link className="button button-small" to={`/exams/${row.examId}/queue`}>Open queue</Link>
        </li>;
      })}</ul>
        : !attention.error && <EmptyState title="Nothing needs attention" description={open.length ? "Open items in an exam's queue appear here: flags from the automatic checks, spot checks and exam-wide alarms." : "When an exam is open, items waiting in its queue appear here."}/>}
      {!!attention.data && attention.data.total > 8 && <p className="field-help">Showing 8 of {plural(attention.data.total, "open item")}. Open an exam's queue to see the rest.</p>}
    </Section>}

    {canReview && <Section title="Pending appeals" count={appeals.data?.length} link={{ to: "/appeals", label: "View all" }}>
      <ErrorNotice error={appeals.error} retry={appeals.retry}/>
      {appeals.loading ? <Loading label="Loading appeals…"/> : appeals.data?.length ? <ul className="row-list">{appeals.data.slice(0, 5).map((appeal) => <li key={appeal.id}>
        <span className="record-icon"><Icon name="appeals" size={16}/></span>
        <div><strong>Appeal {appeal.id.slice(0, 8).toUpperCase()}</strong><small>{appeal.appealReviewer === auth.staff?.user_id ? "Assigned to you" : "Assigned to another reviewer"}{appeal.requestedAt ? " · requested " + new Date(appeal.requestedAt).toLocaleDateString() : ""}</small></div>
        <Status value="pending"/>
      </li>)}</ul>
        : !appeals.error && <EmptyState title="No pending appeals" description="Appeals waiting for an independent decision will appear here."
          action={<Link className="button" to="/appeals">Open appeals</Link>}/>}
    </Section>}
  </main>;
}
