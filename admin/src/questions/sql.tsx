import React from "react";
import { TerminalPanel } from "./terminal";
import type { RendererProps, RunResponse } from "./types";

export function ResultTable({ set, caption }: { set: { columns: string[]; rows: (string | null)[][] }; caption: string }) {
  return <div className="table-scroll"><table className="q-table"><caption>{caption}</caption>
    <thead><tr>{set.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
    <tbody>{set.rows.slice(0, 200).map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{cell === null ? <em className="muted">NULL</em> : cell}</td>)}</tr>)}</tbody></table>
    {set.rows.length > 200 && <p className="field-help">Showing 200 of {set.rows.length} rows.</p>}</div>;
}

/**
 * sql: the schema and sample data are shown; Run executes the query on a fresh throwaway database in
 * the server's sandbox and shows its result next to the expected result on the sample data (the
 * expected query itself never leaves the server). Hidden data variants are marked after submission.
 */
export function SqlQuestion({ question, value, disabled, onChange, actions }: RendererProps) {
  const sql = ((value as { sql?: string } | null)?.sql) ?? "";
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<RunResponse | { error: string }>();
  async function run() {
    if (!actions?.run) return;
    setRunning(true); setResult(undefined);
    try { setResult(await actions.run({ sql })); } catch (error) { setResult({ error: (error as Error).message }); } finally { setRunning(false); }
  }
  return <div className="q-sql">
    <p className="field-help">{question.dialect === "postgres" ? "PostgreSQL" : "SQLite"} · {question.task === "dml" ? "Change the data: the table state after your statements is marked." : "Write one query: its result is marked."}</p>
    <details open><summary>Schema</summary><pre className="q-code">{question.schema}</pre></details>
    <details><summary>Sample data</summary><pre className="q-code">{question.seed}</pre></details>
    <textarea className="q-editor" aria-label="Your SQL" spellCheck={false} rows={10} disabled={disabled} value={sql} onChange={(e) => onChange(e.target.value.trim() ? { sql: e.target.value } : null)}/>
    {actions?.run && <button type="button" disabled={disabled || running || !sql.trim()} onClick={() => void run()}>{running ? "Running…" : "Run on sample data"}</button>}
    {result && ("error" in result ? <div className="notice notice-warning" role="alert"><span>{result.error}</span></div>
      : result.kind === "sql" && <div role="status">
        <p><strong>{result.status !== "ok" ? result.status.replace(/_/g, " ") : result.matches ? "Matches the expected result on the sample data" : "Does not match the expected result on the sample data"}</strong> <span className="muted">· {result.timeMs} ms</span></p>
        {result.error && <pre className="q-code q-stderr">{result.error}</pre>}
        {result.status === "ok" && <ResultTable set={result.result} caption="Your result"/>}
        <ResultTable set={result.expected} caption="Expected result"/></div>)}
    {actions?.terminal && question.terminal && <details className="q-terminal-box"><summary>SQL console</summary>
      <TerminalPanel open={actions.terminal} start={() => ({})} disabled={disabled}/></details>}
  </div>;
}
