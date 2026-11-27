import React from "react";
import { Link } from "react-router-dom";
import { ExamsContext, isOpen } from "../exams";
import { EmptyState, PageHeader, SquareIcon, Status } from "../components/ui";
import { plural } from "../labels";

/** Entry point to the live desk: every exam currently open for candidates. */
export function LiveDesk() {
  const { exams } = React.useContext(ExamsContext);
  const open = exams.filter(isOpen);
  return <main>
    <PageHeader title="Live desk" description="Choose an open exam to watch candidates, start sessions and respond to alerts."/>
    <section className="panel">
      <div className="panel-heading"><h2>Open exams</h2><span className="muted">{plural(open.length, "exam")}</span></div>
      {open.length ? <ul className="row-list" style={{ borderTop: 0 }}>{open.map((exam) => <li key={exam.id} style={{ padding: "8px 20px" }}>
        <SquareIcon seed={exam.id} label={exam.title} large/>
        <div><strong><Link className="record-title" to={`/exams/${exam.id}`}>{exam.title}</Link></strong><small>{exam.code}</small></div>
        <Status value={exam.status}/><Link className="button button-small" to={`/exams/${exam.id}`}>Open live desk</Link>
      </li>)}</ul>
        : <EmptyState large icon="live" title="No exams are open" description="Open enrollment on an exam to supervise its candidates here." action={<Link className="button" to="/exams">Go to exams</Link>}/>}
    </section>
  </main>;
}
