import React from "react";
import { autoScored, manuallyMarked, questionMax } from "../../../server/src/questions/model";
import { QuestionRenderer } from "../questions";
import { ContentEditor, CommonFields, LeafFields, RubricFields } from "./editors";
import { ADDABLE, blankQuestion, blankSection, issuesByPath, newId, paperIds, previewQuestion, TYPE_LABELS,
  type LeafQuestion, type PaperV2, type Question, type Section } from "./templates";
import "./paper-editor.css";

/**
 * The question paper editor for schemaVersion 2 papers: sections with their own rules, every
 * question type, and a live preview that renders each question exactly as a candidate sees it
 * (the same view code as the server, the same renderers as the exam page). Self-contained: the
 * console layout may wrap it as a setup step without changing it.
 */
export function PaperEditorV2({ paper, onChange, editable, showIssues }: { paper: PaperV2; onChange: (p: PaperV2) => void; editable: boolean; showIssues: boolean }) {
  const issues = issuesByPath(paper);
  const setSection = (i: number, s: Section) => onChange({ ...paper, sections: paper.sections.map((x, j) => j === i ? s : x) });
  const totals = paper.sections.map((s) => {
    const picked = s.pick !== undefined ? s.questions.slice(0, s.pick) : s.questions;
    return picked.reduce((sum, q) => sum + (q.type === "passage" ? q.questions.reduce((a, x) => a + questionMax(x), 0) : questionMax(q)), 0);
  });
  return <div className="pe">
    <p className="field-help">{paper.sections.length} section{paper.sections.length === 1 ? "" : "s"} · {totals.reduce((a, b) => a + b, 0)} marks in total{paper.sections.some((s) => s.pick) ? " (per candidate, with question pools)" : ""}.</p>
    {paper.sections.map((section, si) => <SectionEditor key={section.id} section={section} index={si} count={paper.sections.length} paper={paper} editable={editable}
      issues={showIssues ? issues.at(`sections.${si}`) : []} marks={totals[si]} set={(s) => setSection(si, s)}
      move={(by) => { const next = [...paper.sections]; [next[si], next[si + by]] = [next[si + by], next[si]]; onChange({ ...paper, sections: next }); }}
      remove={() => onChange({ ...paper, sections: paper.sections.filter((_, j) => j !== si) })}/>)}
    {editable && <button type="button" disabled={paper.sections.length >= 20} onClick={() => onChange({ ...paper, sections: [...paper.sections, blankSection(newId("s", paperIds(paper)), paper.sections.length)] })}>Add section</button>}
    {showIssues && issues.all.length > 0 && <div className="notice notice-error" role="alert"><span>Fix {issues.all.length} problem{issues.all.length === 1 ? "" : "s"} before saving. They are listed under each section and question.</span></div>}
  </div>;
}

function SectionEditor({ section, index, count, paper, editable, issues, marks, set, move, remove }: { section: Section; index: number; count: number; paper: PaperV2; editable: boolean;
  issues: string[]; marks: number; set: (s: Section) => void; move: (by: -1 | 1) => void; remove: () => void }) {
  const [adding, setAdding] = React.useState("mcq");
  // The section's own problems (its questions list theirs under each question).
  const own = issues.length ? issuesByPath(paper).all.filter((i) => (i.path === `sections.${index}` || i.path.startsWith(`sections.${index}.`)) && !i.path.includes(".questions.")).map((i) => i.message) : [];
  const setQuestion = (qi: number, q: Question) => set({ ...section, questions: section.questions.map((x, j) => j === qi ? q : x) });
  return <section className="pe-section" aria-labelledby={`pe-s-${index}`}>
    <div className="question-heading"><h3 id={`pe-s-${index}`}>{section.title || `Section ${index + 1}`} <span className="muted">· {section.questions.length} question{section.questions.length === 1 ? "" : "s"} · {marks} marks</span></h3>
      {editable && <div className="question-tools"><button type="button" className="button-small" disabled={index === 0} onClick={() => move(-1)}>Move up</button>
        <button type="button" className="button-small" disabled={index === count - 1} onClick={() => move(1)}>Move down</button>
        <button type="button" className="button-small button-danger-quiet" disabled={count === 1} onClick={remove}>Remove section</button></div>}</div>
    <fieldset disabled={!editable} className="pe-row">
      <label>Title<input maxLength={200} value={section.title} onChange={(e) => set({ ...section, title: e.target.value })}/></label>
      <label>Time limit (minutes, optional)<input type="number" min={1} max={480} value={section.timeLimitMinutes ?? ""} onChange={(e) => set({ ...section, timeLimitMinutes: e.target.value ? Number(e.target.value) : undefined })}/></label>
      <label>Negative marking (fraction of a question's marks)<input type="number" min={0} max={1} step={0.05} value={section.negativeMarking ?? ""} onChange={(e) => set({ ...section, negativeMarking: e.target.value ? Number(e.target.value) : undefined })}/></label>
      <label>Question pool: each candidate gets<input type="number" min={1} max={section.questions.length || 1} value={section.pick ?? ""} placeholder="all" onChange={(e) => set({ ...section, pick: e.target.value ? Number(e.target.value) : undefined })}/></label>
    </fieldset>
    <fieldset disabled={!editable} className="q-tools">
      <label className="assessment-check"><input type="checkbox" checked={!!section.noGoingBack} onChange={(e) => set({ ...section, noGoingBack: e.target.checked || undefined })}/> No going back (leaving submits the section)</label>
      <label className="assessment-check"><input type="checkbox" checked={section.shuffleQuestions !== false} onChange={(e) => set({ ...section, shuffleQuestions: e.target.checked ? undefined : false })}/> Shuffle questions per candidate</label>
      <label className="assessment-check"><input type="checkbox" checked={section.shuffleOptions !== false} onChange={(e) => set({ ...section, shuffleOptions: e.target.checked ? undefined : false })}/> Shuffle choices per candidate</label>
    </fieldset>
    <label>Section instructions<textarea rows={2} maxLength={4000} disabled={!editable} value={section.instructions ?? ""} onChange={(e) => set({ ...section, instructions: e.target.value || undefined })}/></label>
    {own.length > 0 && <ul className="question-issues">{own.map((m) => <li key={m}>{m}</li>)}</ul>}
    {section.questions.map((q, qi) => <QuestionCard key={q.id} q={q} paper={paper} sectionIndex={index} index={qi} total={section.questions.length} editable={editable}
      set={(next) => setQuestion(qi, next)} remove={() => set({ ...section, questions: section.questions.filter((_, j) => j !== qi) })}
      move={(by) => { const next = [...section.questions]; [next[qi], next[qi + by]] = [next[qi + by], next[qi]]; set({ ...section, questions: next }); }}/>)}
    {editable && <div className="q-tools"><select aria-label="Question type" value={adding} onChange={(e) => setAdding(e.target.value)}>{ADDABLE.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}</select>
      <button type="button" onClick={() => set({ ...section, questions: [...section.questions, blankQuestion(adding, newId("q", paperIds(paper)))] })}>Add question</button></div>}
  </section>;
}

function QuestionCard({ q, paper, sectionIndex, index, total, editable, set, remove, move }: { q: Question; paper: PaperV2; sectionIndex: number; index: number; total: number;
  editable: boolean; set: (q: Question) => void; remove: () => void; move: (by: -1 | 1) => void }) {
  const [preview, setPreview] = React.useState(false);
  const [adding, setAdding] = React.useState("mcq");
  const issues = issuesByPath(paper).at(`sections.${sectionIndex}.questions.${index}`);
  return <article className="assessment-question pe-question" id={`pe-${q.id}`}>
    <div className="question-heading"><h4>Question {index + 1} · {TYPE_LABELS[q.type] ?? q.type}{q.type !== "passage" && <span className="muted"> · {questionMax(q)} marks{autoScored(q) ? manuallyMarked(q) ? " · auto + review" : " · marked automatically" : " · marked by staff"}</span>}</h4>
      <div className="question-tools">
        <button type="button" className="button-small" aria-pressed={preview} onClick={() => setPreview(!preview)}>{preview ? "Edit" : "Preview"}</button>
        {editable && <><button type="button" className="button-small" disabled={index === 0} onClick={() => move(-1)}>Up</button>
          <button type="button" className="button-small" disabled={index === total - 1} onClick={() => move(1)}>Down</button>
          <button type="button" className="button-small button-danger-quiet" onClick={remove}>Remove</button></>}</div></div>
    {preview ? <Preview paper={paper} sectionIndex={sectionIndex} index={index}/>
      : q.type === "passage" ? <fieldset disabled={!editable}>
        <label>Passage title<input value={q.title ?? ""} onChange={(e) => set({ ...q, title: e.target.value || undefined })}/></label>
        <ContentEditor label="Passage (text, tables, images)" blocks={q.content} set={(content) => set({ ...q, content })}/>
        <label className="assessment-check"><input type="checkbox" checked={!!q.shuffleQuestions} onChange={(e) => set({ ...q, shuffleQuestions: e.target.checked || undefined })}/> Shuffle this passage's questions</label>
        {q.questions.map((sub, si) => <div key={sub.id} className="pe-sub"><h5>{index + 1}.{si + 1} · {TYPE_LABELS[sub.type]} <button type="button" className="button-small" onClick={() => set({ ...q, questions: q.questions.filter((_, j) => j !== si) })}>Remove</button></h5>
          <LeafEditor q={sub} set={(next) => set({ ...q, questions: q.questions.map((x, j) => j === si ? next : x) })} editable={editable}/></div>)}
        <div className="q-tools"><select aria-label="Question type" value={adding} onChange={(e) => setAdding(e.target.value)}>{ADDABLE.filter((t) => t !== "passage").map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}</select>
          <button type="button" onClick={() => set({ ...q, questions: [...q.questions, blankQuestion(adding, newId("q", paperIds(paper))) as LeafQuestion] })}>Add question to the passage</button></div>
      </fieldset>
      : <LeafEditor q={q} set={set} editable={editable}/>}
    {issues.length > 0 && <ul className="question-issues">{issues.map((m, i) => <li key={i}>{m}</li>)}</ul>}
  </article>;
}

function LeafEditor({ q, set, editable }: { q: LeafQuestion; set: (q: LeafQuestion) => void; editable: boolean }) {
  return <div className="pe-leaf">
    <CommonFields q={q} set={set} disabled={!editable} auto={autoScored(q)}/>
    <LeafFields q={q} set={set} disabled={!editable}/>
    {manuallyMarked(q) && <RubricFields q={q} set={set} disabled={!editable}/>}
  </div>;
}

/** The candidate's view, rendered by the exam page's components (answers are not kept). */
function Preview({ paper, sectionIndex, index }: { paper: PaperV2; sectionIndex: number; index: number }) {
  const [value, setValue] = React.useState<unknown>(null);
  let view;
  try { view = previewQuestion(paper, sectionIndex, index); } catch { view = undefined; }
  if (!view) return <p className="muted">Add a question to the passage to preview it.</p>;
  return <div className="pe-preview" aria-label="Candidate preview"><QuestionRenderer question={{ ...view, answer: null } as never} value={value} onChange={setValue}/>
    <p className="field-help">Preview: the order of choices here is an example; each candidate gets their own.</p></div>;
}
