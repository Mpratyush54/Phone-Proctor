import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { EmptyState, ErrorNotice, Icon, Loading, PageHeader, useResource } from "../components/ui";
import { QuestionEditor } from "../components/QuestionEditor";
import "../components/exam-tools.css";
import { useAuth } from "../auth";
import { plural } from "../labels";
import { blankChoice, blankWritten, duplicateQuestion, MAX_QUESTIONS, moveQuestion, paperReady, questionIssues, removeQuestion, type Question } from "../paper-editor";
import { needsStepUp, verifyIdentity } from "../step-up";
import { useUnsavedChanges } from "../unsaved";
import { PaperEditorV2 } from "../paper/PaperEditorV2";
import { issuesByPath, shapeIssues, upgradePaper, type PaperV2 } from "../paper/templates";

type PaperV1 = { durationMinutes: number; instructions: string; restrictClipboard: boolean; questions: Question[] };
/** Version 1 papers (flat choice/written) or schemaVersion 2 papers (sections, every question type: paper/PaperEditorV2). */
type Paper = PaperV1 | PaperV2;
type Draft = { assessment: (Paper & { version: number; questionCount?: number }) | null; locked: boolean; redacted?: boolean };
const isV2 = (paper: Paper): paper is PaperV2 => (paper as PaperV2).schemaVersion === 2;
type Candidate = { id: string; displayName: string };
type Submission = { id: string; displayName: string; state: string; answered: number;
  signals?: { hidden: number; fullscreen_left: number; clipboard_blocked: number };
  score?: { correct: number; total: number }; camera: { absence: number; multipleFaces: number; unavailable: number }; sessionId?: string;
  capabilities?: { camera: { absence: number; multipleFaces: number; unavailable: number }; screen: { unavailable: number }; workspace: { unavailable: number };
    phone: { lost: number; unpaired: number }; connection: { disconnected: number; interrupted: number } };
  clock?: { creditedMinutes: number; adjustments: number } };
const blankPaper: PaperV1 = { durationMinutes: 45, instructions: "", restrictClipboard: true, questions: [] };

export function AssessmentSetup() {
  const { id = "" } = useParams(); const auth = useAuth();
  const prefix = "/api/v1/exams/" + id;
  const paper = useResource<Draft>(() => api(prefix + "/assessment"), [id]);
  const roster = useResource<{ items: Candidate[] }>(() => api(prefix + "/enrollments"), [id]);
  const [review, setReview] = React.useState(false);
  const [offset, setOffset] = React.useState(0);
  const results = useResource<{ items: Submission[]; total: number }>(
    () => api(prefix + "/submissions?offset=" + offset + "&order=" + (review ? "review" : "name")), [id, offset, review]);
  const [draft, setDraft] = React.useState<Paper>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>();
  const [notice, setNotice] = React.useState("");
  const [selected, setSelected] = React.useState("");
  const [code, setCode] = React.useState<{ code: string; expires: number; candidate: string }>();
  const [now, setNow] = React.useState(Date.now());
  const [showIssues, setShowIssues] = React.useState(false);
  const [moved, setMoved] = React.useState("");
  const [verifying, setVerifying] = React.useState(false);
  const focusAfterMove = React.useRef<string | null>(null);
  useUnsavedChanges(draft !== undefined);
  React.useEffect(() => {
    if (!focusAfterMove.current) return;
    document.getElementById(focusAfterMove.current)?.focus(); focusAfterMove.current = null;
  });
  React.useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(interval);
  }, []);
  const current = draft ?? paper.data?.assessment ?? blankPaper;
  const locked = paper.data?.locked !== false;
  const v2 = isV2(current);
  const readyToSave = v2 ? issuesByPath(current).all.length === 0 && shapeIssues(current).length === 0 : paperReady(current.questions);
  const v1 = current as PaperV1;
  /** The paper is hidden for this role, or exam admins must verify their identity first. */
  const hidden = !!paper.data?.redacted || needsStepUp(paper.error);
  const page = paper.data ?? (needsStepUp(paper.error) ? { assessment: null, locked: true, redacted: true } as Draft : null);

  function revise(index: number, question: Question) {
    setDraft({ ...v1, questions: v1.questions.map((q, i) => i === index ? question : q) });
  }
  function move(index: number, direction: -1 | 1) {
    const to = index + direction;
    setDraft({ ...v1, questions: moveQuestion(v1.questions, index, direction) });
    // Keep focus on the moved question's control; at the first or last place, use the other direction.
    const edge = to === 0 ? "down" : to === v1.questions.length - 1 ? "up" : direction === -1 ? "up" : "down";
    focusAfterMove.current = `question-${to}-${edge}`;
    setMoved(`Question ${index + 1} moved to position ${to + 1}.`);
  }
  async function verify() {
    setVerifying(true); setError(undefined);
    try { if (await verifyIdentity() === "verified") paper.retry(); } catch (err) { setError(err); } finally { setVerifying(false); }
  }
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(undefined); setNotice("");
    try { await action(); } catch (err) { setError(err); } finally { setBusy(false); }
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!readyToSave) {
      setShowIssues(true);
      const first = v2 ? -1 : v1.questions.findIndex((q) => questionIssues(q).length > 0);
      if (first >= 0) document.getElementById(`question-${first}`)?.scrollIntoView({ block: "center" });
      return;
    }
    await run(async () => {
      const body = isV2(current)
        ? { schemaVersion: 2, durationMinutes: current.durationMinutes, instructions: current.instructions, restrictClipboard: current.restrictClipboard, sections: current.sections }
        : { durationMinutes: current.durationMinutes, instructions: current.instructions, restrictClipboard: current.restrictClipboard, questions: current.questions };
      await api(prefix + "/assessment", { method: "PUT", headers: { "If-Match": String(paper.data?.assessment?.version || 0) },
        body: JSON.stringify(body) });
      setDraft(undefined); setShowIssues(false); paper.retry(); setNotice("Question paper saved. It locks when enrollment opens.");
    });
  }

  return <main>
    <Link className="back-link" to={`/exams/${id}/setup`}><Icon name="back" size={15}/>Exam setup</Link>
    <PageHeader title="Question paper" description="Write the questions and review submissions."/>
    {!needsStepUp(paper.error) && <ErrorNotice error={paper.error} retry={paper.retry}/>}<ErrorNotice error={error}/>
    {notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    {paper.loading && !page ? <Loading label="Loading question paper…"/> : page && <>
      {hidden ? <section className="panel"><div className="panel-heading"><div><h2>Questions</h2></div></div>
        <div className="panel-body paper-hidden"><Icon name="lock"/><div>
          <p>The question paper is hidden for your role. Exam admins can view it after verifying their identity.</p>
          {page.assessment && <p>{plural(page.assessment.questionCount ?? 0, "question")} · {plural(page.assessment.durationMinutes, "minute")} time limit.</p>}
          {auth.can("paper.read") && <div className="heading-actions"><button disabled={verifying} onClick={() => void verify()}><Icon name="lock" size={15}/>{verifying ? "Verifying…" : "Verify identity"}</button></div>}
        </div></div></section>
      : <section className="panel">
        <div className="panel-heading"><div><h2>Questions</h2>
        <p>{locked ? "Enrollment is open, so the questions and time limit are locked." : "Candidates see one question at a time, in a shuffled order that stays the same for them."}</p></div>
        {draft && !locked && <span className="unsaved-label">Unsaved</span>}</div>
        {locked && !page.assessment ? <EmptyState title="No question paper" description="This exam opened without a question paper. To add one, create a new draft exam."/>
          : <form className="panel-body" onSubmit={save}><fieldset disabled={locked || busy} className="assessment-editor">
            <label>Time limit in minutes<input type="number" required min={1} max={480} value={current.durationMinutes}
              onChange={(e) => setDraft({ ...current, durationMinutes: e.target.valueAsNumber || 0 })}/></label>
            <label>Instructions for candidates<textarea value={current.instructions} maxLength={4000} rows={3} onChange={(e) => setDraft({ ...current, instructions: e.target.value })}/></label>
            <label className="assessment-check"><input type="checkbox" checked={current.restrictClipboard}
              onChange={(e) => setDraft({ ...current, restrictClipboard: e.target.checked })}/> Stop candidates copying question text</label>
            <p className="field-help">This only applies inside the exam page. Use managed laptops when the exam needs system-wide restrictions.</p>
            {isV2(current) ? <PaperEditorV2 paper={current} onChange={(next) => setDraft(next)} editable={!locked} showIssues={showIssues}/> : <>
            {v1.questions.map((q, index) => <QuestionEditor key={index} question={q} index={index} total={v1.questions.length}
              editable={!locked} showIssues={showIssues} canDuplicate={v1.questions.length < MAX_QUESTIONS}
              onChange={(next) => revise(index, next)} onMove={(direction) => move(index, direction)}
              onDuplicate={() => { setDraft({ ...v1, questions: duplicateQuestion(v1.questions, index) }); setMoved(`Question ${index + 1} duplicated as question ${index + 2}.`); }}
              onRemove={() => setDraft({ ...v1, questions: removeQuestion(v1.questions, index) })}/>)}
            <p className="sr-only" role="status" aria-live="polite">{moved}</p>
            {!locked && showIssues && !readyToSave && <div className="notice notice-error" role="alert"><Icon name="alert"/><span>{v1.questions.length ? `Fix ${plural(v1.questions.filter((q) => questionIssues(q).length).length, "question")} before saving. The problems are listed under each one.` : "Add at least one question before saving."}</span></div>}
            </>}
            {!locked && <div className="candidate-buttons">
              {!v2 && <>
                <button type="button" disabled={v1.questions.length >= MAX_QUESTIONS} onClick={() => setDraft({ ...v1, questions: [...v1.questions, blankChoice()] })}>Add multiple choice</button>
                <button type="button" disabled={v1.questions.length >= MAX_QUESTIONS} onClick={() => setDraft({ ...v1, questions: [...v1.questions, blankWritten()] })}>Add written question</button>
                <button type="button" onClick={() => setDraft(upgradePaper(v1))}>Use sections and more question types</button></>}
              <button className="button-primary" disabled={!draft || busy}>{busy ? "Saving…" : "Save question paper"}</button>
            </div>}
          </fieldset></form>}
      </section>}
      {locked && page.assessment && auth.can("roster.import") && <section className="panel"><div className="panel-heading"><div><h2>Candidate access</h2>
        <p>Candidates who sign in to the Phone-Proctor app with their User ID and password get their exam page automatically: they need no code. Generate sign-in details on <Link className="text-link" to={`/exams/${id}/setup`}>Exam setup</Link>.</p></div></div>
        <details className="panel-body other-ways-codes"><summary>Other ways to connect: candidate codes</summary>
          <ErrorNotice error={roster.error} retry={roster.retry}/>
          <p className="field-help">For a laptop connected with a laptop token, the candidate enters a candidate code on the exam page. A code works once and expires after 30 minutes. Issuing a new one signs the candidate out of their current exam page; saved answers are kept.</p>
          <label>Candidate<select value={selected} onChange={(e) => { setSelected(e.target.value); setCode(undefined); }}>
            <option value="">Select a candidate</option>{roster.data?.items.map((row) => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></label>
          <div className="candidate-buttons"><button disabled={!selected || busy} onClick={() => void run(async () => {
            const result = await api(prefix + "/candidate-codes", { method: "POST", body: JSON.stringify({ enrollmentId: selected }) });
            setNow(Date.now()); setCode({ ...result, candidate: roster.data?.items.find((row) => row.id === selected)?.displayName || "Candidate" });
          })}>Issue candidate code</button></div>
          {code && (now >= code.expires ? <p role="status" className="muted">This candidate code has expired. Issue a new one.</p> : <div role="status" className="pairing-fields"><span className="field-help">Candidate code for {code.candidate}</span><div className="copy-field"><code>{code.code}</code><button className="button-small" onClick={() => void navigator.clipboard.writeText(code.code).then(() => setNotice("Candidate code copied.")).catch(() => setNotice("Select the displayed code to copy it."))}>Copy</button><button className="button-small" onClick={() => setCode(undefined)}>Hide</button></div></div>)}
        </details>
      </section>}
      <section className="panel"><div className="panel-heading"><div><h2>Submissions</h2>
        <p>Multiple choice is scored automatically. Written answers and exam-page signals are here for review.</p></div>
        <button onClick={results.retry} disabled={results.loading}><Icon name="refresh" size={15}/>Refresh</button></div><div className="panel-body">
        <ErrorNotice error={results.error} retry={results.retry}/>
        <label className="assessment-check"><input type="checkbox" checked={review} onChange={(e) => { setOffset(0); setReview(e.target.checked); }}/> Show candidates with signals first</label>
        {results.loading && !results.data ? <Loading label="Loading submissions…"/> :
          !results.data?.items.length ? <EmptyState title="No candidates yet" description="Submissions appear here once candidates are on the roster."/> :
          results.data.items.map((row) => <details className="assessment-question" key={row.id}>
              <summary>{row.displayName} · {row.state} · {row.answered} answered{row.score?.total ? ` · ${row.score.correct} of ${row.score.total} multiple choice correct` : ""}</summary>
              <p>{row.signals ? `Exam page hidden ${plural(row.signals.hidden, "time")}, full screen left ${plural(row.signals.fullscreen_left, "time")}, copying blocked ${plural(row.signals.clipboard_blocked, "time")}.` : "No exam-page signals recorded."}</p>
              {row.capabilities ? <ul className="capability-summary">
                <li><strong>Camera:</strong> {plural(row.capabilities.camera.absence, "sustained absence", "sustained absences")}, {plural(row.capabilities.camera.multipleFaces, "multiple-face observation")}, {plural(row.capabilities.camera.unavailable, "camera interruption")}.</li>
                <li><strong>Screen:</strong> {plural(row.capabilities.screen.unavailable, "screen-sharing interruption")}.</li>
                <li><strong>Exam window:</strong> left the foreground or full screen {plural(row.capabilities.workspace.unavailable, "time")}.</li>
                <li><strong>Phone:</strong> stopped responding {plural(row.capabilities.phone.lost, "time")}, unpaired {plural(row.capabilities.phone.unpaired, "time")}.</li>
                <li><strong>Connection:</strong> {plural(row.capabilities.connection.disconnected, "laptop disconnection")}, {plural(row.capabilities.connection.interrupted, "interruption")} reported by the laptop.</li>
                {row.clock && row.clock.adjustments > 0 && <li><strong>Exam clock:</strong> {plural(row.clock.creditedMinutes, "minute")} added back across {plural(row.clock.adjustments, "interruption")}.</li>}
              </ul> : <p>Camera: {plural(row.camera.absence, "sustained absence", "sustained absences")}, {plural(row.camera.multipleFaces, "multiple-face observation")}, {plural(row.camera.unavailable, "camera interruption")}.</p>}
              <p>Signals are reasons to review the timeline, not conclusions. Scores use the submitted answers.</p>
              {row.sessionId && <Link className="text-link" to={`/sessions/${row.sessionId}`}>Open session timeline</Link>}
              {row.state === "Submitted" && auth.can("results.mark") && <WrittenAnswers url={`${prefix}/submissions/${row.id}`}/>}
            </details>)}
        {!!results.data?.total && <div className="candidate-buttons"><button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous candidates</button>
          <span className="muted">{offset + 1}–{Math.min(offset + 50, results.data.total)} of {results.data.total}</span>
          <button disabled={offset + 50 >= results.data.total} onClick={() => setOffset(offset + 50)}>Next candidates</button></div>}
      </div></section>
    </>}
  </main>;
}

function WrittenAnswers({ url }: { url: string }) {
  // Prompts come back only after identity verification with paper access, or once the exam is closed.
  const [items, setItems] = React.useState<Array<{ question?: number; prompt?: string; answer: string }>>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>();
  async function load() {
    setBusy(true); setError(undefined);
    try { setItems((await api(url)).written); }
    catch (err) { setError(err); } finally { setBusy(false); }
  }
  return <div><ErrorNotice error={error}/>
    {!items ? <button disabled={busy} onClick={() => void load()}>{busy ? "Loading…" : "Show written answers"}</button>
      : items.length === 0 ? <p className="muted">This paper has no written questions.</p>
      : items.map((item, index) => <div key={index}><h3>{item.prompt ?? `Written question ${item.question ?? index + 1}`}</h3><p className="candidate-instructions">{item.answer || "No answer submitted."}</p></div>)}</div>;
}
