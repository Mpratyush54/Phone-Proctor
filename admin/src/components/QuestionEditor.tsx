import { addOption, MAX_OPTION, MAX_OPTIONS, MAX_PROMPT, MIN_OPTIONS, questionIssues, removeOption, type Question } from "../paper-editor";
import { plural } from "../labels";

type Props = {
  question: Question; index: number; total: number; editable: boolean; showIssues: boolean; canDuplicate: boolean;
  onChange: (question: Question) => void; onMove: (direction: -1 | 1) => void; onDuplicate: () => void; onRemove: () => void;
};

/** One question in the paper editor: text, 2–8 choices, the correct answer and reorder tools. */
export function QuestionEditor({ question: q, index, total, editable, showIssues, canDuplicate, onChange, onMove, onDuplicate, onRemove }: Props) {
  const number = index + 1;
  const issues = showIssues ? questionIssues(q) : [];
  const issuesId = `question-${index}-issues`;
  const emptyPrompt = showIssues && !q.prompt.trim();
  return <section className="assessment-question" id={`question-${index}`} aria-labelledby={`question-${index}-title`}>
    <div className="question-heading">
      <h3 id={`question-${index}-title`}>Question {number} · {q.type === "choice" ? "Multiple choice" : "Written response"}</h3>
      {editable && <div className="question-tools">
        <button type="button" className="button-small" id={`question-${index}-up`} disabled={index === 0} aria-label={`Move question ${number} up`} onClick={() => onMove(-1)}>Move up</button>
        <button type="button" className="button-small" id={`question-${index}-down`} disabled={index === total - 1} aria-label={`Move question ${number} down`} onClick={() => onMove(1)}>Move down</button>
        <button type="button" className="button-small" disabled={!canDuplicate} aria-label={`Duplicate question ${number}`} onClick={onDuplicate}>Duplicate</button>
        <button type="button" className="button-small button-danger-quiet" aria-label={`Remove question ${number}`} onClick={onRemove}>Remove</button>
      </div>}
    </div>
    <label>Question text<textarea value={q.prompt} rows={2} maxLength={MAX_PROMPT} aria-invalid={emptyPrompt || undefined} aria-describedby={issues.length ? issuesId : undefined}
      onChange={(e) => onChange({ ...q, prompt: e.target.value })}/></label>
    {q.type === "choice" && <>
      {q.options.map((option, i) => {
        const invalid = showIssues && (!option.trim() || q.options.findIndex((other) => other.trim() === option.trim()) !== i);
        return <div className="option-row" key={i}>
          <label>Choice {i + 1}<input value={option} maxLength={MAX_OPTION} aria-invalid={invalid || undefined}
            onChange={(e) => onChange({ ...q, options: q.options.map((old, n) => n === i ? e.target.value : old) })}/></label>
          {editable && <button type="button" className="button-small" disabled={q.options.length <= MIN_OPTIONS}
            aria-label={`Remove choice ${i + 1} from question ${number}`} onClick={() => onChange(removeOption(q, i))}>Remove</button>}
        </div>;
      })}
      <div className="option-tools">
        {editable && <button type="button" className="button-small" disabled={q.options.length >= MAX_OPTIONS} onClick={() => onChange(addOption(q))}>Add choice</button>}
        <span className="field-help">{plural(q.options.length, "choice")}. Each question needs {MIN_OPTIONS} to {MAX_OPTIONS}.</span>
      </div>
      <label>Correct choice<select value={q.correct} onChange={(e) => onChange({ ...q, correct: Number(e.target.value) })}>
        {q.options.map((option, i) => <option key={i} value={i}>Choice {i + 1}{option.trim() ? `: ${option.trim().slice(0, 60)}` : ""}</option>)}</select></label>
    </>}
    {issues.length > 0 && <ul className="question-issues" id={issuesId}>{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
  </section>;
}
