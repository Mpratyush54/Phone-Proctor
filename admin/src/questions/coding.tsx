import React from "react";
import { MathText } from "./content";
import { TerminalPanel } from "./terminal";
import type { RendererProps, RunResponse } from "./types";

const LABELS: Record<string, string> = { python: "Python 3", c: "C", cpp: "C++17", java: "Java 17", javascript: "JavaScript" };
type CodeAnswer = { language: string; code?: string; files?: { path: string; content: string }[] };

/**
 * coding: DSA (stdio or function mode) and low-level design (multi-file projects). The code editor is
 * a plain text area (the desktop renderer may use a code editor); Run sends the code to the server,
 * which runs the visible samples in its sandbox. Hidden tests run only after submission.
 */
export function CodingQuestion({ question, value, disabled, onChange, actions }: RendererProps) {
  const answer = value as CodeAnswer | null;
  const languages = question.languages ?? [];
  const language = answer?.language ?? languages[0] ?? "python";
  const project = question.mode === "project" ? question.project?.[language] : undefined;
  const files = answer?.files ?? project?.files.map(({ path, content }) => ({ path, content })) ?? [];
  const [file, setFile] = React.useState(project?.entry ?? "");
  const code = answer?.code ?? question.starter?.[language] ?? "";
  const [stdin, setStdin] = React.useState("");
  const [custom, setCustom] = React.useState(false);
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<RunResponse | { error: string }>();
  const current = () => (question.mode === "project" ? { language, files } : { language, code });
  const setLanguage = (next: string) => onChange(question.mode === "project"
    ? { language: next, files: question.project?.[next]?.files.map(({ path, content }) => ({ path, content })) ?? [] }
    : { language: next, code: question.starter?.[next] ?? "" });
  const setFileContent = (path: string, content: string) => onChange({ language, files: files.map((f) => f.path === path ? { ...f, content } : f) });
  const readOnly = (path: string) => !!project?.files.find((f) => f.path === path)?.readOnly;
  const shown = question.mode === "project" ? files.find((f) => f.path === (file || project?.entry)) ?? files[0] : undefined;
  async function run() {
    if (!actions?.run) return;
    setRunning(true); setResult(undefined);
    try { setResult(await actions.run(current(), custom ? stdin : undefined)); }
    catch (error) { setResult({ error: (error as Error).message }); } finally { setRunning(false); }
  }
  return <div className="q-coding">
    {question.function && <p className="mono q-signature">{question.function.name}({question.function.params.map((p) => `${p.name}: ${p.type}`).join(", ")}) → {question.function.returns}</p>}
    {question.constraints && <div><strong>Constraints</strong><MathText as="p" text={question.constraints}/></div>}
    {question.complexity && <p className="field-help">Expected complexity: {question.complexity}</p>}
    {question.examples?.map((ex, i) => <div key={i} className="q-example"><strong>Example {i + 1}</strong><pre className="q-code">Input: {ex.input}{"\n"}Output: {ex.output}</pre>{ex.explanation && <MathText as="p" text={ex.explanation}/>}</div>)}
    <p className="field-help">Time limit {question.limits?.timeMs} ms · memory {question.limits?.memoryMb} MB</p>
    <div className="q-tools">
      <label className="q-inline">Language<select disabled={disabled} value={language} onChange={(e) => setLanguage(e.target.value)}>{languages.map((l) => <option key={l} value={l}>{LABELS[l] ?? l}</option>)}</select></label>
    </div>
    {question.mode === "project" ? <div className="q-project">
      <ul className="q-filetree" aria-label="Project files">{files.map((f) => <li key={f.path}><button type="button" className={shown?.path === f.path ? "tab active" : "tab"} onClick={() => setFile(f.path)}>{f.path}{readOnly(f.path) ? " (read-only)" : ""}</button></li>)}</ul>
      {shown && <textarea className="q-editor" aria-label={`Contents of ${shown.path}`} spellCheck={false} rows={18} disabled={disabled || readOnly(shown.path)} value={shown.content} onChange={(e) => setFileContent(shown.path, e.target.value)}/>}
    </div> : <textarea className="q-editor" aria-label="Your code" spellCheck={false} rows={18} disabled={disabled} value={code} onChange={(e) => onChange({ language, code: e.target.value })}
      onKeyDown={(e) => { if (e.key === "Tab") { e.preventDefault(); const t = e.currentTarget; const s = t.selectionStart; onChange({ language, code: code.slice(0, s) + "    " + code.slice(t.selectionEnd) }); requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = s + 4; }); } }}/>}
    {actions?.run && <div className="q-run">
      <label className="assessment-check"><input type="checkbox" checked={custom} onChange={(e) => setCustom(e.target.checked)}/> Run with my own input</label>
      {custom && <textarea className="mono" aria-label="Custom input" rows={3} value={stdin} onChange={(e) => setStdin(e.target.value)}/>}
      <button type="button" disabled={disabled || running} onClick={() => void run()}>{running ? "Running…" : custom ? "Run" : "Run sample tests"}</button>
      {result && <RunOutput result={result}/>}
    </div>}
    {actions?.terminal && question.terminal && <details className="q-terminal-box"><summary>Terminal</summary>
      <TerminalPanel open={actions.terminal} start={() => current()} disabled={disabled}/></details>}
  </div>;
}

export function RunOutput({ result }: { result: RunResponse | { error: string } }) {
  if ("error" in result) return <div className="notice notice-warning" role="alert"><span>{result.error}</span></div>;
  if (result.kind === "sql") return null;
  if (!result.compile.ok) return <div role="status"><strong>Compilation failed</strong><pre className="q-code">{result.compile.output}</pre></div>;
  return <div role="status" className="q-results">{result.results.map((r) => <div key={r.id} className="q-result">
    <strong>{r.id === "custom" ? "Your input" : `Sample ${r.id}`}: {r.status !== "ok" ? r.status.replace(/_/g, " ") : r.passed === undefined ? "finished" : r.passed ? "passed" : "wrong answer"}</strong>
    {r.timeMs !== undefined && <span className="muted"> · {r.timeMs} ms</span>}
    {r.input !== undefined && <pre className="q-code">Input: {r.input}{"\n"}Expected: {r.expected}</pre>}
    {r.returned !== undefined && <pre className="q-code">Returned: {r.returned}</pre>}
    {r.stdout ? <pre className="q-code">{r.stdout}</pre> : null}
    {r.stderr ? <pre className="q-code q-stderr">{r.stderr}</pre> : null}
  </div>)}</div>;
}
