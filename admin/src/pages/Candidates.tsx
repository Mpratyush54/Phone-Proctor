import React from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, useResource } from "../components/ui";
import { CandidatePanel } from "../components/CandidatePanel";
import { plural } from "../labels";
import { describeOutcome, runInBatches } from "../bulk";
import { bulkTargets, CANDIDATE_FILTERS, CANDIDATE_STATUS, candidatePanelPath, type CandidateStatus } from "../navigation";
import { useWorkspace } from "./ExamWorkspace";

export type CandidateRow = { enrollment_id: string; user_id: string; display_name: string; status: CandidateStatus; session_id: string | null;
  lifecycle: string | null; connectivity: string | null; phone: { required: boolean; state: string; ready: boolean } | null;
  checks: { required: number; passed: number; review: number; ready: boolean } | null; waiting_for: string[]; flags_waiting: number | null;
  sign_in?: { issued: boolean; locked_until: string | null } };
type CandidateList = { items: CandidateRow[]; total: number; next_cursor: number | null; counts: Record<string, number>; server_time: number };

const PHONE: Record<string, string> = { connected: "Connected", paired: "Paired", lost: "Lost", not_paired: "Not paired", not_required: "Not needed" };
const PAGE = 200;

function StatusChip({ status }: { status: CandidateStatus }) {
  const shown = CANDIDATE_STATUS[status];
  return <span className={`status ${shown.tone === "neutral" ? "" : `status-${shown.tone}`}`}><span aria-hidden="true"/>{shown.label}</span>;
}

/**
 * The Candidates tab: every enrolled candidate and how far they got (signed in, phone, checks,
 * ready, in the exam, finished), with filters, search and bulk start, message and resume.
 * Clicking a joined candidate opens their panel on the right (?candidate=<session id>).
 */
export function Candidates() {
  const { id = "" } = useParams();
  const { can, reload } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const filter = (params.get("status") ?? "all") as "all" | CandidateStatus;
  const selectedPanel = params.get("candidate") ?? undefined;
  const [query, setQuery] = React.useState(params.get("q") ?? "");
  const [search, setSearch] = React.useState(query);
  React.useEffect(() => { const timer = setTimeout(() => setSearch(query.trim()), 250); return () => clearTimeout(timer); }, [query]);
  const [limit, setLimit] = React.useState(PAGE);
  React.useEffect(() => setLimit(PAGE), [filter, search]);
  const list = useResource<CandidateList>(() => api(`/api/v1/exams/${id}/candidates?status=${filter}&limit=${Math.min(limit, 500)}${search ? `&q=${encodeURIComponent(search)}` : ""}`), [id, filter, search, limit]);
  React.useEffect(() => { const timer = setInterval(list.refresh, 10_000); return () => clearInterval(timer); }, [id, filter, search, limit]);
  const [checked, setChecked] = React.useState<Set<string>>(new Set());
  React.useEffect(() => setChecked(new Set()), [filter, search]);
  const [pending, setPending] = React.useState<{ type: "EXAM_START" | "RECOVER" | "WARN"; ids: string[]; key: string } | null>(null);
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false); const [error, setError] = React.useState<unknown>(null);
  const [receipt, setReceipt] = React.useState(""); const [failures, setFailures] = React.useState("");
  const rows = list.data?.items ?? [];
  const selectedRows = rows.filter((row) => checked.has(row.enrollment_id));
  const targets = bulkTargets(selectedRows);
  const names = new Map(rows.filter((row) => row.session_id).map((row) => [row.session_id!, row.display_name]));
  const showSignIn = rows.some((row) => row.sign_in);
  const showFlags = can("session.live_view");
  const setFilter = (value: string) => { const next = new URLSearchParams(params); if (value === "all") next.delete("status"); else next.set("status", value); setParams(next, { replace: true }); };
  const openPanel = (sessionId?: string) => { const next = new URLSearchParams(params); if (sessionId) next.set("candidate", sessionId); else next.delete("candidate"); setParams(next); };
  const allChecked = rows.length > 0 && rows.every((row) => checked.has(row.enrollment_id));
  const toggle = (rowId: string) => setChecked((current) => { const next = new Set(current); if (next.has(rowId)) next.delete(rowId); else next.add(rowId); return next; });

  async function run() {
    if (!pending) return;
    setBusy(true); setError(null); setReceipt(""); setFailures("");
    const label = pending.type === "EXAM_START" ? "Start" : pending.type === "RECOVER" ? "Resume" : "Message";
    try {
      const outcome = await runInBatches(pending.ids, (batch, index) => api(`/api/v1/exams/${id}/commands/bulk`, { method: "POST", body: JSON.stringify({
        session_ids: batch, type: pending.type, idempotency_key: `${pending.key}:${index}`, ...(pending.type === "WARN" && message.trim() ? { message: message.trim() } : {}) }) }));
      const text = describeOutcome(label, outcome, names);
      setReceipt(text.summary + " Each laptop confirms when the change is applied."); setFailures(text.failures);
      setPending(null); setMessage(""); setChecked(new Set()); list.refresh(); reload();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }

  const counts = list.data?.counts ?? {};
  return <main className="candidates-tab">
    <div className={`tab-split ${selectedPanel ? "has-panel" : ""}`}>
      <div className="tab-split-main">
        <div className="list-toolbar">
          <div className="filter-chips" role="group" aria-label="Filter candidates">{CANDIDATE_FILTERS.filter((key) => key === "all" || key === filter || counts[key]).map((key) =>
            <button key={key} className={`filter-chip ${filter === key ? "active" : ""}`} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {key === "all" ? "All" : CANDIDATE_STATUS[key].label}<span className="count">{counts[key] ?? 0}</span></button>)}</div>
          <div className="list-search"><Icon name="search" size={15}/><input aria-label="Search candidates" value={query} placeholder="Search name or ID" onChange={(e) => setQuery(e.target.value)}/></div>
        </div>
        {selectedRows.length > 0 && <div className="bulk-bar" role="region" aria-label="Selected candidates">
          <strong>{plural(selectedRows.length, "selected")}</strong>
          {can("session.command") && (targets.start.length ? <button className="button-small button-primary" onClick={() => setPending({ type: "EXAM_START", ids: targets.start, key: crypto.randomUUID() })}>Start {targets.start.length}</button>
            : <span className="muted">Start: none of them is ready</span>)}
          {can("session.command") && targets.resume.length > 0 && <button className="button-small" onClick={() => setPending({ type: "RECOVER", ids: targets.resume, key: crypto.randomUUID() })}>Resume {targets.resume.length}</button>}
          {can("session.warn") && (targets.message.length ? <button className="button-small" onClick={() => setPending({ type: "WARN", ids: targets.message, key: crypto.randomUUID() })}>Message {targets.message.length}</button>
            : <span className="muted">Message: none of them has joined</span>)}
          <button className="button-small button-quiet" onClick={() => setChecked(new Set())}>Clear selection</button>
        </div>}
        <ErrorNotice error={list.error} retry={list.retry}/><ErrorNotice error={error}/>
        {receipt && <div className="notice notice-success" role="status"><Icon name="check"/><span>{receipt}</span></div>}
        {failures && <div className="notice notice-warning" role="alert"><Icon name="alert"/><span>{failures}</span></div>}
        {list.loading && !list.data ? <Loading label="Loading candidates…"/> : rows.length ? <div className="table-scroll"><table className="candidates-table">
          <thead><tr><th className="check-cell"><input type="checkbox" aria-label="Select all shown" checked={allChecked} onChange={() => setChecked(allChecked ? new Set() : new Set(rows.map((row) => row.enrollment_id)))}/></th>
            <th>Candidate</th><th>Status</th><th>Phone</th><th>Checks</th>{showFlags && <th>Flags</th>}{showSignIn && <th>Sign-in</th>}</tr></thead>
          <tbody>{rows.map((row) => <tr key={row.enrollment_id} className={`${row.session_id ? "is-clickable" : ""} ${selectedPanel && selectedPanel === row.session_id ? "is-selected" : ""}`}
            onClick={(event) => { if (row.session_id && !(event.target as Element).closest("input, a, button")) openPanel(row.session_id); }}>
            <td className="check-cell"><input type="checkbox" aria-label={`Select ${row.display_name}`} checked={checked.has(row.enrollment_id)} onChange={() => toggle(row.enrollment_id)}/></td>
            <td><div className="cell-stack">{row.session_id ? <button className="link-button" onClick={() => openPanel(row.session_id!)}>{row.display_name}</button> : <span>{row.display_name}</span>}<small className="mono">{row.user_id}</small></div></td>
            <td><div className="cell-stack"><StatusChip status={row.status}/>{row.waiting_for.length > 0 && <small>{row.waiting_for.join(" · ")}</small>}</div></td>
            <td>{row.phone ? <span className={row.phone.required && !row.phone.ready ? "text-warning" : ""}>{PHONE[row.phone.state] ?? row.phone.state}</span> : <span className="muted">—</span>}</td>
            <td>{row.checks?.required ? <span className={row.checks.review ? "text-warning" : ""}>{row.checks.passed} of {row.checks.required}{row.checks.review ? ` · ${row.checks.review} to review` : ""}</span> : <span className="muted">{row.checks ? "None" : "—"}</span>}</td>
            {showFlags && <td>{row.flags_waiting ? <Link className="status status-warning" to={`/exams/${id}/flags`}><span aria-hidden="true"/>{row.flags_waiting}</Link> : <span className="muted">0</span>}</td>}
            {showSignIn && <td>{row.sign_in ? row.sign_in.locked_until ? <span className="text-warning">Locked</span> : row.sign_in.issued ? "Issued" : <span className="muted">Not issued</span> : null}</td>}
          </tr>)}</tbody></table></div>
          : !list.error && <EmptyState large icon="people" title={list.data?.counts.all ? "No candidates match" : "No candidates yet"}
            description={list.data?.counts.all ? "Try another filter or search." : "Add candidates in Setup, step 2."}
            action={list.data?.counts.all ? <button onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button> : <Link className="button" to={`/exams/${id}/setup?step=candidates`}>Add candidates</Link>}/>}
        {list.data && <div className="panel-footer"><span>{list.data.total > rows.length ? `Showing ${rows.length} of ${list.data.total}` : plural(list.data.total, "candidate")}</span>
          {list.data.next_cursor != null && limit < 500 && <button className="button-small" onClick={() => setLimit(500)}>Show more</button>}</div>}
      </div>
      {selectedPanel && <div className="tab-split-side"><CandidatePanel key={selectedPanel} sessionId={selectedPanel} examId={id} onClose={() => openPanel(undefined)}
        liveLink={can("session.live_view") ? candidatePanelPath(id, selectedPanel) : undefined}/></div>}
    </div>
    {pending && <ConfirmDialog title={pending.type === "EXAM_START" ? `Start ${plural(pending.ids.length, "candidate")}?` : pending.type === "RECOVER" ? `Resume ${plural(pending.ids.length, "candidate")}?` : `Message ${plural(pending.ids.length, "candidate")}?`}
      description={pending.type === "EXAM_START" ? "Each candidate's exam opens as soon as their laptop confirms the start." : pending.type === "RECOVER" ? "Each laptop runs its checks again before the exam continues, and lost time is added back automatically." : "Your message appears on each selected candidate's laptop."}
      confirmLabel={pending.type === "EXAM_START" ? "Start exams" : pending.type === "RECOVER" ? "Resume exams" : "Send message"} busyLabel="Sending…" busy={busy} onConfirm={() => void run()} onCancel={() => setPending(null)}>
      {pending.type === "WARN" && <label className="form-stack">Message<textarea maxLength={500} rows={3} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="For example: The exam starts in five minutes."/><span className="field-help">Leave empty to send a standard reminder to follow the exam rules.</span></label>}
    </ConfirmDialog>}
  </main>;
}
