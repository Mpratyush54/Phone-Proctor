/**
 * coding (desktop): the same question as admin/src/questions/coding.tsx, same answer shape
 * (answer.schema.json) and the same copy, with a real code editor (CodeMirror) for single files
 * and multi-file low-level-design projects, and the sandbox terminal in xterm.js through the Rust
 * relay. Run and the terminal execute on the server; nothing runs on the laptop.
 */
import React from "react";
import { MathText } from "@admin/questions/content";
import { RunOutput } from "@admin/questions/coding.reference";
import type { RendererProps, RunResponse } from "@admin/questions/types";
import { CodeEditor } from "./CodeEditor";
import { TerminalBox } from "./TerminalBox";

const LABELS: Record<string, string> = { python: "Python 3", c: "C", cpp: "C++17", java: "Java 17", javascript: "JavaScript" };
type CodeAnswer = { language: string; code?: string; files?: { path: string; content: string }[] };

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
      <ul className="q-filetree" aria-label="Project files">{files.map((f) => <li key={f.path}><button type="button" className={shown?.path === f.path ? "tab active" : "tab"} aria-pressed={shown?.path === f.path} onClick={() => setFile(f.path)}>{f.path}{readOnly(f.path) ? " (read-only)" : ""}</button></li>)}</ul>
      {shown && <CodeEditor key={`${language}:${shown.path}`} ariaLabel={`Contents of ${shown.path}`} language={language} value={shown.content}
        readOnly={disabled || readOnly(shown.path)} onChange={(content) => setFileContent(shown.path, content)} minHeight={360}/>}
    </div> : <CodeEditor ariaLabel="Your code" language={language} value={code} readOnly={disabled} onChange={(next) => onChange({ language, code: next })} minHeight={320}/>}
    {actions?.run && <div className="q-run">
      <label className="assessment-check"><input type="checkbox" checked={custom} onChange={(e) => setCustom(e.target.checked)}/> Run with my own input</label>
      {custom && <textarea className="mono" aria-label="Custom input" rows={3} value={stdin} onChange={(e) => setStdin(e.target.value)}/>}
      <button type="button" disabled={disabled || running} onClick={() => void run()}>{running ? "Running…" : custom ? "Run" : "Run sample tests"}</button>
      {result && <RunOutput result={result}/>}
    </div>}
    {actions?.terminal && question.terminal && <TerminalBox summary="Terminal" number={question.number} start={() => current()} disabled={disabled}/>}
  </div>;
}

export { RunOutput };
