import React from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { api } from "../api/client";
import { ExamsContext, isOpen } from "../exams";
import { EmptyState, ErrorNotice, Loading, PageHeader, useResource } from "../components/ui";
import { parseReference, shortReference } from "../labels";

/**
 * Looks up the reference a candidate reads out from their exam page ("Reference for your
 * invigilator: C2599F2D") among the open exams' candidates, and opens that candidate.
 */
export function FindReference() {
  const { ref = "" } = useParams();
  const reference = parseReference(ref);
  const { exams } = React.useContext(ExamsContext);
  const open = exams.filter(isOpen);
  const key = open.map((e) => e.id).join(",");
  const match = useResource<string | null>(async () => {
    if (!reference) return null;
    for (const exam of open) {
      const snap: { sessions: { session_id: string }[] } = await api(`/api/v1/console/snapshot?exam_id=${exam.id}&limit=500`);
      const found = snap.sessions.find((s) => shortReference(s.session_id) === reference);
      if (found) return found.session_id;
    }
    return null;
  }, [reference, key]);
  if (match.data) return <Navigate to={`/sessions/${match.data}`} replace/>;
  return <main>
    <PageHeader title={`Reference ${reference ?? ref}`}/>
    <ErrorNotice error={match.error} retry={match.retry}/>
    {match.loading ? <Loading label="Looking up the reference…"/>
      : !match.error && <EmptyState large title={reference ? "No candidate found" : "That isn't a reference"}
        description={reference ? "No candidate in an open exam has this reference. Check the eight characters on the candidate's screen." : "A reference has eight letters and digits, as shown on the candidate's exam page."}
        action={<Link className="button" to="/exams?status=open">Back to open exams</Link>}/>}
  </main>;
}
