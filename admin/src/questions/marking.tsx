import React from "react";
import { RichContent, MathText } from "./content";
import { DiagramSvg, type DesignEdge, type DesignNode } from "./diagram";
import "./questions.css";

/** One answer of a schemaVersion 2 paper as GET /exams/{id}/results/{enrollmentId} returns it. */
export type MarkerAnswer = {
  index: number; type: string; max: number; points: number | null; auto: number | null; marked: boolean;
  answer?: unknown; manualMax?: number;
  mark?: { points: number; comment: string; markerName?: string; markedAt: number; version: number; criteria?: Record<string, number> } | null;
  grading?: { at: number; points: number; max: number; tests: { id: string; passed: boolean; points: number; status: string; timeMs?: number }[] };
  similarity?: { other: string; otherName: string; score: number }[];
  prompt?: string; content?: unknown[]; passage?: unknown[]; rubric?: string; criteria?: { id: string; label: string; points: number; guidance?: string }[]; key?: unknown;
};
export type MarkDraft = { points: string; comment: string; dirty: boolean; criteria?: Record<string, string> };

const TYPE: Record<string, string> = { mcq: "Multiple choice", numeric: "Numeric", short_text: "Short answer", long_text: "Long answer", math: "Math",
  match: "Match", ordering: "Ordering", fill_blanks: "Fill in the blanks", handwritten: "Handwritten", coding: "Coding", sql: "SQL", system_design: "System design" };
export const typeLabel = (type: string) => TYPE[type] ?? type;
const fmt = (n: number) => String(Math.round(n * 100) / 100);

/** The candidate's answer, as a marker reads it. */
export function AnswerBody({ a }: { a: MarkerAnswer }) {
  const v = a.answer as Record<string, unknown> | null | undefined;
  if (a.answer === undefined) return <p className="muted">The answer is hidden while the paper is secret; its points are shown.</p>;
  if (v === null || v === undefined) return <p className="muted"><em>No answer</em></p>;
  switch (a.type) {
    case "long_text": case "short_text": return <div className="results-response">{String(v.text ?? "")}</div>;
    case "math": return <div className="results-response mono">{String(v.expression ?? v.value ?? v.text ?? (v.selected as string[] | undefined)?.join(", ") ?? "")}</div>;
    case "numeric": return <div className="results-response mono">{String(v.value)}</div>;
    case "mcq": return <div className="results-response">{(v.selected as string[]).map((t, i) => <div key={i}><MathText text={t}/></div>)}</div>;
    case "match": return <ul>{(v.pairs as [string, string][]).map(([l, r], i) => <li key={i}>{l} → {r}</li>)}</ul>;
    case "ordering": return <ol>{(v.order as string[]).map((t, i) => <li key={i}>{t}</li>)}</ol>;
    case "fill_blanks": return <ol>{(v.blanks as string[]).map((t, i) => <li key={i}>{t || <em className="muted">blank</em>}</li>)}</ol>;
    case "coding": return <div><p className="muted">{String(v.language)}</p>{typeof v.code === "string" ? <pre className="q-code">{v.code}</pre>
      : (v.files as { path: string; content: string }[]).map((f) => <details key={f.path} open><summary className="mono">{f.path}</summary><pre className="q-code">{f.content}</pre></details>)}</div>;
    case "sql": return <pre className="q-code">{String(v.sql)}</pre>;
    case "system_design": {
      const d = v as { diagram: { nodes: DesignNode[]; edges: DesignEdge[] }; sections: Record<string, string>; estimates?: string };
      return <div className="q-design"><DiagramSvg nodes={d.diagram.nodes} edges={d.diagram.edges}/>
        {Object.entries(d.sections).map(([k, t]) => <div key={k}><strong>{k}</strong><div className="results-response">{t}</div></div>)}
        {d.estimates && <div><strong>Estimates</strong><div className="results-response">{d.estimates}</div></div>}</div>;
    }
    case "handwritten": {
      const images = (v.images as { id: string; url: string }[]) ?? [];
      return images.length ? <div className="q-sheets">{images.map((img, i) => <a key={img.id} href={img.url} target="_blank" rel="noreferrer"><img src={img.url} alt={`Answer sheet photo ${i + 1}`} loading="lazy"/></a>)}</div>
        : <p className="muted"><em>No photo received</em></p>;
    }
    default: return <pre className="q-code">{JSON.stringify(v, null, 2)}</pre>;
  }
}

/** Hidden-test (or hidden SQL variant) results and similarity flags for code answers. */
export function CodeEvidence({ a, runsUrl }: { a: MarkerAnswer; runsUrl: string }) {
  return <div className="results-code">
    {a.grading ? <table className="q-table"><caption>Hidden {a.type === "sql" ? "data variants" : "tests"}: {fmt(a.grading.points)} of {fmt(a.grading.max)}</caption>
      <thead><tr><th>Test</th><th>Result</th><th>Marks</th><th>Time</th></tr></thead>
      <tbody>{a.grading.tests.map((t) => <tr key={t.id}><td className="mono">{t.id}</td><td>{t.passed ? "passed" : t.status === "ok" ? "wrong answer" : t.status.replace(/_/g, " ")}</td><td>{fmt(t.points)}</td><td>{t.timeMs ?? "—"} ms</td></tr>)}</tbody></table>
      : (a.type === "coding" || a.type === "sql") && <p className="muted">Hidden tests have not run yet: use “Run hidden tests”.</p>}
    {a.similarity?.length ? <div className="notice notice-warning" role="status"><span>Very similar to {a.similarity.map((s) => `${s.otherName} (${Math.round(s.score * 100)}%)`).join(", ")}.
      Similarity is a reason to compare, not a finding: it never changes a mark.</span></div> : null}
    <a className="text-link" href={runsUrl} target="_blank" rel="noreferrer">Runs and terminal sessions (evidence)</a>
  </div>;
}

/** The marking form: points (or points per rubric criterion) and a comment. */
export function MarkForm({ a, draft, disabled, saving, onChange, onSave }: { a: MarkerAnswer; draft?: MarkDraft; disabled: boolean; saving: boolean;
  onChange: (d: Partial<MarkDraft>) => void; onSave: () => void }) {
  const id = React.useId();
  const max = a.manualMax ?? a.max;
  const criteria = a.criteria ?? [];
  const sum = criteria.reduce((s, c) => s + (Number(draft?.criteria?.[c.id] ?? "") || 0), 0);
  return <form className="results-mark-form" onSubmit={(e) => { e.preventDefault(); onSave(); }}>
    {criteria.length > 0 ? <fieldset className="pe-list"><legend>Rubric{draft?.dirty && <span className="unsaved-label"> Unsaved</span>}</legend>
      {criteria.map((c) => <label key={c.id}>{c.label} <span className="muted">(0 to {fmt(c.points)})</span>{c.guidance && <span className="field-help">{c.guidance}</span>}
        <input inputMode="decimal" disabled={disabled} value={draft?.criteria?.[c.id] ?? ""} onChange={(e) => onChange({ criteria: { ...(draft?.criteria ?? {}), [c.id]: e.target.value } })}/></label>)}
      <p>Total {fmt(sum)} of {fmt(max)}</p></fieldset>
      : <><label htmlFor={`${id}-p`}>Points <span className="muted">(0 to {fmt(max)}{a.type === "coding" && a.grading ? `, added to the hidden tests' ${fmt(a.grading.points)}` : ""})</span>{draft?.dirty && <span className="unsaved-label"> Unsaved</span>}</label>
        <input id={`${id}-p`} inputMode="decimal" autoComplete="off" disabled={disabled} value={draft?.points ?? ""} onChange={(e) => onChange({ points: e.target.value })}/></>}
    <label htmlFor={`${id}-c`}>Comment (optional)</label>
    <textarea id={`${id}-c`} rows={2} maxLength={2000} disabled={disabled} value={draft?.comment ?? ""} onChange={(e) => onChange({ comment: e.target.value })}/>
    <div className="form-footer"><span className="field-help">{a.mark ? `Marked ${fmt(a.mark.points)} by ${a.mark.markerName ?? "a marker"} on ${new Date(a.mark.markedAt).toLocaleString()}` : "Not marked yet"}</span>
      <button className="button-primary" disabled={disabled || !draft?.dirty}>{saving ? "Saving…" : "Save mark"}</button></div>
  </form>;
}

/** A v2 answer in the marking view: paper (when visible), answer, evidence, and the mark form for manual parts. */
export function V2Answer({ a, runsUrl, draft, disabled, saving, error, onChange, onSave, errorView }: { a: MarkerAnswer; runsUrl: string; draft?: MarkDraft; disabled: boolean; saving: boolean;
  error: unknown; onChange: (d: Partial<MarkDraft>) => void; onSave: () => void; errorView: (e: unknown) => React.ReactNode }) {
  return <div className="results-written">
    {a.passage && <details><summary>Passage</summary><RichContent blocks={a.passage as never}/></details>}
    {a.content && <RichContent blocks={a.content as never}/>}
    <AnswerBody a={a}/>
    {a.key !== undefined && <details><summary>Answer key</summary><pre className="q-code">{JSON.stringify(a.key, null, 2)}</pre></details>}
    {(a.type === "coding" || a.type === "sql") && <CodeEvidence a={a} runsUrl={runsUrl}/>}
    {a.auto !== null && a.auto !== undefined && <p><strong>Automatic: {fmt(a.auto)}</strong> {a.mark === undefined && <span className="muted">· marked automatically</span>}</p>}
    {a.rubric && <div className="results-rubric"><strong>Marking guide</strong><p>{a.rubric}</p></div>}
    {a.mark !== undefined && <MarkForm a={a} draft={draft} disabled={disabled} saving={saving} onChange={onChange} onSave={onSave}/>}
    {errorView(error)}
  </div>;
}
