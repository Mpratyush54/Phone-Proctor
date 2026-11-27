import React from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api/client";
import { EmptyState, ErrorNotice, Icon, Loading, PageHeader, useResource } from "../components/ui";
import { plural } from "../labels";
import { useUnsavedChanges } from "../unsaved";

type Question = { type: "choice"; prompt: string; options: string[]; correct: number }
  | { type: "written"; prompt: string };
type Paper = { durationMinutes: number; instructions: string; restrictClipboard: boolean; questions: Question[] };
type Draft = { assessment: (Paper & { version: number }) | null; locked: boolean };
type Candidate = { id: string; displayName: string };
type Submission = { id: string; displayName: string; state: string; answered: number;
  signals?: { hidden: number; fullscreen_left: number; clipboard_blocked: number };
  score?: { correct: number; total: number }; camera: { absence: number; multipleFaces: number; unavailable: number }; sessionId?: string;
  capabilities?: { camera: { absence: number; multipleFaces: number; unavailable: number }; screen: { unavailable: number }; workspace: { unavailable: number };
    phone: { lost: number; unpaired: number }; connection: { disconnected: number; interrupted: number } };
  clock?: { creditedMinutes: number; adjustments: number } };
const blankPaper: Paper = { durationMinutes: 45, instructions: "", restrictClipboard: true, questions: [] };

export function AssessmentSetup() {
  const { id = "" } = useParams();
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
  useUnsavedChanges(draft !== undefined);
  React.useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(interval);
  }, []);
  const current = draft ?? paper.data?.assessment ?? blankPaper;
  const locked = paper.data?.locked !== false;
  const readyToSave = current.questions.length > 0 && current.questions.every((q) => q.prompt.trim() &&
    (q.type === "written" || (q.options.every((a) => a.trim()) && new Set(q.options.map((a) => a.trim())).size === q.options.length)));

  function revise(index: number, question: Question) {
    setDraft({ ...current, questions: current.questions.map((q, i) => i === index ? question : q) });
  }
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(undefined); setNotice("");
    try { await action(); } catch (err) { setError(err); } finally { setBusy(false); }
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    await run(async () => {
      const { durationMinutes, instructions, restrictClipboard, questions } = current;
      await api(prefix + "/assessment", { method: "PUT", headers: { "If-Match": String(paper.data?.assessment?.version || 0) },
        body: JSON.stringify({ durationMinutes, instructions, restrictClipboard, questions }) });
      setDraft(undefined); paper.retry(); setNotice("Question paper saved. It locks when enrollment opens.");
    });
  }

  return <main>
    <Link className="back-link" to={`/exams/${id}/setup`}><Icon name="back" size={15}/>Exam setup</Link>
    <PageHeader title="Question paper" description="Write the questions, issue candidate codes and review submissions."/>
    <ErrorNotice error={paper.error} retry={paper.retry}/><ErrorNotice error={error}/>
    {notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    {paper.loading && !paper.data ? <Loading label="Loading question paper…"/> : paper.data && <>
      <section className="panel">
        <div className="panel-heading"><div><h2>Questions</h2>
        <p>{locked ? "Enrollment is open, so the questions and time limit are locked." : "Candidates see one question at a time, in a shuffled order that stays the same for them."}</p></div></div>
        {locked && !paper.data.assessment ? <EmptyState title="No question paper" description="This exam opened without a question paper. To add one, create a new draft exam."/>
          : <form className="panel-body" onSubmit={save}><fieldset disabled={locked || busy} className="assessment-editor">
            <label>Time limit in minutes<input type="number" required min={1} max={480} value={current.durationMinutes}
              onChange={(e) => setDraft({ ...current, durationMinutes: e.target.valueAsNumber || 0 })}/></label>
            <label>Instructions for candidates<textarea value={current.instructions} maxLength={4000} rows={3} onChange={(e) => setDraft({ ...current, instructions: e.target.value })}/></label>
            <label className="assessment-check"><input type="checkbox" checked={current.restrictClipboard}
              onChange={(e) => setDraft({ ...current, restrictClipboard: e.target.checked })}/> Stop candidates copying question text</label>
            <p className="field-help">This only applies inside the exam page. Use managed laptops when the exam needs system-wide restrictions.</p>
            {current.questions.map((q, index) => <section className="assessment-question" key={index}>
              <h3>Question {index + 1} · {q.type === "choice" ? "Multiple choice" : "Written response"}</h3>
              <label>Question text<textarea value={q.prompt} rows={2} required maxLength={3000} onChange={(e) => revise(index, { ...q, prompt: e.target.value })}/></label>
              {q.type === "choice" && <>
                {q.options.map((option, i) => <label key={i}>Choice {i + 1}<input value={option} required maxLength={600}
                  onChange={(e) => revise(index, { ...q, options: q.options.map((old, n) => n === i ? e.target.value : old) })}/></label>)}
                <label>Correct choice<select value={q.correct} onChange={(e) => revise(index, { ...q, correct: Number(e.target.value) })}>
                  {q.options.map((_, i) => <option key={i} value={i}>Choice {i + 1}</option>)}</select></label>
              </>}
              {!locked && <button type="button" onClick={() => setDraft({ ...current, questions: current.questions.filter((_, i) => i !== index) })}>Remove question {index + 1}</button>}
            </section>)}
            {!locked && <div className="candidate-buttons">
              <button type="button" disabled={current.questions.length >= 60} onClick={() => setDraft({ ...current, questions: [...current.questions, { type: "choice", prompt: "", options: ["", "", "", ""], correct: 0 }] })}>Add multiple choice</button>
              <button type="button" disabled={current.questions.length >= 60} onClick={() => setDraft({ ...current, questions: [...current.questions, { type: "written", prompt: "" }] })}>Add written question</button>
              <button className="button-primary" disabled={!draft || !readyToSave}>{busy ? "Saving…" : "Save question paper"}</button>
            </div>}
          </fieldset></form>}
      </section>
      {locked && paper.data.assessment && <section className="panel"><div className="panel-heading"><div><h2>Candidate codes</h2>
        <p>Give each candidate their candidate code and laptop token. A candidate code works once and expires after 30 minutes. Issuing a new one signs the candidate out of their current exam page; saved answers are kept.</p></div></div>
        <div className="panel-body">
          <ErrorNotice error={roster.error} retry={roster.retry}/>
          <p className="field-help">Candidates enter both in the installed Phone-Proctor app.</p>
          <label>Candidate<select value={selected} onChange={(e) => { setSelected(e.target.value); setCode(undefined); }}>
            <option value="">Select a candidate</option>{roster.data?.items.map((row) => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></label>
          <div className="candidate-buttons"><button disabled={!selected || busy} onClick={() => void run(async () => {
            const result = await api(prefix + "/candidate-codes", { method: "POST", body: JSON.stringify({ enrollmentId: selected }) });
            setNow(Date.now()); setCode({ ...result, candidate: roster.data?.items.find((row) => row.id === selected)?.displayName || "Candidate" });
          })}>Issue candidate code</button></div>
          {code && (now >= code.expires ? <p role="status" className="muted">This candidate code has expired. Issue a new one.</p> : <div role="status" className="pairing-fields"><span className="field-help">Candidate code for {code.candidate}</span><div className="copy-field"><code>{code.code}</code><button className="button-small" onClick={() => void navigator.clipboard.writeText(code.code).then(() => setNotice("Candidate code copied.")).catch(() => setNotice("Select the displayed code to copy it."))}>Copy</button><button className="button-small" onClick={() => setCode(undefined)}>Hide</button></div></div>)}
        </div>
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
              {row.state === "Submitted" && <WrittenAnswers url={`${prefix}/submissions/${row.id}`}/>}
            </details>)}
        {!!results.data?.total && <div className="candidate-buttons"><button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous candidates</button>
          <span className="muted">{offset + 1}–{Math.min(offset + 50, results.data.total)} of {results.data.total}</span>
          <button disabled={offset + 50 >= results.data.total} onClick={() => setOffset(offset + 50)}>Next candidates</button></div>}
      </div></section>
    </>}
  </main>;
}

function WrittenAnswers({ url }: { url: string }) {
  const [items, setItems] = React.useState<Array<{ prompt: string; answer: string }>>();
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
      : items.map((item, index) => <div key={index}><h3>{item.prompt}</h3><p className="candidate-instructions">{item.answer || "No answer submitted."}</p></div>)}</div>;
}
