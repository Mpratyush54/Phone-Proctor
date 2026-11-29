import React from "react";
import { canonical, parseJson, register, seededShuffle, type PluginProps } from "./registry";

const MAX_TEXT = 8000;

/** Single choice (radio), as the current exam page; options shuffled per candidate when asked. */
function Choice({ question, value, disabled, onChange, seed }: PluginProps) {
  const options = question.data?.shuffle === true ? seededShuffle(question.options ?? [], `${seed}:${question.number}`) : question.options ?? [];
  return <fieldset className="candidate-options"><legend className="candidate-sr">Choose one answer</legend>
    {options.map((option) => <label key={option.id}><input type="radio" name="choice" disabled={disabled} checked={value === option.id} onChange={() => onChange(option.id)}/><span data-assessment-copy>{option.text}</span></label>)}
  </fieldset>;
}

/** Multiple choice: the answer is the sorted list of option ids. */
function MultiChoice({ question, value, disabled, onChange, seed }: PluginProps) {
  const chosen = new Set(parseJson<string[]>(value, []));
  const options = question.data?.shuffle === true ? seededShuffle(question.options ?? [], `${seed}:${question.number}`) : question.options ?? [];
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id); else next.add(id);
    onChange(next.size ? canonical([...next].sort()) : "");
  };
  return <fieldset className="candidate-options"><legend className="candidate-sr">Choose every correct answer</legend>
    {options.map((option) => <label key={option.id}><input type="checkbox" disabled={disabled} checked={chosen.has(option.id)} onChange={() => toggle(option.id)}/><span data-assessment-copy>{option.text}</span></label>)}
  </fieldset>;
}

function Written({ value, disabled, onChange }: PluginProps) {
  return <label>Your answer<textarea value={value} disabled={disabled} maxLength={MAX_TEXT} rows={7} onChange={(event) => onChange(event.target.value)}/></label>;
}

function ShortText({ value, disabled, onChange }: PluginProps) {
  return <label>Your answer<input value={value} disabled={disabled} maxLength={500} autoComplete="off" spellCheck={false} onChange={(event) => onChange(event.target.value)}/></label>;
}

/** Numeric: digits, one decimal point, a leading minus and an exponent; anything else is not typed in. */
export const NUMERIC = /^-?\d*(\.\d*)?([eE][-+]?\d*)?$/;
function Numeric({ question, value, disabled, onChange }: PluginProps) {
  const unit = typeof question.data?.unit === "string" ? question.data.unit : "";
  return <label>Your answer{unit && <span className="field-help"> ({unit})</span>}<input inputMode="decimal" value={value} disabled={disabled} maxLength={40} autoComplete="off"
    onChange={(event) => { if (NUMERIC.test(event.target.value)) onChange(event.target.value); }}/></label>;
}

/** Fill in the blanks: `data.text` with `{{n}}` markers; the answer maps blank number to text. */
function FillBlanks({ question, value, disabled, onChange }: PluginProps) {
  const text = typeof question.data?.text === "string" ? question.data.text : "";
  const answers = parseJson<Record<string, string>>(value, {});
  const parts = text.split(/(\{\{\d+\}\})/);
  return <p className="candidate-blanks" data-assessment-copy>{parts.map((part, index) => {
    const blank = /^\{\{(\d+)\}\}$/.exec(part)?.[1];
    if (!blank) return <React.Fragment key={index}>{part}</React.Fragment>;
    return <input key={index} aria-label={`Blank ${blank}`} disabled={disabled} maxLength={200} size={12} value={answers[blank] ?? ""}
      onChange={(event) => onChange(canonical({ ...answers, [blank]: event.target.value }))}/>;
  })}</p>;
}

/** Match the following: each left item picks one right item. */
function Match({ question, value, disabled, onChange, seed }: PluginProps) {
  const left = (question.data?.left as { id: string; text: string }[] | undefined) ?? [];
  const right = seededShuffle((question.data?.right as { id: string; text: string }[] | undefined) ?? [], `${seed}:${question.number}:right`);
  const pairs = parseJson<Record<string, string>>(value, {});
  return <div className="candidate-match">{left.map((item) => <label key={item.id}><span data-assessment-copy>{item.text}</span>
    <select disabled={disabled} value={pairs[item.id] ?? ""} onChange={(event) => {
      const next = { ...pairs };
      if (event.target.value) next[item.id] = event.target.value; else delete next[item.id];
      onChange(Object.keys(next).length ? canonical(next) : "");
    }}><option value="">Choose…</option>{right.map((r) => <option key={r.id} value={r.id}>{r.text}</option>)}</select></label>)}</div>;
}

/** Ordering: move items up and down; the answer is the ordered list of ids. */
function Ordering({ question, value, disabled, onChange, seed }: PluginProps) {
  const items = (question.data?.items as { id: string; text: string }[] | undefined) ?? [];
  const saved = parseJson<string[]>(value, []);
  const order = saved.length === items.length ? saved : seededShuffle(items, `${seed}:${question.number}`).map((i) => i.id);
  const text = new Map(items.map((i) => [i.id, i.text]));
  const move = (index: number, delta: number) => {
    const next = [...order];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    onChange(canonical(next));
  };
  return <ol className="candidate-ordering">{order.map((id, index) => <li key={id}><span data-assessment-copy>{text.get(id)}</span>
    <button className="button-small" disabled={disabled || index === 0} aria-label={`Move ${text.get(id)} up`} onClick={() => move(index, -1)}>Up</button>
    <button className="button-small" disabled={disabled || index === order.length - 1} aria-label={`Move ${text.get(id)} down`} onClick={() => move(index, 1)}>Down</button></li>)}</ol>;
}

/** A passage with linked questions: the passage is shown, the linked question renders with its own plug-in. */
function Passage(props: PluginProps) {
  const passage = typeof props.question.data?.passage === "string" ? props.question.data.passage : "";
  const inner = typeof props.question.data?.inner_type === "string" ? props.question.data.inner_type : "written";
  const plugin = plugins.get(inner) ?? plugins.get("written")!;
  return <div className="candidate-passage"><blockquote data-assessment-copy>{passage}</blockquote><plugin.Render {...props} question={{ ...props.question, type: inner }}/></div>;
}

/**
 * Math: a plain-text equation input (LaTeX subset). TODO(question-types): KaTeX display of the
 * prompt and a structured equation editor (Phase 2); the answer stays LaTeX text.
 */
function MathAnswer({ value, disabled, onChange }: PluginProps) {
  return <label>Your answer (equation)<input value={value} disabled={disabled} maxLength={1000} autoComplete="off" spellCheck={false} className="candidate-math" onChange={(event) => onChange(event.target.value)}/></label>;
}

/**
 * Coding: language select + editor slot + "Run against sample tests". Nothing runs on the laptop:
 * runs go to the server through Rust (TODO(question-types): run endpoint and the terminal stream
 * relayed by Rust over IPC; CodeMirror 6 editor, file tree and xterm.js terminal land in Phase 2).
 * The answer is `{"language","files":{path:text}}`.
 */
function Coding({ question, value, disabled, onChange }: PluginProps) {
  const languages = (question.data?.languages as string[] | undefined) ?? ["python"];
  const answer = parseJson<{ language: string; files: Record<string, string> }>(value, { language: languages[0], files: { main: String(question.data?.starter ?? "") } });
  const file = Object.keys(answer.files)[0] ?? "main";
  return <div className="candidate-coding">
    <label>Language<select disabled={disabled} value={answer.language} onChange={(event) => onChange(canonical({ ...answer, language: event.target.value }))}>
      {languages.map((l) => <option key={l} value={l}>{l}</option>)}</select></label>
    <label>Code<textarea className="candidate-code" spellCheck={false} disabled={disabled} rows={14} maxLength={MAX_TEXT} value={answer.files[file] ?? ""}
      onChange={(event) => onChange(canonical({ ...answer, files: { ...answer.files, [file]: event.target.value } }))}/></label>
    <button disabled title="Running sample tests becomes available when your exam service supports it.">Run against sample tests</button>
  </div>;
}

/**
 * System design (HLD): structured `{nodes, edges, sections}`. Phase 1 renders the written sections;
 * TODO(question-types): the diagram canvas (service/db/cache/queue/lb/client/external boxes, labelled arrows).
 */
export const DESIGN_SECTIONS = ["requirements", "apis", "data_model", "scaling", "trade_offs"] as const;
function SystemDesign({ value, disabled, onChange }: PluginProps) {
  const answer = parseJson<{ nodes: unknown[]; edges: unknown[]; sections: Record<string, string> }>(value, { nodes: [], edges: [], sections: {} });
  const titles: Record<string, string> = { requirements: "Requirements", apis: "APIs", data_model: "Data model", scaling: "Scaling", trade_offs: "Trade-offs" };
  return <div className="candidate-design">{DESIGN_SECTIONS.map((section) => <label key={section}>{titles[section]}<textarea disabled={disabled} rows={4} maxLength={MAX_TEXT}
    value={answer.sections[section] ?? ""} onChange={(event) => onChange(canonical({ ...answer, sections: { ...answer.sections, [section]: event.target.value } }))}/></label>)}</div>;
}

/** Handwritten: the paired phone takes the photo; the laptop only shows its status. */
function Handwritten({ value }: PluginProps) {
  const state = parseJson<{ status?: string }>(value, {});
  return <p className="field-help" role="status">{state.status === "uploaded" ? "Your phone uploaded your handwritten answer." : "Write your answer on paper, then take its photo with the Phone-Proctor app on your phone when your invigilator asks."}</p>;
}

const nonEmpty = (value: string) => value.trim() !== "";
const plugins = new Map<string, Parameters<typeof register>[0]>();
for (const plugin of [
  { type: "choice", label: "Choose one answer", server: true, Render: Choice, answered: nonEmpty },
  { type: "written", label: "Written answer", server: true, Render: Written, answered: nonEmpty },
  { type: "multi_choice", label: "Choose every correct answer", server: false, Render: MultiChoice, answered: (v: string) => parseJson<string[]>(v, []).length > 0 },
  { type: "short_text", label: "Short answer", server: false, Render: ShortText, answered: nonEmpty },
  { type: "numeric", label: "Numeric answer", server: false, Render: Numeric, answered: (v: string) => /\d/.test(v) },
  { type: "fill_blanks", label: "Fill in the blanks", server: false, Render: FillBlanks, answered: (v: string) => Object.values(parseJson<Record<string, string>>(v, {})).some(nonEmpty) },
  { type: "match", label: "Match the following", server: false, Render: Match, answered: (v: string) => Object.keys(parseJson<Record<string, string>>(v, {})).length > 0 },
  { type: "ordering", label: "Put in order", server: false, Render: Ordering, answered: (v: string) => parseJson<string[]>(v, []).length > 0 },
  { type: "passage", label: "Passage", server: false, Render: Passage, answered: nonEmpty },
  { type: "math", label: "Equation answer", server: false, Render: MathAnswer, answered: nonEmpty },
  { type: "coding", label: "Coding answer", server: false, Render: Coding, answered: nonEmpty },
  { type: "system_design", label: "System design answer", server: false, Render: SystemDesign, answered: nonEmpty },
  { type: "handwritten", label: "Handwritten answer", server: false, Render: Handwritten, answered: (v: string) => parseJson<{ status?: string }>(v, {}).status === "uploaded" },
]) {
  plugins.set(plugin.type, plugin);
  register(plugin);
}
