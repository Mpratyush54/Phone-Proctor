import React from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth";
import { useUnsavedChanges } from "../unsaved";
import { plural } from "../labels";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, PageHeader, useResource } from "../components/ui";
import {
  arrangeResults, canReopen, formatPoints, neighbour, parsePoints, releasePlan, REOPEN_REASON, reopenReason, resultStatusLabel, resultStatusTone, scoreText,
  markable, type ResultCounts, type ResultFilter, type ResultRow, type ResultStatus,
} from "../results";
import { typeLabel, V2Answer, type MarkerAnswer } from "../questions/marking";
import "./results.css";

type ResultsPage = { items: ResultRow[]; total: number; counts: ResultCounts; max: number;
  questions: { index: number; type: string; max: number }[]; exam: { id: string; code: string; title: string; status: string } };
type Mark = { points: number; comment: string; markerId: string; markerName?: string; markedAt: number; version: number };
type Answer =
  // prompt, rubric, the chosen option and `correct` are left out while the paper is secret (prompts_visible false, #122).
  | { index: number; type: "choice"; prompt?: string; max: number; answer?: string | null; correct?: boolean; points: number | null }
  | { index: number; type: "written"; prompt?: string; rubric?: string; max: number; answer: string; mark: Mark | null }
  // schemaVersion 2 papers: every other type (admin/src/questions/marking.tsx renders it).
  | (MarkerAnswer & { type: Exclude<string, "choice" | "written"> });
const isV2Answer = (a: Answer): a is MarkerAnswer => a.type !== "choice" && a.type !== "written";
type Detail = { enrollmentId: string; studentExternalId: string; displayName: string; status: ResultStatus; points: number; max: number;
  unmarked: number; submittedAt: number; receiptDigest?: string; released?: { at: number }; prompts_visible?: boolean; answers: Answer[] };
type Draft = { points: string; comment: string; dirty: boolean; criteria?: Record<string, string> };

/** Every page of results; the console filters and sorts locally so next/previous works across the whole exam. */
async function loadResults(examId: string): Promise<ResultsPage> {
  const first: ResultsPage = await api(`/api/v1/exams/${examId}/results?offset=0`);
  while (first.items.length < first.total) {
    const page: ResultsPage = await api(`/api/v1/exams/${examId}/results?offset=${first.items.length}`);
    if (!page.items.length) break;
    first.items.push(...page.items);
  }
  return first;
}

function ResultStatusPill({ status }: { status: ResultStatus }) {
  const tone = resultStatusTone(status);
  return <span className={`status ${tone === "neutral" ? "" : `status-${tone}`}`}><span aria-hidden="true"/>{resultStatusLabel(status)}</span>;
}

const filters: [ResultFilter, string][] = [["all", "All"], ["to_mark", "To mark"], ["marked", "Marked"], ["released", "Released"], ["not_submitted", "Not submitted"]];

export function Results({ embedded = false }: { embedded?: boolean }) {
  const { id = "" } = useParams(); const auth = useAuth();
  const [params, setParams] = useSearchParams();
  const selected = params.get("candidate");
  const results = useResource<ResultsPage>(() => loadResults(id), [id]);
  const [filter, setFilter] = React.useState<ResultFilter>("all");
  const [query, setQuery] = React.useState("");
  const [unmarkedFirst, setUnmarkedFirst] = React.useState(true);
  const [confirm, setConfirm] = React.useState<"release" | "export" | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  const [notice, setNotice] = React.useState("");
  const rows = React.useMemo(() => arrangeResults(results.data?.items ?? [], filter, query, unmarkedFirst), [results.data, filter, query, unmarkedFirst]);
  const counts = results.data?.counts ?? {};
  const plan = releasePlan(counts);
  const exam = results.data?.exam;

  function open(enrollmentId: string | null) {
    const next = new URLSearchParams(params);
    if (enrollmentId) next.set("candidate", enrollmentId); else next.delete("candidate");
    setParams(next);
  }
  async function stepUp() {
    setBusy(true); setError(null);
    try { const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" }); if (result.url) window.location.assign(result.url); else setNotice("Identity verified. You can now release results."); }
    catch (e) { setError(e); } finally { setBusy(false); }
  }
  async function release() {
    setBusy(true); setError(null);
    try {
      const outcome = await api(`/api/v1/exams/${id}/results/release`, { method: "POST", body: JSON.stringify({ partial: plan.partial }) });
      setNotice(`Released ${plural(outcome.released.length, "result")}. Candidates see their score on the candidate page within a few minutes.`
        + (outcome.held.length ? ` ${plural(outcome.held.length, "candidate")} still ${outcome.held.length === 1 ? "has" : "have"} answers to mark.` : ""));
      setConfirm(null); results.refresh();
    } catch (e) { setError(e); setConfirm(null); } finally { setBusy(false); }
  }
  async function act(work: () => Promise<void>) {
    setBusy(true); setError(null); setNotice("");
    try { await work(); } catch (e) { setError(e); } finally { setBusy(false); }
  }
  function exportCsv() {
    setConfirm(null);
    // Same-origin download: the session cookie authenticates it and the server sends it as an attachment.
    window.location.assign(`/api/v1/exams/${id}/results.csv`);
  }

  const stepUpNeeded = error instanceof ApiError && error.code === "STEP_UP_REQUIRED";
  const actions = <>
    {auth.can("results.mark") && results.data?.questions.some((q) => q.type === "coding" || q.type === "sql") && <>
          <button disabled={busy} title="Run hidden tests and hidden SQL data on submitted answers" onClick={() => void act(async () => {
            const r = await api(`/api/v1/exams/${id}/results/grade`, { method: "POST", body: "{}" });
            setNotice(`Hidden tests ran on ${plural(r.graded, "answer")}${r.failed ? `; ${r.failed} could not run, try again` : ""}.`); results.refresh();
          })}>Run hidden tests</button>
          <button disabled={busy} title="Compare code answers across candidates (a reason to look, never a mark)" onClick={() => void act(async () => {
            const r = await api(`/api/v1/exams/${id}/results/similarity`, { method: "POST", body: "{}" });
            setNotice(r.pairs.length ? `${plural(r.pairs.length, "pair")} of very similar code answers: they are in the review queue and on each answer. Similarity never changes a mark.` : "No very similar code answers found.");
          })}>Check code similarity</button></>}
    {auth.can("results.export") && <button disabled={!results.data} onClick={() => setConfirm("export")}>Export CSV</button>}
    {auth.can("results.release") && <button className="button-primary" disabled={!results.data || !plan.possible || busy} title={plan.possible ? undefined : "Nothing is ready to release yet: mark the submitted answers first."} onClick={() => setConfirm("release")}>Release results</button>}
  </>;
  return <main className={`results-page ${embedded ? "is-embedded" : ""}`}>
    {embedded ? <div className="tab-toolbar"><p className="muted">Mark written answers, check scores and release results to candidates.</p><div className="heading-actions">{actions}</div></div>
      : <PageHeader eyebrow={exam?.code} title={exam ? `Results · ${exam.title}` : "Results"} crumb="Results"
      description="Mark written answers, check scores and release results to candidates." actions={actions}/>}
    <ErrorNotice error={error}/>
    {stepUpNeeded && <div className="notice notice-warning" role="status"><Icon name="lock"/><span>Releasing results needs a recent identity check.</span><button className="button-small" disabled={busy} onClick={() => void stepUp()}>{busy ? "Verifying…" : "Verify identity"}</button></div>}
    {notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    <div className="overview-strip">
      <div><span className="overview-label">To mark</span><strong>{results.loading ? "—" : counts.submitted ?? 0}</strong></div>
      <div><span className="overview-label">Marked</span><strong>{results.loading ? "—" : counts.marked ?? 0}</strong></div>
      <div><span className="overview-label">Released</span><strong>{results.loading ? "—" : counts.released ?? 0}</strong></div>
      <div><span className="overview-label">Not submitted</span><strong>{results.loading ? "—" : (counts.in_progress ?? 0) + (counts.not_started ?? 0)}</strong></div>
    </div>
    {selected && results.data
      ? <Marking key={selected} examId={id} enrollmentId={selected} rows={rows} onOpen={open} onSaved={results.refresh}/>
      : <section className="panel">
        <div className="list-toolbar">
          <div className="tabs" role="group" aria-label="Filter candidates">{filters.map(([value, label]) =>
            <button key={value} className={filter === value ? "tab active" : "tab"} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div>
          <div className="list-search"><Icon name="search" size={15}/><input aria-label="Search candidates" value={query} placeholder="Search candidates" onChange={(e) => setQuery(e.target.value)}/></div>
          <label className="results-toggle"><input type="checkbox" checked={unmarkedFirst} onChange={(e) => setUnmarkedFirst(e.target.checked)}/>Unmarked first</label>
          <button className="icon-button" aria-label="Refresh results" disabled={results.loading} onClick={results.retry}><Icon name="refresh" size={16}/></button>
        </div>
        <ErrorNotice error={results.error} retry={results.retry}/>
        {results.loading ? <Loading label="Loading results…"/> : !results.error && (rows.length ? <div className="table-scroll"><table>
          <thead><tr><th>Candidate</th><th>Status</th><th>Multiple choice</th><th>Written</th><th>Total</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{rows.map((row) => <tr key={row.enrollmentId}>
            <td><div className="results-name">{markable(row) ? <button className="link-button" onClick={() => open(row.enrollmentId)}>{row.displayName}</button> : row.displayName}<small className="mono">{row.studentExternalId}</small></div></td>
            <td><ResultStatusPill status={row.status}/></td>
            <td className="results-num">{markable(row) ? scoreText(row.auto.points, row.auto.max) : "—"}</td>
            <td className="results-num">{!markable(row) ? "—" : row.written.length === 0 ? "None" : row.unmarked ? `${row.unmarked} unmarked` : scoreText(row.points - row.auto.points, row.max - row.auto.max)}</td>
            <td className="results-num"><strong>{markable(row) ? scoreText(row.points, row.max) : "—"}</strong>{row.unmarked > 0 && <small> so far</small>}</td>
            <td>{markable(row) && <button className="button-small" onClick={() => open(row.enrollmentId)}>{row.status === "submitted" ? "Mark" : "View"}</button>}</td>
          </tr>)}</tbody></table></div>
          : <EmptyState large title={results.data?.items.length ? "No matching candidates" : "No candidates yet"}
            description={results.data?.items.length ? "Try a different search or filter." : "Candidates appear here once they are added to this exam."}
            action={results.data?.items.length ? <button onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button> : undefined}/>)}
        <div className="panel-footer"><span>{results.loading ? "Loading…" : plural(rows.length, "candidate")}</span><span>Total available: {results.data ? formatPoints(results.data.max) : "—"} points</span></div>
      </section>}
    {confirm === "release" && <ConfirmDialog title={plan.partial ? "Release marked results only?" : "Release results?"}
      description={plan.partial
        ? `${plural(plan.ready, "candidate")} will see their score. ${plural(plan.toMark, "candidate")} still ${plan.toMark === 1 ? "has" : "have"} answers to mark and will not be released yet.`
        : `${plural(plan.ready, "candidate")} will see their score on the candidate page. To change a mark after release, reopen that result.`}
      confirmLabel={plan.partial ? "Release marked results" : "Release results"} busyLabel="Releasing…" busy={busy}
      onConfirm={() => void release()} onCancel={() => setConfirm(null)}/>}
    {confirm === "export" && <ConfirmDialog title="Export results?" description="The CSV file contains candidate IDs, names, points for each question, totals and receipt references. Store it securely."
      confirmLabel="Download CSV" onConfirm={exportCsv} onCancel={() => setConfirm(null)}/>}
  </main>;
}

function Marking({ examId, enrollmentId, rows, onOpen, onSaved }: { examId: string; enrollmentId: string; rows: ResultRow[];
  onOpen: (id: string | null) => void; onSaved: () => void }) {
  const detail = useResource<Detail>(() => api(`/api/v1/exams/${examId}/results/${enrollmentId}`), [examId, enrollmentId]);
  const [drafts, setDrafts] = React.useState<Record<number, Draft>>({});
  const [saving, setSaving] = React.useState<number | null>(null);
  const [errors, setErrors] = React.useState<Record<number, unknown>>({});
  const [leave, setLeave] = React.useState<string | null | undefined>(undefined);
  const auth = useAuth();
  const [reopening, setReopening] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const [reopenBusy, setReopenBusy] = React.useState(false);
  const [reopenError, setReopenError] = React.useState<unknown>(null);
  const [reopenNotice, setReopenNotice] = React.useState("");
  const [revealBusy, setRevealBusy] = React.useState(false);
  const [revealError, setRevealError] = React.useState<unknown>(null);
  const dirty = Object.values(drafts).some((d) => d.dirty);
  useUnsavedChanges(dirty);
  const previous = neighbour(rows, enrollmentId, -1);
  const next = neighbour(rows, enrollmentId, 1);
  const position = rows.filter(markable).findIndex((row) => row.enrollmentId === enrollmentId);
  const total = rows.filter(markable).length;

  // Fresh server marks replace drafts the marker has not touched; edited drafts are kept.
  React.useEffect(() => {
    if (!detail.data) return;
    setDrafts((current) => {
      const nextDrafts: Record<number, Draft> = {};
      for (const answer of detail.data!.answers) {
        // Answers a marker marks: v1 written questions, and v2 answers with a manual part (they carry `mark`).
        if (answer.type === "choice" || !("mark" in answer) || answer.mark === undefined) continue;
        const criteria = answer.mark && "criteria" in answer.mark && answer.mark.criteria
          ? Object.fromEntries(Object.entries(answer.mark.criteria).map(([k, v]) => [k, formatPoints(v)])) : undefined;
        nextDrafts[answer.index] = current[answer.index]?.dirty ? current[answer.index]
          : { points: answer.mark ? formatPoints(answer.mark.points) : "", comment: answer.mark?.comment ?? "", dirty: false, ...(criteria ? { criteria } : {}) };
      }
      return nextDrafts;
    });
  }, [detail.data]);

  const go = React.useCallback((target: string | null | undefined) => {
    if (target === undefined) return;
    if (dirty) setLeave(target); else onOpen(target);
  }, [dirty, onOpen]);

  React.useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (event.altKey || event.ctrlKey || event.metaKey || target?.closest("input, textarea, select, [contenteditable]") || document.querySelector("dialog[open]")) return;
      if (event.key === "[" && previous) { event.preventDefault(); go(previous); }
      else if (event.key === "]" && next) { event.preventDefault(); go(next); }
      else if (event.key === "Escape") { event.preventDefault(); go(null); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previous, next, go]);

  async function save(answer: { index: number; max: number; manualMax?: number; criteria?: { id: string; points: number }[]; mark?: { version: number } | null }) {
    const draft = drafts[answer.index];
    // Rubric criteria: points per criterion, each within its own maximum; the server adds them up.
    let body: Record<string, unknown>;
    if (answer.criteria?.length) {
      const criteria: Record<string, number> = {};
      for (const c of answer.criteria) {
        const parsed = parsePoints(draft?.criteria?.[c.id] ?? "", c.points);
        if (!parsed.ok) { setErrors((e) => ({ ...e, [answer.index]: new Error(parsed.message) })); return; }
        criteria[c.id] = parsed.value;
      }
      body = { criteria, comment: draft?.comment ?? "", version: answer.mark?.version ?? 0 };
    } else {
      const parsed = parsePoints(draft?.points ?? "", answer.manualMax ?? answer.max);
      if (!parsed.ok) { setErrors((e) => ({ ...e, [answer.index]: new Error(parsed.message) })); return; }
      body = { points: parsed.value, comment: draft?.comment ?? "", version: answer.mark?.version ?? 0 };
    }
    setSaving(answer.index); setErrors((e) => ({ ...e, [answer.index]: null }));
    try {
      await api(`/api/v1/exams/${examId}/results/${enrollmentId}/marks/${answer.index}`, { method: "PUT", body: JSON.stringify(body) });
      setDrafts((d) => ({ ...d, [answer.index]: { ...d[answer.index], dirty: false } }));
      detail.refresh(); onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && /another marker/i.test(e.message)) {
        setErrors((x) => ({ ...x, [answer.index]: new Error("Another marker saved a mark for this answer while you were working. Their mark is shown below; your entry is kept. Save again to replace it.") }));
        detail.refresh();
      } else setErrors((x) => ({ ...x, [answer.index]: e }));
    } finally { setSaving(null); }
  }

  async function reopen() {
    const checked = reopenReason(reason);
    if (!checked.ok) { setReopenError(new Error(checked.message)); return; }
    setReopenBusy(true); setReopenError(null);
    try {
      await api(`/api/v1/exams/${examId}/results/${enrollmentId}/reopen`, { method: "POST", body: JSON.stringify({ reason: checked.value }) });
      setReopening(false); setReason("");
      setReopenNotice("Result reopened. The candidate no longer sees a score. Release the result again when the marks are corrected.");
      detail.refresh(); onSaved();
    } catch (e) { setReopenError(e); setReopening(false); } finally { setReopenBusy(false); }
  }
  async function stepUp() {
    setReopenBusy(true); setReopenError(null);
    try { const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" }); if (result.url) window.location.assign(result.url); else setReopenNotice("Identity verified. You can now reopen this result."); }
    catch (e) { setReopenError(e); } finally { setReopenBusy(false); }
  }
  // The paper is shown to paper.read holders after a recent identity check (#122).
  async function revealPaper() {
    setRevealBusy(true); setRevealError(null);
    try { const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" }); if (result.url) window.location.assign(result.url); else detail.refresh(); }
    catch (e) { setRevealError(e); } finally { setRevealBusy(false); }
  }

  const data = detail.data;
  const released = data?.status === "released";
  const reopenStepUp = reopenError instanceof ApiError && reopenError.code === "STEP_UP_REQUIRED";
  return <section className="panel results-marking" aria-labelledby="marking-title">
    <div className="panel-heading results-marking-heading">
      <div><h2 id="marking-title">{data?.displayName ?? "Candidate"}</h2>
        <p>{data ? <>Candidate ID <span className="mono">{data.studentExternalId}</span> · Submitted {new Date(data.submittedAt).toLocaleString()}</> : "Loading answers…"}</p></div>
      <div className="heading-actions">
        <button onClick={() => go(null)}><Icon name="back" size={15}/>All candidates</button>
        <button aria-label="Previous candidate" title="Previous candidate ( [ )" disabled={!previous} onClick={() => go(previous)}>Previous</button>
        <span className="muted results-position">{position >= 0 ? `${position + 1} of ${total}` : ""}</span>
        <button aria-label="Next candidate" title="Next candidate ( ] )" disabled={!next} onClick={() => go(next)}>Next</button>
      </div>
    </div>
    <ErrorNotice error={detail.error} retry={detail.retry}/>
    {detail.loading && !data ? <Loading label="Loading answers…"/> : data && <div className="panel-body">
      <div className="results-summary">
        <span>Total <strong>{scoreText(data.points, data.max)}</strong>{data.unmarked > 0 && " so far"}</span>
        <span className={`status ${resultStatusTone(data.status) === "neutral" ? "" : `status-${resultStatusTone(data.status)}`}`}><span aria-hidden="true"/>{resultStatusLabel(data.status)}</span>
        <span className="muted">{data.unmarked ? `${plural(data.unmarked, "answer")} to mark` : "All answers marked"}</span>
      </div>
      {released && <div className="notice" role="status"><Icon name="lock"/><span>This result was released to the candidate, so marks can't be changed.{canReopen(data.status, auth.can("results.release")) ? " Reopen it to correct a mark." : ""}</span>
        {canReopen(data.status, auth.can("results.release")) && <button className="button-small" disabled={reopenBusy} onClick={() => { setReopenError(null); setReopening(true); }}>Reopen result</button>}</div>}
      {reopenStepUp ? <div className="notice notice-warning" role="status"><Icon name="lock"/><span>Reopening a result needs a recent identity check.</span><button className="button-small" disabled={reopenBusy} onClick={() => void stepUp()}>{reopenBusy ? "Verifying…" : "Verify identity"}</button></div>
        : <ErrorNotice error={reopening ? null : reopenError}/>}
      {reopenNotice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{reopenNotice}</span></div>}
      {data.prompts_visible === false && <div className="notice" role="status"><Icon name="lock"/>
        <span>Question text is hidden until the exam closes, along with marking guides and the options candidates chose. Points are shown.{auth.can("paper.read") ? " Verify your identity to see the paper now." : ""}</span>
        {auth.can("paper.read") && <button className="button-small" disabled={revealBusy} onClick={() => void revealPaper()}>{revealBusy ? "Verifying…" : "Verify identity"}</button>}</div>}
      <ErrorNotice error={revealError}/>
      <ol className="results-answers">{data.answers.map((answer) => <li key={answer.index} className="results-answer">
        <div className="results-question"><span className="results-qnum">Question {answer.index + 1}</span>
          <span className="muted">{answer.type === "choice" ? "Multiple choice" : answer.type === "written" ? "Written" : typeLabel(answer.type)} · {plural(answer.max, "point")}</span></div>
        {answer.prompt !== undefined && <p className="results-prompt">{answer.prompt}</p>}
        {isV2Answer(answer)
          ? <V2Answer a={answer} runsUrl={`/api/v1/exams/${examId}/results/${enrollmentId}/runs`} draft={drafts[answer.index]} disabled={released || saving !== null}
            saving={saving === answer.index} error={errors[answer.index]} errorView={(e) => <ErrorNotice error={e}/>}
            onChange={(change) => setDrafts((d) => ({ ...d, [answer.index]: { ...(d[answer.index] ?? { points: "", comment: "" }), ...change, dirty: true } }))}
            onSave={() => void save(answer)}/>
        : answer.type === "choice"
          ? <div className="results-choice">{answer.correct !== undefined && <>
            <span>Answer: {answer.answer ?? <em className="muted">No answer</em>}</span>
            <span className={`status ${answer.correct ? "status-good" : "status-bad"}`}><span aria-hidden="true"/>{answer.correct ? "Correct" : "Incorrect"}</span></>}
            <strong>{scoreText(answer.points ?? 0, answer.max)}</strong><span className="muted">Marked automatically</span></div>
          : <WrittenAnswer answer={answer} draft={drafts[answer.index]} disabled={released || saving !== null} saving={saving === answer.index}
            error={errors[answer.index]} onChange={(change) => setDrafts((d) => ({ ...d, [answer.index]: { ...(d[answer.index] ?? { points: "", comment: "" }), ...change, dirty: true } }))}
            onSave={() => void save(answer)}/>}
      </li>)}</ol>
      <p className="field-help">Keyboard: <span className="kbd">[</span> previous candidate, <span className="kbd">]</span> next candidate, <span className="kbd">Esc</span> back to the list. Press Enter in a points box to save.</p>
    </div>}
    {leave !== undefined && <ConfirmDialog title="Discard unsaved marks?" description="You entered marks for this candidate that haven't been saved." confirmLabel="Discard" danger
      onConfirm={() => { const target = leave; setLeave(undefined); setDrafts({}); onOpen(target); }} onCancel={() => setLeave(undefined)}/>}
    {reopening && <ConfirmDialog title="Reopen this result?"
      description={`${data?.displayName ?? "The candidate"} will stop seeing their score straight away. Marks can then be changed, and the result has to be released again. The reason is kept with the result's history; the access log records your name, the time and a fingerprint of the reason.`}
      confirmLabel="Reopen result" busyLabel="Reopening…" busy={reopenBusy} danger confirmDisabled={!reopenReason(reason).ok}
      onConfirm={() => void reopen()} onCancel={() => { setReopening(false); setReopenError(null); }}>
      <label className="form-stack">Reason<textarea required minLength={REOPEN_REASON.min} maxLength={REOPEN_REASON.max} rows={3} value={reason} onChange={(e) => setReason(e.target.value)}
        placeholder="For example: a second marker found an adding-up error in question 2."/></label>
      {reopenError !== null && <ErrorNotice error={reopenError}/>}</ConfirmDialog>}
  </section>;
}

function WrittenAnswer({ answer, draft, disabled, saving, error, onChange, onSave }: {
  answer: Extract<Answer, { type: "written" }>; draft?: Draft; disabled: boolean; saving: boolean; error: unknown;
  onChange: (change: Partial<Draft>) => void; onSave: () => void }) {
  const id = React.useId();
  return <div className="results-written">
    <div className="results-response">{answer.answer ? answer.answer : <em className="muted">No answer</em>}</div>
    {answer.rubric && <div className="results-rubric"><strong>Marking guide</strong><p>{answer.rubric}</p></div>}
    <form className="results-mark-form" onSubmit={(e) => { e.preventDefault(); onSave(); }}>
      <label htmlFor={`${id}-points`}>Points <span className="muted">(0 to {formatPoints(answer.max)})</span>{draft?.dirty && <span className="unsaved-label"> Unsaved</span>}</label>
      <input id={`${id}-points`} inputMode="decimal" autoComplete="off" disabled={disabled} value={draft?.points ?? ""} onChange={(e) => onChange({ points: e.target.value })}/>
      <label htmlFor={`${id}-comment`}>Comment (optional)</label>
      <textarea id={`${id}-comment`} rows={2} maxLength={2000} disabled={disabled} value={draft?.comment ?? ""} onChange={(e) => onChange({ comment: e.target.value })}/>
      <div className="form-footer"><span className="field-help">{answer.mark
        ? `Marked ${formatPoints(answer.mark.points)} by ${answer.mark.markerName ?? "a marker"} on ${new Date(answer.mark.markedAt).toLocaleString()}`
        : "Not marked yet"}</span>
        <button className="button-primary" disabled={disabled || !draft?.dirty}>{saving ? "Saving…" : "Save mark"}</button></div>
      <ErrorNotice error={error}/>
    </form>
  </div>;
}
