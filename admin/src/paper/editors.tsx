import React from "react";
import type { Block, CodeTest, CodingQuestion, Criterion, Language, LeafQuestion, SqlQuestion, ValueType } from "../../../server/src/questions/model";
import { LANGUAGES, LANGUAGE_LABELS } from "../../../server/src/questions/model";
import { starterFor } from "../../../server/src/questions/harness";

/**
 * Editors for every question type of a schemaVersion 2 paper. Self-contained: they edit the shared
 * model (server/src/questions/model.ts) and nothing else, so the console layout can wrap them freely.
 */
type Edit<T> = { q: T; set: (next: T) => void; disabled?: boolean };
const lines = (text: string) => text.split("\n");
const num = (text: string) => text.trim() === "" ? undefined : Number(text);

function ListEditor({ label, items, set, disabled, min = 1, max = 20 }: { label: string; items: string[]; set: (items: string[]) => void; disabled?: boolean; min?: number; max?: number }) {
  return <fieldset className="pe-list" disabled={disabled}><legend>{label}</legend>
    {items.map((item, i) => <div key={i} className="option-row"><input aria-label={`${label} ${i + 1}`} value={item} onChange={(e) => set(items.map((x, j) => j === i ? e.target.value : x))}/>
      <button type="button" className="button-small" disabled={items.length <= min} onClick={() => set(items.filter((_, j) => j !== i))}>Remove</button></div>)}
    <button type="button" className="button-small" disabled={items.length >= max} onClick={() => set([...items, ""])}>Add</button></fieldset>;
}

export function CommonFields({ q, set, disabled, auto }: Edit<LeafQuestion> & { auto: boolean }) {
  return <>
    <label>Question text <span className="field-help">Math: \( x^2 \) inline, \[ … \] on its own line.</span>
      <textarea rows={3} maxLength={6000} disabled={disabled} value={q.prompt} onChange={(e) => set({ ...q, prompt: e.target.value })}/></label>
    <ContentEditor blocks={q.content ?? []} set={(content) => set({ ...q, content: content.length ? content : undefined })} disabled={disabled}/>
    <div className="pe-row">
      {q.type !== "coding" && q.type !== "sql" && <label>Marks<input type="number" min={0.01} step={0.01} disabled={disabled} value={q.points ?? 1} onChange={(e) => set({ ...q, points: num(e.target.value) })}/></label>}
      {auto && q.type !== "coding" && q.type !== "sql" && <label>Negative marks <span className="field-help">(blank: the section's rule)</span>
        <input type="number" min={0} step={0.01} disabled={disabled} value={q.negativePoints ?? ""} onChange={(e) => set({ ...q, negativePoints: num(e.target.value) })}/></label>}
    </div>
  </>;
}

export function RubricFields({ q, set, disabled }: Edit<LeafQuestion>) {
  const criteria = q.criteria ?? [];
  const setCriteria = (next: Criterion[]) => set({ ...q, criteria: next.length ? next : undefined });
  return <fieldset className="pe-list" disabled={disabled}><legend>Marking (staff only)</legend>
    <label>Marking guide<textarea rows={2} maxLength={4000} value={q.rubric ?? ""} onChange={(e) => set({ ...q, rubric: e.target.value || undefined })}/></label>
    {criteria.map((c, i) => <div key={c.id} className="pe-row"><input aria-label="Criterion" placeholder="Criterion" value={c.label} onChange={(e) => setCriteria(criteria.map((x, j) => j === i ? { ...x, label: e.target.value } : x))}/>
      <input aria-label="Criterion marks" type="number" min={0} step={0.5} value={c.points} onChange={(e) => setCriteria(criteria.map((x, j) => j === i ? { ...x, points: Number(e.target.value) } : x))}/>
      <button type="button" className="button-small" onClick={() => setCriteria(criteria.filter((_, j) => j !== i))}>Remove</button></div>)}
    <button type="button" className="button-small" onClick={() => setCriteria([...criteria, { id: `c${Date.now().toString(36)}`, label: "", points: 1 }])}>Add rubric criterion</button>
    {criteria.length > 0 && <p className="field-help">Criteria add up to the question's manual marks; markers give points per criterion.</p>}
  </fieldset>;
}

export function ContentEditor({ blocks, set, disabled, label = "Extra content (images, tables, code, math)" }: { blocks: Block[]; set: (b: Block[]) => void; disabled?: boolean; label?: string }) {
  const update = (i: number, b: Block) => set(blocks.map((x, j) => j === i ? b : x));
  async function addImage(file: File | undefined) {
    if (!file) return;
    if (file.size > 400_000) { alert("Images must be under 400 KB."); return; }
    const src = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.readAsDataURL(file); });
    set([...blocks, { type: "image", src, alt: file.name.replace(/\.[^.]+$/, "") }]);
  }
  return <details className="pe-content" open={blocks.length > 0}><summary>{label} ({blocks.length})</summary><fieldset disabled={disabled}>
    {blocks.map((b, i) => <div key={i} className="pe-block"><span className="muted">{b.type}</span>
      {(b.type === "paragraph" || b.type === "heading") && <textarea rows={b.type === "heading" ? 1 : 3} value={b.text} onChange={(e) => update(i, { ...b, text: e.target.value })}/>}
      {b.type === "math" && <input className="mono" value={b.latex} onChange={(e) => update(i, { ...b, latex: e.target.value })}/>}
      {b.type === "code" && <textarea className="mono" rows={4} value={b.text} onChange={(e) => update(i, { ...b, text: e.target.value })}/>}
      {b.type === "list" && <textarea rows={3} value={b.items.join("\n")} onChange={(e) => update(i, { ...b, items: lines(e.target.value) })}/>}
      {b.type === "table" && <textarea className="mono" rows={4} placeholder="One row per line, cells separated by |; the first line is the header"
        value={[b.header ?? [], ...b.rows].map((r) => r.join(" | ")).join("\n")}
        onChange={(e) => { const rows = lines(e.target.value).map((r) => r.split("|").map((c) => c.trim())); update(i, { type: "table", header: rows[0], rows: rows.slice(1) }); }}/>}
      {b.type === "image" && <><img src={b.src} alt={b.alt} style={{ maxHeight: 120 }}/><input aria-label="Image description" value={b.alt} onChange={(e) => update(i, { ...b, alt: e.target.value })}/></>}
      <button type="button" className="button-small" onClick={() => set(blocks.filter((_, j) => j !== i))}>Remove</button></div>)}
    <div className="q-tools">
      {(["paragraph", "heading", "list", "table", "math", "code"] as const).map((t) => <button key={t} type="button" className="button-small" onClick={() => set([...blocks,
        t === "list" ? { type: t, items: [""] } : t === "table" ? { type: t, header: ["A", "B"], rows: [["", ""]] } : t === "math" ? { type: t, latex: "x^2" } : { type: t, text: "" } as Block])}>+ {t}</button>)}
      <label className="button button-small">+ image<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => void addImage(e.target.files?.[0])}/></label>
    </div></fieldset></details>;
}

// ---------------------------------------------------------------- per type

function McqFields({ q, set, disabled }: Edit<Extract<LeafQuestion, { type: "mcq" }> | Extract<LeafQuestion, { type: "math" }>>) {
  const options = q.options ?? [];
  const correct = new Set(q.correct ?? []);
  const multiple = !!q.multiple;
  const toggle = (i: number) => {
    const next = multiple ? new Set(correct) : new Set<number>();
    if (multiple && correct.has(i)) next.delete(i); else next.add(i);
    set({ ...q, correct: [...next].sort((a, b) => a - b) });
  };
  const setOptions = (next: string[]) => set({ ...q, options: next, correct: [...correct].filter((i) => i < next.length) });
  return <fieldset className="pe-list" disabled={disabled}><legend>Choices</legend>
    <label className="assessment-check"><input type="checkbox" checked={multiple} onChange={(e) => set({ ...q, multiple: e.target.checked, correct: e.target.checked ? q.correct ?? [] : (q.correct ?? []).slice(0, 1) } as typeof q)}/> More than one correct answer</label>
    {options.map((o, i) => <div key={i} className="option-row"><input type={multiple ? "checkbox" : "radio"} aria-label={`Choice ${i + 1} is correct`} checked={correct.has(i)} onChange={() => toggle(i)}/>
      <input aria-label={`Choice ${i + 1}`} value={o} onChange={(e) => setOptions(options.map((x, j) => j === i ? e.target.value : x))}/>
      {q.type === "mcq" && q.scoring === "per_option" && <input type="number" step={0.25} aria-label={`Points for choice ${i + 1}`} value={q.optionPoints?.[i] ?? 0}
        onChange={(e) => set({ ...q, optionPoints: options.map((_, j) => j === i ? Number(e.target.value) : q.optionPoints?.[j] ?? 0) })}/>}
      <button type="button" className="button-small" disabled={options.length <= 2} onClick={() => setOptions(options.filter((_, j) => j !== i))}>Remove</button></div>)}
    <button type="button" className="button-small" disabled={options.length >= 12} onClick={() => setOptions([...options, ""])}>Add choice</button>
    {q.type === "mcq" && multiple && <label>Scoring<select value={q.scoring ?? "all_or_nothing"} onChange={(e) => set({ ...q, scoring: e.target.value as "partial" })}>
      <option value="all_or_nothing">All or nothing</option><option value="partial">Partial credit (right picks minus wrong picks)</option><option value="per_option">Points per choice</option></select></label>}
    {q.type === "mcq" && <label className="assessment-check"><input type="checkbox" checked={q.shuffleOptions !== false} onChange={(e) => set({ ...q, shuffleOptions: e.target.checked ? undefined : false })}/> Shuffle choices per candidate</label>}
  </fieldset>;
}

function NumericFields({ q, set, disabled }: Edit<Extract<LeafQuestion, { type: "numeric" }> | Extract<LeafQuestion, { type: "math" }>>) {
  const range = q.type === "numeric" ? q.range : undefined;
  return <fieldset className="pe-row" disabled={disabled}>
    {q.type === "numeric" && <label className="assessment-check"><input type="checkbox" checked={!!range} onChange={(e) => set({ ...q, range: e.target.checked ? { min: 0, max: 1 } : undefined })}/> Accept a range</label>}
    {range ? <><label>From<input type="number" value={range.min} onChange={(e) => set({ ...q, range: { ...range, min: Number(e.target.value) } } as typeof q)}/></label>
      <label>To<input type="number" value={range.max} onChange={(e) => set({ ...q, range: { ...range, max: Number(e.target.value) } } as typeof q)}/></label></>
      : <><label>Correct answer<input type="number" step="any" value={q.answer ?? ""} onChange={(e) => set({ ...q, answer: num(e.target.value) })}/></label>
        <label>Tolerance<input type="number" min={0} step="any" value={q.tolerance ?? 0} onChange={(e) => set({ ...q, tolerance: Number(e.target.value) })}/></label>
        <label>Tolerance is<select value={q.toleranceType ?? "absolute"} onChange={(e) => set({ ...q, toleranceType: e.target.value as "percent" })}><option value="absolute">absolute</option><option value="percent">percent</option></select></label></>}
    <label>Unit (shown)<input maxLength={40} value={q.unit ?? ""} onChange={(e) => set({ ...q, unit: e.target.value || undefined })}/></label>
  </fieldset>;
}

const VALUE_TYPES: ValueType[] = ["int", "long", "float", "bool", "string", "int[]", "long[]", "float[]", "bool[]", "string[]", "int[][]", "float[][]", "string[][]"];

function TestsEditor({ label, tests, set, hidden }: { label: string; tests: CodeTest[]; set: (t: CodeTest[]) => void; hidden?: boolean }) {
  return <fieldset className="pe-list"><legend>{label}</legend>
    {tests.map((t, i) => <div key={i} className="pe-test">
      <input aria-label="Test id" className="mono" value={t.id} onChange={(e) => set(tests.map((x, j) => j === i ? { ...x, id: e.target.value } : x))}/>
      <textarea aria-label="Input" className="mono" rows={2} placeholder="Input" value={t.input} onChange={(e) => set(tests.map((x, j) => j === i ? { ...x, input: e.target.value } : x))}/>
      <textarea aria-label="Expected output" className="mono" rows={2} placeholder="Expected output" value={t.output} onChange={(e) => set(tests.map((x, j) => j === i ? { ...x, output: e.target.value } : x))}/>
      {hidden && <input aria-label="Marks" type="number" min={0.01} step={0.01} value={t.points ?? 1} onChange={(e) => set(tests.map((x, j) => j === i ? { ...x, points: Number(e.target.value) } : x))}/>}
      <button type="button" className="button-small" onClick={() => set(tests.filter((_, j) => j !== i))}>Remove</button></div>)}
    <button type="button" className="button-small" onClick={() => set([...tests, { id: `${hidden ? "h" : "s"}${tests.length + 1}`, input: "", output: "", ...(hidden ? { points: 1 } : {}) }])}>Add test</button></fieldset>;
}

function CodingFields({ q, set, disabled }: Edit<CodingQuestion>) {
  const [lang, setLang] = React.useState<Language>(q.languages[0] ?? "python");
  const sig = q.function;
  const toggleLanguage = (l: Language, on: boolean) => set({ ...q, languages: on ? [...q.languages, l] : q.languages.filter((x) => x !== l) });
  const project = q.project?.[lang] ?? { entry: "main.py", files: [] };
  const setProject = (p: typeof project) => set({ ...q, project: { ...(q.project ?? {}), [lang]: p } });
  return <fieldset disabled={disabled} className="pe-coding">
    <div className="pe-row"><label>Kind<select value={q.mode} onChange={(e) => set({ ...q, mode: e.target.value as CodingQuestion["mode"] })}>
      <option value="stdio">Program (reads input, prints output)</option><option value="function">Function (LeetCode style)</option><option value="project">Project (low-level design, several files)</option></select></label>
      <label>Time limit (ms)<input type="number" min={100} max={20000} value={q.limits.timeMs} onChange={(e) => set({ ...q, limits: { ...q.limits, timeMs: Number(e.target.value) } })}/></label>
      <label>Memory (MB)<input type="number" min={16} max={1024} value={q.limits.memoryMb} onChange={(e) => set({ ...q, limits: { ...q.limits, memoryMb: Number(e.target.value) } })}/></label></div>
    <div className="q-tools">{LANGUAGES.map((l) => <label key={l} className="assessment-check"><input type="checkbox" checked={q.languages.includes(l)} onChange={(e) => toggleLanguage(l, e.target.checked)}/> {LANGUAGE_LABELS[l]}</label>)}</div>
    {q.mode === "function" && <fieldset className="pe-list"><legend>Function</legend>
      <div className="pe-row"><label>Name<input className="mono" value={sig?.name ?? ""} onChange={(e) => set({ ...q, function: { name: e.target.value, params: sig?.params ?? [], returns: sig?.returns ?? "int" } })}/></label>
        <label>Returns<select value={sig?.returns ?? "int"} onChange={(e) => set({ ...q, function: { name: sig?.name ?? "solve", params: sig?.params ?? [], returns: e.target.value as ValueType } })}>{VALUE_TYPES.map((t) => <option key={t}>{t}</option>)}</select></label></div>
      {(sig?.params ?? []).map((p, i) => <div key={i} className="pe-row"><input aria-label="Parameter" className="mono" value={p.name} onChange={(e) => set({ ...q, function: { ...sig!, params: sig!.params.map((x, j) => j === i ? { ...x, name: e.target.value } : x) } })}/>
        <select aria-label="Parameter type" value={p.type} onChange={(e) => set({ ...q, function: { ...sig!, params: sig!.params.map((x, j) => j === i ? { ...x, type: e.target.value as ValueType } : x) } })}>{VALUE_TYPES.map((t) => <option key={t}>{t}</option>)}</select>
        <button type="button" className="button-small" onClick={() => set({ ...q, function: { ...sig!, params: sig!.params.filter((_, j) => j !== i) } })}>Remove</button></div>)}
      <button type="button" className="button-small" onClick={() => set({ ...q, function: { name: sig?.name ?? "solve", returns: sig?.returns ?? "int", params: [...(sig?.params ?? []), { name: `p${(sig?.params.length ?? 0) + 1}`, type: "int" }] } })}>Add parameter</button>
      <p className="field-help">Tests give the arguments as a JSON array (for example [[2,7,11,15], 9]) and the expected return value as JSON.</p></fieldset>}
    <div className="tabs" role="group" aria-label="Language">{q.languages.map((l) => <button key={l} type="button" className={l === lang ? "tab active" : "tab"} onClick={() => setLang(l)}>{LANGUAGE_LABELS[l]}</button>)}</div>
    {q.mode === "project" ? <fieldset className="pe-list"><legend>Starter project ({LANGUAGE_LABELS[lang]})</legend>
      <label>File the tests run<input className="mono" value={project.entry} onChange={(e) => setProject({ ...project, entry: e.target.value })}/></label>
      {project.files.map((f, i) => <div key={i} className="pe-block"><input aria-label="File path" className="mono" value={f.path} onChange={(e) => setProject({ ...project, files: project.files.map((x, j) => j === i ? { ...x, path: e.target.value } : x) })}/>
        <label className="assessment-check"><input type="checkbox" checked={!!f.readOnly} onChange={(e) => setProject({ ...project, files: project.files.map((x, j) => j === i ? { ...x, readOnly: e.target.checked || undefined } : x) })}/> read-only</label>
        <textarea className="mono" rows={6} value={f.content} onChange={(e) => setProject({ ...project, files: project.files.map((x, j) => j === i ? { ...x, content: e.target.value } : x) })}/>
        <button type="button" className="button-small" onClick={() => setProject({ ...project, files: project.files.filter((_, j) => j !== i) })}>Remove file</button></div>)}
      <button type="button" className="button-small" onClick={() => setProject({ ...project, files: [...project.files, { path: `file${project.files.length + 1}.${lang === "python" ? "py" : lang === "java" ? "java" : lang === "javascript" ? "js" : lang}`, content: "" }] })}>Add file</button>
      <p className="field-help">Files under tests/ (or named test_*, *_test.*, *Test.java) are hidden test files: never sent to candidates.</p></fieldset>
      : <label>Starter code ({LANGUAGE_LABELS[lang]}){sig && <button type="button" className="button-small" onClick={() => set({ ...q, starter: { ...(q.starter ?? {}), [lang]: starterFor(sig, lang) } })}>Generate from the function</button>}
        <textarea className="mono" rows={6} value={q.starter?.[lang] ?? ""} onChange={(e) => set({ ...q, starter: { ...(q.starter ?? {}), [lang]: e.target.value } })}/></label>}
    <label>Constraints<textarea rows={2} value={q.constraints ?? ""} onChange={(e) => set({ ...q, constraints: e.target.value || undefined })}/></label>
    <label>Complexity hint (optional)<input value={q.complexity ?? ""} onChange={(e) => set({ ...q, complexity: e.target.value || undefined })}/></label>
    <TestsEditor label="Sample tests (candidates see and run these)" tests={q.samples} set={(samples) => set({ ...q, samples })}/>
    <TestsEditor label="Hidden tests (marking only, marks per test)" tests={q.hidden} set={(hidden) => set({ ...q, hidden })} hidden/>
    <div className="pe-row"><label>Compare output<select value={q.compare?.mode ?? "trim"} onChange={(e) => set({ ...q, compare: { ...(q.compare ?? {}), mode: e.target.value as "trim" } })}>
      <option value="trim">Exact, ignoring trailing spaces</option><option value="exact">Exact</option><option value="tokens">Same words</option><option value="float">Numbers within a tolerance</option>
      <option value="unordered">Any order (lines, or array items)</option><option value="checker">Custom checker (Python)</option></select></label>
      {q.compare?.mode === "float" && <label>Tolerance<input type="number" step="any" value={q.compare.tolerance ?? 1e-6} onChange={(e) => set({ ...q, compare: { ...q.compare!, tolerance: Number(e.target.value) } })}/></label>}
      <label>Marks for review (design, code quality)<input type="number" min={0} step={0.5} value={q.manualPoints ?? 0} onChange={(e) => set({ ...q, manualPoints: Number(e.target.value) || undefined })}/></label>
      <label className="assessment-check"><input type="checkbox" checked={q.terminal !== false} onChange={(e) => set({ ...q, terminal: e.target.checked ? undefined : false })}/> Terminal</label></div>
    {q.compare?.mode === "checker" && <label>Checker (reads input.txt, expected.txt, actual.txt; exit 0 accepts)<textarea className="mono" rows={5} value={q.compare.checker ?? ""} onChange={(e) => set({ ...q, compare: { ...q.compare!, checker: e.target.value } })}/></label>}
  </fieldset>;
}

function SqlFields({ q, set, disabled }: Edit<SqlQuestion>) {
  return <fieldset disabled={disabled} className="pe-coding">
    <div className="pe-row"><label>Database<select value={q.dialect} onChange={(e) => set({ ...q, dialect: e.target.value as "postgres" })}><option value="postgres">PostgreSQL</option><option value="sqlite">SQLite</option></select></label>
      <label>Task<select value={q.task} onChange={(e) => set({ ...q, task: e.target.value as "select" })}><option value="select">Query (its result is marked)</option><option value="dml">Change data (the resulting state is marked)</option></select></label></div>
    <label>Schema (CREATE TABLE …; candidates see it)<textarea className="mono" rows={5} value={q.schema} onChange={(e) => set({ ...q, schema: e.target.value })}/></label>
    <label>Sample data (INSERT …; candidates see it and run on it)<textarea className="mono" rows={4} value={q.seed} onChange={(e) => set({ ...q, seed: e.target.value })}/></label>
    <label>Expected query (never shown to candidates)<textarea className="mono" rows={3} value={q.expected} onChange={(e) => set({ ...q, expected: e.target.value })}/></label>
    {q.task === "dml" && <label>Query reading the resulting state<textarea className="mono" rows={2} value={q.checkQuery ?? ""} onChange={(e) => set({ ...q, checkQuery: e.target.value })}/></label>}
    <fieldset className="pe-list"><legend>Hidden data variants (marking only)</legend>
      {q.hidden.map((v, i) => <div key={i} className="pe-test"><input aria-label="Variant id" className="mono" value={v.id} onChange={(e) => set({ ...q, hidden: q.hidden.map((x, j) => j === i ? { ...x, id: e.target.value } : x) })}/>
        <textarea aria-label="Variant data" className="mono" rows={3} value={v.seed} onChange={(e) => set({ ...q, hidden: q.hidden.map((x, j) => j === i ? { ...x, seed: e.target.value } : x) })}/>
        <input aria-label="Marks" type="number" min={0.01} step={0.01} value={v.points} onChange={(e) => set({ ...q, hidden: q.hidden.map((x, j) => j === i ? { ...x, points: Number(e.target.value) } : x) })}/>
        <button type="button" className="button-small" onClick={() => set({ ...q, hidden: q.hidden.filter((_, j) => j !== i) })}>Remove</button></div>)}
      <button type="button" className="button-small" onClick={() => set({ ...q, hidden: [...q.hidden, { id: `v${q.hidden.length + 1}`, seed: "", points: 1 }] })}>Add variant</button></fieldset>
    <div className="pe-row"><label className="assessment-check"><input type="checkbox" checked={!!q.orderSensitive} onChange={(e) => set({ ...q, orderSensitive: e.target.checked })}/> Row order matters</label>
      <label className="assessment-check"><input type="checkbox" checked={!!q.compareColumnNames} onChange={(e) => set({ ...q, compareColumnNames: e.target.checked })}/> Column names must match</label>
      <label>Number tolerance<input type="number" step="any" min={0} value={q.floatTolerance ?? ""} onChange={(e) => set({ ...q, floatTolerance: num(e.target.value) })}/></label></div>
    <p className="field-help">NULL never equals an empty string; numbers compare by value.</p>
  </fieldset>;
}

/** The answer-and-marking fields of one leaf question. */
export function LeafFields({ q, set, disabled }: Edit<LeafQuestion>) {
  switch (q.type) {
    case "mcq": return <McqFields q={q} set={set} disabled={disabled}/>;
    case "numeric": return <NumericFields q={q} set={set} disabled={disabled}/>;
    case "short_text": return <fieldset className="pe-list" disabled={disabled}><legend>Accepted answers</legend>
      <label>Marking<select value={q.match} onChange={(e) => set({ ...q, match: e.target.value as "exact" })}><option value="normalised">Automatic, ignoring case, spacing and surrounding punctuation</option><option value="exact">Automatic, exact</option><option value="manual">By a marker</option></select></label>
      {q.match !== "manual" && <ListEditor label="Accepted answer" items={q.accepted} set={(accepted) => set({ ...q, accepted })}/>}
      <label className="assessment-check"><input type="checkbox" checked={!!q.caseSensitive} onChange={(e) => set({ ...q, caseSensitive: e.target.checked })}/> Case-sensitive</label></fieldset>;
    case "long_text": return <label>Word limit (optional)<input type="number" min={1} disabled={disabled} value={q.wordLimit ?? ""} onChange={(e) => set({ ...q, wordLimit: num(e.target.value) })}/></label>;
    case "math": return <fieldset disabled={disabled} className="pe-list"><legend>Answer</legend>
      <label>Answer kind<select value={q.mode} onChange={(e) => set({ ...q, mode: e.target.value as "expression", ...(e.target.value === "mcq" && !q.options ? { options: ["", ""], correct: [0] } : {}) })}>
        <option value="expression">Expression (checked by value at sample points)</option><option value="numeric">Number</option><option value="mcq">Multiple choice</option><option value="manual">Marked by a marker</option></select></label>
      {q.mode === "expression" && <div className="pe-row"><label>Expected expression<input className="mono" value={q.expression ?? ""} onChange={(e) => set({ ...q, expression: e.target.value })}/></label>
        <label>Variables<input className="mono" value={(q.variables ?? []).join(", ")} onChange={(e) => set({ ...q, variables: e.target.value.split(/[,\s]+/).filter(Boolean) })}/></label></div>}
      {q.mode === "numeric" && <NumericFields q={q} set={set}/>}
      {q.mode === "mcq" && <McqFields q={q} set={set}/>}</fieldset>;
    case "match": return <fieldset disabled={disabled} className="pe-list"><legend>Pairs</legend>
      <ListEditor label="Left" items={q.left} min={2} set={(left) => set({ ...q, left, pairs: left.map((_, i) => q.pairs[i] ?? 0) })}/>
      <ListEditor label="Right (extra items are distractors)" items={q.right} min={2} set={(right) => set({ ...q, right, pairs: q.pairs.map((p) => Math.min(p, right.length - 1)) })}/>
      {q.left.map((l, i) => <label key={i} className="q-inline">{l || `Left ${i + 1}`} matches<select value={q.pairs[i] ?? 0} onChange={(e) => set({ ...q, pairs: q.left.map((_, j) => j === i ? Number(e.target.value) : q.pairs[j] ?? 0) })}>
        {q.right.map((r, j) => <option key={j} value={j}>{r || `Right ${j + 1}`}</option>)}</select></label>)}
      <label className="assessment-check"><input type="checkbox" checked={q.partial !== false} onChange={(e) => set({ ...q, partial: e.target.checked ? undefined : false })}/> Partial credit per pair</label></fieldset>;
    case "ordering": return <fieldset disabled={disabled} className="pe-list"><legend>Items in the correct order (candidates see them shuffled)</legend>
      <ListEditor label="Item" items={q.items} min={2} set={(items) => set({ ...q, items })}/>
      <label className="assessment-check"><input type="checkbox" checked={!!q.partial} onChange={(e) => set({ ...q, partial: e.target.checked })}/> Partial credit per item in place</label></fieldset>;
    case "fill_blanks": return <fieldset disabled={disabled} className="pe-list"><legend>Text and blanks</legend>
      <label>Text with blanks {"{{1}}"}, {"{{2}}"} …<textarea rows={3} value={q.text} onChange={(e) => {
        const count = [...e.target.value.matchAll(/\{\{(\d+)\}\}/g)].length;
        set({ ...q, text: e.target.value, blanks: Array.from({ length: Math.max(1, count) }, (_, i) => q.blanks[i] ?? { accepted: [""] }) });
      }}/></label>
      {q.blanks.map((b, i) => <div key={i} className="pe-row"><label>Blank {i + 1} accepts (one per line)<textarea rows={2} value={b.accepted.join("\n")} onChange={(e) => set({ ...q, blanks: q.blanks.map((x, j) => j === i ? { ...x, accepted: lines(e.target.value) } : x) })}/></label>
        <label>Match<select value={b.match ?? "normalised"} onChange={(e) => set({ ...q, blanks: q.blanks.map((x, j) => j === i ? { ...x, match: e.target.value as "exact" } : x) })}><option value="normalised">Normalised text</option><option value="exact">Exact</option><option value="numeric">Number</option></select></label>
        {b.match === "numeric" && <label>Tolerance<input type="number" step="any" value={b.tolerance ?? 0} onChange={(e) => set({ ...q, blanks: q.blanks.map((x, j) => j === i ? { ...x, tolerance: Number(e.target.value) } : x) })}/></label>}</div>)}</fieldset>;
    case "handwritten": return <label>Photos allowed<input type="number" min={1} max={10} disabled={disabled} value={q.maxImages ?? 4} onChange={(e) => set({ ...q, maxImages: Number(e.target.value) })}/></label>;
    case "system_design": return <fieldset disabled={disabled} className="pe-list"><legend>Design brief</legend>
      <ListEditor label="Requirement" items={q.requirements ?? []} min={0} max={30} set={(requirements) => set({ ...q, requirements })}/>
      <label className="assessment-check"><input type="checkbox" checked={!!q.estimates} onChange={(e) => set({ ...q, estimates: e.target.checked })}/> Ask for capacity estimates</label></fieldset>;
    case "coding": return <CodingFields q={q} set={set} disabled={disabled}/>;
    case "sql": return <SqlFields q={q} set={set} disabled={disabled}/>;
    default: return null;
  }
}
