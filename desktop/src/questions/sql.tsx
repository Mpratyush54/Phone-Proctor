/**
 * sql (desktop): as admin/src/questions/sql.tsx (same answer `{sql}`, same Run on sample data and
 * result tables), with a CodeMirror SQL editor in the question's dialect and the interactive SQL
 * console (a throwaway database with the question's schema and sample data, on the exam server)
 * in xterm.js through the Rust relay.
 */
import React from "react";
import { ResultTable } from "@admin/questions/sql.reference";
import type { RendererProps, RunResponse } from "@admin/questions/types";
import { CodeEditor } from "./CodeEditor";
import { TerminalBox } from "./TerminalBox";

export function SqlQuestion({ question, value, disabled, onChange, actions }: RendererProps) {
  const sql = ((value as { sql?: string } | null)?.sql) ?? "";
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<RunResponse | { error: string }>();
  const dialect = question.dialect === "postgres" ? "postgres" : "sqlite";
  // Blank text is no answer (null), but the editor keeps what is typed (leading blank lines included).
  const [draft, setDraft] = React.useState(sql);
  React.useEffect(() => { setDraft((d) => (sql === "" && !d.trim()) || sql === d ? d : sql); }, [sql]);
  async function run() {
    if (!actions?.run) return;
    setRunning(true); setResult(undefined);
    try { setResult(await actions.run({ sql })); } catch (error) { setResult({ error: (error as Error).message }); } finally { setRunning(false); }
  }
  return <div className="q-sql">
    <p className="field-help">{dialect === "postgres" ? "PostgreSQL" : "SQLite"} · {question.task === "dml" ? "Change the data: the table state after your statements is marked." : "Write one query: its result is marked."}</p>
    <details open><summary>Schema</summary><pre className="q-code">{question.schema}</pre></details>
    <details><summary>Sample data</summary><pre className="q-code">{question.seed}</pre></details>
    <CodeEditor ariaLabel="Your SQL" language={dialect} value={draft} readOnly={disabled} minHeight={180}
      onChange={(next) => { setDraft(next); onChange(next.trim() ? { sql: next } : null); }}/>
    {actions?.run && <button type="button" disabled={disabled || running || !sql.trim()} onClick={() => void run()}>{running ? "Running…" : "Run on sample data"}</button>}
    {result && ("error" in result ? <div className="notice notice-warning" role="alert"><span>{result.error}</span></div>
      : result.kind === "sql" && <div role="status">
        <p><strong>{result.status !== "ok" ? result.status.replace(/_/g, " ") : result.matches ? "Matches the expected result on the sample data" : "Does not match the expected result on the sample data"}</strong> <span className="muted">· {result.timeMs} ms</span></p>
        {result.error && <pre className="q-code q-stderr">{result.error}</pre>}
        {result.status === "ok" && <ResultTable set={result.result} caption="Your result"/>}
        <ResultTable set={result.expected} caption="Expected result"/></div>)}
    {actions?.terminal && question.terminal && <TerminalBox summary="SQL console" number={question.number} mode="sql" start={() => ({})} disabled={disabled}/>}
  </div>;
}

export { ResultTable };
