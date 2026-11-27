import React from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { ExamsContext, isOpen } from "../exams";
import { EmptyState, ErrorNotice, Icon, Loading, SquareIcon, Status, usePageTitle, useResource } from "../components/ui";
import { greeting } from "../labels";

type Session = { session_id: string; display_name?: string; lifecycle: string; desired?: string; connectivity: string;
  observation_signal?: { kind: string; at: number }; phone_signal?: { kind: string; at: number }; connection_signal?: { kind: string; at: number };
  stream_signal?: { kind: string; at: number }; risk?: number };
type Attention = { examId: string; examTitle: string; session: Session; reason: string };
type Appeal = { id: string; findingId: string; outcome?: string; appealReviewer?: string; requestedAt?: number };

const signalLabels: Record<string, string> = {
  FACE_ABSENT: "Face not visible", MULTIPLE_FACES: "More than one face visible", OBSERVATION_UNAVAILABLE: "Observation interrupted",
  DISCONNECTED: "Laptop disconnected", PHONE_LOST: "Phone stopped responding", PHONE_UNPAIRED: "Phone unpaired", STREAM_LOST: "Live stream stopped",
};
const RECENT_MS = 15 * 60_000;
/** Risk score at which the server queues a candidate for an invigilator (server/src/triage.ts). */
const FLAGGED_RISK = 4;
const FLAGGED_REASON = "Flagged by the automatic checks";

export function attentionReason(s: Session, now: number): string | null {
  if (s.lifecycle === "DEGRADED") return "Exam interrupted";
  if (s.lifecycle === "BLOCKED") return "Blocked before starting";
  if ((s.desired ?? s.lifecycle) === "IN_EXAM" && s.connectivity !== "online") return "Laptop offline during the exam";
  if (Number(s.risk || 0) >= FLAGGED_RISK) return FLAGGED_REASON;
  const recent = [s.observation_signal, s.phone_signal, s.connection_signal, s.stream_signal].filter((x): x is { kind: string; at: number } => !!x && now - x.at < RECENT_MS && !!signalLabels[x.kind]).sort((a, b) => b.at - a.at)[0];
  return recent ? signalLabels[recent.kind] : null;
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
  const attention = useResource<Attention[]>(async () => {
    const now = Date.now(); const rows: Attention[] = [];
    await Promise.all(open.slice(0, 10).map(async (exam) => {
      const snap: { sessions: Session[] } = await api(`/api/v1/console/snapshot?exam_id=${exam.id}&limit=500`);
      for (const session of snap.sessions) { const reason = attentionReason(session, now); if (reason) rows.push({ examId: exam.id, examTitle: exam.title, session, reason }); }
    }));
    return rows;
  }, [openKey]);
  const canReview = auth.can("review.annotate");
  const appeals = useResource<Appeal[]>(async () => canReview ? (await api("/api/v1/appeals")).items.filter((a: Appeal) => !a.outcome) : [], [canReview]);
  const name = firstName(auth.staff?.name, auth.staff?.email);
  const hello = `${greeting(new Date().getHours())}${name ? ", " + name : ""}.`;

  return <main>
    <h1 className="greeting">{hello}</h1>
    <Section title="Today's exams" count={open.length} link={{ to: "/exams", label: "View all" }}>
      {open.length ? <ul className="row-list">{open.slice(0, 6).map((exam) => <li key={exam.id}>
        <SquareIcon seed={exam.id} label={exam.title} large/>
        <div><strong><Link className="record-title" to={`/exams/${exam.id}`}>{exam.title}</Link></strong><small>{exam.code}</small></div>
        <Status value={exam.status}/><Link className="button button-small" to={`/exams/${exam.id}`}>Open live desk</Link>
      </li>)}</ul>
        : <EmptyState title="No exams open today" description="Open enrollment on an exam to see it here and on the live desk."
          action={auth.can("exam.write") ? <Link className="button" to="/exams?create=1"><Icon name="plus" size={16}/>New exam</Link> : <Link className="button" to="/exams">View exams</Link>}/>}
    </Section>

    <Section title="Needs attention" count={attention.data?.length} link={open.length ? { to: "/live", label: "Live desk" } : undefined}>
      <ErrorNotice error={attention.error} retry={attention.retry}/>
      {attention.loading && open.length ? <Loading label="Checking candidates…"/> : attention.data?.length ? <ul className="row-list">{attention.data.slice(0, 8).map((row) => <li key={row.session.session_id}>
        <span className="record-icon"><Icon name="alert" size={16}/></span>
        <div><strong>{String(row.session.display_name || "Candidate")}</strong><small>{row.reason} · {row.examTitle}</small></div>
        <Status value={row.session.lifecycle}/>{row.reason === FLAGGED_REASON
          ? <Link className="button button-small" to={`/exams/${row.examId}/queue`}>Open queue</Link>
          : <Link className="button button-small" to={`/sessions/${row.session.session_id}`}>View</Link>}
      </li>)}</ul>
        : !attention.error && <EmptyState title="Nothing needs attention" description={open.length ? "Candidates with interruptions or recent alerts will appear here." : "When an exam is open, candidates who need a closer look appear here."}/>}
    </Section>

    {canReview && <Section title="Pending appeals" count={appeals.data?.length} link={{ to: "/appeals", label: "View all" }}>
      <ErrorNotice error={appeals.error} retry={appeals.retry}/>
      {appeals.loading ? <Loading label="Loading appeals…"/> : appeals.data?.length ? <ul className="row-list">{appeals.data.slice(0, 5).map((appeal) => <li key={appeal.id}>
        <span className="record-icon"><Icon name="appeals" size={16}/></span>
        <div><strong>Appeal {appeal.id.slice(0, 8).toUpperCase()}</strong><small>{appeal.appealReviewer === auth.staff?.user_id ? "Assigned to you" : "Assigned to another reviewer"}{appeal.requestedAt ? " · requested " + new Date(appeal.requestedAt).toLocaleDateString() : ""}</small></div>
        <Status value="pending"/>
      </li>)}</ul>
        : !appeals.error && <EmptyState title="No pending appeals" description="Appeals waiting for an independent decision will appear here."
          action={<Link className="button" to="/review">Go to review</Link>}/>}
    </Section>}
  </main>;
}
