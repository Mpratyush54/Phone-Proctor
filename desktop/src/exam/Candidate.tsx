/**
 * The exam page, bundled in the app (port of admin/src/pages/Candidate.tsx: same states, copy,
 * autosave, timer, banners, invigilator messages and receipt). Differences, all for tamper
 * resistance:
 *  - no network: every call is `invoke("candidate_call")`; Rust validates it and adds the session
 *    cookie, CSRF token and desktop proof, none of which this page ever sees;
 *  - the sign-in handoff is redeemed by Rust (`candidate_join`), never placed in the address;
 *  - questions render through the plug-in registry (./questions).
 */
import React from "react";
import { ConfirmDialog, Icon } from "../shared/ui";
import { ScreenCodeBadge } from "./ScreenCode";
import { CandidateStatusReads, shouldFlushDraft, watchReleasedResult, type DraftTarget } from "@admin/candidate-status";
import { candidateMessage, CONNECTION_LOST, CONNECTION_LOST_NOTHING_SAVED } from "@admin/candidate-errors";
import { pausedMessage, receiptMessage, supervisionMessage, type ReceiptReason } from "@admin/candidate-copy";
import { plural, shortDigest, shortReference } from "@admin/labels";
import { classifySaveFailure, clearDraft, loadDraft, saveLabel, saveRetryDelay, savedNote, storeDraft } from "@admin/autosave";
import { submitWithRetry, SUBMITTING_SLOWLY } from "@admin/submit-retry";
import { reportPageAway, watchWindowFocus, type ExamPageSignal, type SignalExtra } from "@admin/window-focus";
import { asIpcError, invoke } from "../shared/ipc";
import { pluginFor, type Question } from "./questions/registry";
import "./questions/plugins";

export type View = {
  title: string; instructions: string; durationMinutes: number; state: string; sessionId?: string;
  serverTime: number; deadline?: number; version?: number; restrictClipboard: boolean;
  total: number; completed: number[];
  question?: Question;
  receipt?: { id: string; at: number; reason: ReceiptReason; digest?: string; chainHead?: string };
  result?: { points: number; total: number };
  clockStopped?: boolean; creditedMinutes?: number;
  clockCapMinutes?: number; clockCapReached?: boolean; pendingCreditMinutes?: number;
  pauseReason?: "staff" | "phone_lost" | "rescan_required";
  reportState?: boolean;
  warnings?: { id: string; at: number; message: string }[];
};
const SAVED_NOTE_STATES = new Set(["paused", "awaiting_supervision", "reconnecting"]);
const guidance: Record<string, [string, string]> = {
  setup: ["Connect the exam app", "Keep the installed Phone-Proctor app open and allow the camera and screen permissions it asks for."],
  waiting: ["Waiting for your invigilator", "Keep this page and the Phone-Proctor app open. Your exam appears here as soon as your invigilator starts it."],
  paused: ["Your exam is paused", "The clock is stopped. Your invigilator will resume your exam."],
  reconnecting: ["Reconnecting your laptop", "Keep the Phone-Proctor app open. Time while disconnected or interrupted is added back only if your invigilator approves it, or if the outage affected the whole exam."],
  blocked: ["Your exam can't start yet", "The laptop camera isn't available or camera consent is missing. Ask your invigilator for help."],
  ended: ["Your exam has ended", "You had not started answering, so there was nothing to submit. Ask your invigilator if you think this is wrong."],
  finalizing: ["Your exam has ended", "Your saved answers are being submitted. Keep this page open — your receipt appears in a moment."],
  removed: ["You were removed from the exam", "Your invigilator removed you from this exam. Any answers you saved are being recorded; keep this page open for your receipt."],
  closing: ["Submitting your answers", "Time is up. Keep this page open — your receipt appears in a moment."],
};

export class CandidateError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly network = false, readonly retryAfterS?: number) { super(message); }
}
/** The app signed this page in (User ID and password): access problems are fixed by the app. */
let signedInPage = true;
function describe(err: unknown, context: "join" | "exam" = "exam") {
  return err instanceof CandidateError ? candidateMessage(err, context, signedInPage) : CONNECTION_LOST;
}
function askAppToSignInAgain() {
  if (signedInPage) void invoke("candidate_sign_in_again").catch(() => undefined);
}
const failureOf = (err: unknown) => err instanceof CandidateError
  ? { status: err.status, code: err.code, message: err.message, network: err.network, retryAfterS: err.retryAfterS } : { status: 0, network: true };

export type Call =
  | { op: "assessment"; number: number } | { op: "open"; number: number }
  | { op: "answer"; number: number; value: string; version?: number } | { op: "submit"; version?: number }
  | { op: "signal"; kind: string; extra?: Record<string, unknown> } | { op: "join_code"; code: string };

/** One call through Rust. Errors keep the server's status/code so the console copy applies unchanged. */
export async function request<T>(call: Call): Promise<T> {
  try {
    return await invoke<T>("candidate_call", { call });
  } catch (raw) {
    const err = asIpcError(raw);
    if (!err.status) throw new CandidateError(0, CONNECTION_LOST, "NETWORK", true);
    throw new CandidateError(err.status, err.message || "The exam service could not complete this request.", err.code, false, err.retry_after_s);
  }
}

export function Candidate() {
  const [view, setView] = React.useState<View>();
  const [booting, setBooting] = React.useState(true);
  const [code, setCode] = React.useState("");
  const [draft, setDraft] = React.useState<string | undefined>();
  const [error, setError] = React.useState("");
  const [connectionLost, setConnectionLost] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [confirm, setConfirm] = React.useState(false);
  const [now, setNow] = React.useState(Date.now());
  const [clipboard, setClipboard] = React.useState(false);
  const [dismissed, setDismissed] = React.useState<string[]>([]);
  const [resultAccess, setResultAccess] = React.useState<"open" | "closed">("open");
  const [resultWithdrawn, setResultWithdrawn] = React.useState(false);
  const current = React.useRef({ number: 0, offset: 0 });
  const pending = React.useRef(false);
  const loaded = React.useRef(false);
  const statusReads = React.useRef(new CandidateStatusReads());
  const draftTarget = React.useRef<DraftTarget>();
  const [retry, setRetry] = React.useState(0);
  const [conflict, setConflict] = React.useState(false);
  const [submitRetrying, setSubmitRetrying] = React.useState(false);
  const mounted = React.useRef(true);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const restored = React.useRef(false);
  const storage = React.useMemo(() => { try { return window.localStorage; } catch { return undefined; } }, []);

  function receive(next: View) {
    current.current.offset = next.serverTime - Date.now();
    loaded.current = !next.receipt && next.state !== "ended";
    setView(next);
    setConnectionLost(false);
  }
  async function load() {
    if (pending.current) return;
    const ticket = statusReads.current.begin();
    try {
      const next = await request<View>({ op: "assessment", number: current.current.number });
      if (!statusReads.current.isCurrent(ticket)) return;
      receive(next);
    } catch (err) {
      if (!statusReads.current.isCurrent(ticket)) return;
      if (err instanceof CandidateError && err.status === 401) {
        if (loaded.current || signedInPage) setError(describe(err));
        askAppToSignInAgain();
        setView(undefined);
        loaded.current = false;
      } else {
        setConnectionLost(true);
      }
    } finally { if (statusReads.current.isCurrent(ticket)) setBooting(false); }
  }
  /** Rust redeems the one-time handoff; an earlier session may still work if it can't. */
  async function joinThroughApp() {
    try {
      const joined = await invoke<{ signed_in: boolean; view?: View }>("candidate_join");
      signedInPage = joined.signed_in;
      if (joined.view) receive(joined.view);
      else await load();
    } catch (raw) {
      const err = asIpcError(raw);
      try { receive(await request<View>({ op: "assessment", number: current.current.number })); }
      catch {
        if (!err.status) setConnectionLost(true);
        else { setError(describe(new CandidateError(err.status, err.message, err.code))); askAppToSignInAgain(); }
      }
    } finally { setBooting(false); }
  }
  React.useEffect(() => {
    void joinThroughApp();
    const interval = window.setInterval(() => { if (loaded.current) void load(); }, 4500 + Math.random() * 1500);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { statusReads.current.invalidate(); clearInterval(interval); clearInterval(clock); };
  }, []);

  React.useEffect(() => {
    if (restored.current || !view?.sessionId || view.state !== "active" || view.receipt) return;
    restored.current = true;
    const kept = loadDraft(storage, view.sessionId);
    if (!kept || kept.number >= view.total) return;
    void (async () => {
      if (kept.number !== current.current.number) {
        const next = await request<View>({ op: "open", number: kept.number });
        current.current.number = kept.number;
        receive(next);
      }
      draftTarget.current = { number: kept.number, version: kept.version };
      setDraft(kept.value);
    })().catch(() => undefined);
  }, [view?.sessionId, view?.state]);
  React.useEffect(() => { if (view?.receipt) clearDraft(storage, view.sessionId); }, [view?.receipt, view?.sessionId]);

  const receiptId = view?.receipt?.id;
  const hasResult = !!view?.result;
  const resultShown = React.useRef(false);
  React.useEffect(() => {
    if (hasResult) { resultShown.current = true; setResultWithdrawn(false); }
    else if (resultShown.current) { resultShown.current = false; setResultWithdrawn(true); }
  }, [hasResult]);
  React.useEffect(() => {
    if (!receiptId || resultAccess === "closed") return;
    return watchReleasedResult<View>({
      read: () => request<View>({ op: "assessment", number: current.current.number }),
      failureOf: (err) => err instanceof CandidateError ? { status: err.status, network: err.network } : { status: 0, network: true },
      onView: (next) => { if (!pending.current) receive(next); },
      onClosed: () => setResultAccess("closed"),
    });
  }, [receiptId, resultAccess]);

  function report(kind: ExamPageSignal, extra: SignalExtra = {}) {
    if (view?.state !== "active") return;
    void request({ op: "signal", kind, extra: { ...extra, sent_at: Date.now() } }).catch(() => undefined);
  }
  React.useEffect(() => {
    // Paste is blocked by the app (Rust and the page guard); the page says so and reports it.
    const blocked = () => { setClipboard(true); report("clipboard_blocked"); };
    document.addEventListener("phone-proctor-clipboard-blocked", blocked);
    return () => document.removeEventListener("phone-proctor-clipboard-blocked", blocked);
  }, [view?.state]);
  React.useEffect(() => {
    void invoke("exam_policy", { active: view?.state === "active", restrictClipboard: view?.restrictClipboard === true }).catch(() => undefined);
  }, [view?.state, view?.restrictClipboard]);
  React.useEffect(() => {
    if (view?.state !== "active" || !view?.reportState) return;
    report("state", { state: { visible: !document.hidden, focused: document.hasFocus(), fullscreen: !!document.fullscreenElement } });
  }, [view?.state, view?.reportState, view?.serverTime]);
  React.useEffect(() => {
    if (view?.state !== "active") return;
    report("state", { state: { visible: !document.hidden, focused: document.hasFocus(), fullscreen: !!document.fullscreenElement } });
    const focus = watchWindowFocus(window, report);
    const away = reportPageAway(focus, report);
    const hidden = () => away.visibility(document.hidden, Date.now());
    const fullscreen = () => away.fullscreen(!!document.fullscreenElement, Date.now());
    document.addEventListener("visibilitychange", hidden);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      document.removeEventListener("fullscreenchange", fullscreen);
      focus();
    };
  }, [view?.state]);
  React.useEffect(() => {
    if (view?.state !== "active" || !view.restrictClipboard || !view.question) return;
    const blockQuestionCopy = (event: ClipboardEvent) => {
      const selection = document.getSelection();
      if (event.target instanceof HTMLTextAreaElement) return;
      if (!selection?.rangeCount || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      const fields = document.querySelectorAll("[data-assessment-copy]");
      if (!Array.from(fields).some((field) => range.intersectsNode(field))) return;
      event.preventDefault();
      setClipboard(true);
      report("clipboard_blocked");
    };
    document.addEventListener("copy", blockQuestionCopy);
    document.addEventListener("cut", blockQuestionCopy);
    return () => {
      document.removeEventListener("copy", blockQuestionCopy);
      document.removeEventListener("cut", blockQuestionCopy);
    };
  }, [view?.state, view?.restrictClipboard, view?.question?.number]);

  async function act(work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    statusReads.current.invalidate();
    setBusy(true);
    setError("");
    try { await work(); }
    catch (err) {
      if (!(err instanceof CandidateError) || err.network) setConnectionLost(true);
      else setError(describe(err, view ? "exam" : "join"));
    } finally { pending.current = false; setBusy(false); }
  }
  async function join(event: React.FormEvent) {
    event.preventDefault();
    await act(async () => {
      receive(await request<View>({ op: "join_code", code: code.trim().toLowerCase() }));
      setCode("");
      setDraft(undefined);
    });
  }
  async function autosave() {
    if (pending.current || draft === undefined) return;
    pending.current = true;
    statusReads.current.invalidate();
    setBusy(true);
    let outcome: ReturnType<typeof classifySaveFailure> | undefined;
    try {
      await save();
      setRetry(0);
      setConflict(false);
    } catch (err) {
      outcome = classifySaveFailure(failureOf(err));
      if (outcome === "retry") {
        setRetry((count) => count + 1);
        if (!(err instanceof CandidateError) || err.network) setConnectionLost(true);
      } else if (outcome === "stop") setError(describe(err));
    } finally { pending.current = false; setBusy(false); }
    if (outcome === "conflict") { setConflict(true); setRetry(0); await load(); }
    if (outcome === "paused") { setRetry(0); await load(); }
  }
  React.useEffect(() => {
    if (draft === undefined || busy || error || !view?.question || view.state !== "active") return;
    if (draftTarget.current && draftTarget.current.number === view.question.number && draftTarget.current.version !== view.version) return;
    const timer = window.setTimeout(() => { void autosave(); }, retry ? saveRetryDelay(retry - 1) : 800);
    return () => clearTimeout(timer);
  }, [draft, busy, error, view?.state, view?.question?.number, view?.version, retry]);

  async function save(): Promise<View | undefined> {
    if (draft === undefined) return view;
    const target = draftTarget.current ?? { number: current.current.number, version: view?.version };
    const next = await request<View>({ op: "answer", number: target.number, value: draft, version: target.version });
    receive(next);
    setDraft(undefined);
    draftTarget.current = undefined;
    clearDraft(storage, next.sessionId ?? view?.sessionId);
    setRetry(0);
    setConflict(false);
    return next;
  }
  function changeQuestion(number: number) {
    void act(async () => {
      await save();
      const next = await request<View>({ op: "open", number });
      current.current.number = number;
      receive(next);
    });
  }
  function finish() {
    void act(async () => {
      const saved = await save();
      try {
        const { receipt } = await submitWithRetry({
          send: () => request<{ receipt: View["receipt"] }>({ op: "submit", version: saved?.version }),
          failureOf, onRetry: () => setSubmitRetrying(true), stopped: () => !mounted.current,
        });
        if (saved) receive({ ...saved, serverTime: Date.now() + current.current.offset, state: "submitted", question: undefined, receipt });
        setConfirm(false);
      } finally { setSubmitRetrying(false); }
    });
  }
  const clockNow = view?.clockStopped ? view.serverTime - current.current.offset : now;
  const remaining = view?.deadline === undefined ? undefined : Math.max(0, Math.ceil((view.deadline - clockNow - current.current.offset) / 1000));
  React.useEffect(() => {
    if (!shouldFlushDraft({ hasDraft: draft !== undefined, busy, connectionLost: false, error: !!error, receipt: !!view?.receipt, state: view?.state, remaining })) return;
    void autosave();
  }, [draft, busy, error, view?.state, view?.receipt, remaining === 0]);
  const warnings = (view?.warnings || []).filter((w) => !dismissed.includes(w.id));
  const time = remaining === undefined ? "" : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
  const q = view?.question;
  const plugin = q ? pluginFor(q.type) : undefined;
  const writable = view?.state === "active" && remaining !== 0;
  const message = view && (view.state === "paused" ? pausedMessage(view)
    : view.state === "awaiting_supervision" ? supervisionMessage({ ...view, started: view.deadline !== undefined })
    : guidance[view.state]);
  const done = view?.receipt && receiptMessage(view.receipt.reason, view.completed.length, view.total);
  function editAnswer(value: string) {
    if (draft === undefined) draftTarget.current = { number: current.current.number, version: view?.version };
    setDraft(value);
    storeDraft(storage, view?.sessionId, { number: draftTarget.current!.number, version: draftTarget.current!.version, value });
  }
  const codeForm = <form className={signedInPage ? undefined : "candidate-card"} onSubmit={join}><label htmlFor="candidate-code">Candidate code</label>
    <input id="candidate-code" value={code} type="password" autoComplete="off" onChange={(event) => setCode(event.target.value)} required maxLength={64}/>
    <button className="button-primary" disabled={busy || !code.trim()}>{busy ? "Joining…" : "Join exam"}</button>
  </form>;
  return <div className="candidate-shell">
    <header className="candidate-header"><span><span className="brand-mark"><Icon name="shield" size={16}/></span><b>Phone-Proctor</b></span>{view && time && !view.receipt && <span className="candidate-clock" role="timer" aria-label="Time remaining">{view.clockStopped ? `Clock paused at ${time}` : `${time} left`}</span>}</header>
    {view && !view.receipt && view.state !== "ended" && <ScreenCodeBadge/>}
    <main className="candidate-main" id="main-content">
      {booting ? <p role="status" className="candidate-status">Checking your exam access…</p> : !view ? <>
        {signedInPage ? <section className="candidate-intro"><h1>Connecting your exam</h1><p>You signed in in the Phone-Proctor app. Your exam opens here by itself.</p></section>
          : <section className="candidate-intro"><h1>Join your exam</h1><p>Enter the candidate code your invigilator gave you.</p></section>}
        {signedInPage ? <details className="candidate-card candidate-code-other"><summary>Have a candidate code?</summary>{codeForm}</details> : codeForm}
      </> : <>
        {warnings.map((w) => <div key={w.id} className="notice notice-warning" role="alert"><span><strong>Message from your invigilator</strong> · {new Date(w.at).toLocaleTimeString()}<br/>{w.message}</span><button onClick={() => setDismissed((list) => [...list, w.id])}>I understand</button></div>)}
        <section className="candidate-intro"><h1>{view.title}</h1>
          {view.instructions && view.state !== "submitted" && <p className="candidate-instructions">{view.instructions}</p>}</section>
        {(time && !view.receipt) && <div className="candidate-meter"><span>{view.completed.length} of {plural(view.total, "question")} answered</span>
          {writable && <span className="candidate-observation"><Icon name="shield" size={14}/> Your laptop is being observed</span>}
          {!!view.creditedMinutes && <span>{plural(view.creditedMinutes, "minute")} added back for interruptions</span>}
          {!!view.pendingCreditMinutes && <span>{plural(view.pendingCreditMinutes, "minute")} offline or interrupted, added back only if your invigilator approves</span>}</div>}
        {connectionLost && !view.receipt && <div className="notice notice-warning" role="status"><span>{draft !== undefined ? "Connection lost — your last change isn't saved yet; retrying…" : view.completed.length ? CONNECTION_LOST : CONNECTION_LOST_NOTHING_SAVED}</span><button onClick={() => void load()}>Reconnect now</button></div>}
        {view.receipt && done ? <section className="candidate-card candidate-done"><span className="candidate-done-icon"><Icon name="check" size={22}/></span><h2>{done[0]}</h2>
          <p>{done[1]}</p>
          <p className="candidate-reference">Reference <code title={view.receipt.id}>{shortReference(view.receipt.id)}</code> · {new Date(view.receipt.at).toLocaleString()}</p>
          {view.receipt.digest && <ReceiptDigest digest={view.receipt.digest}/>}
          {view.result ? <p role="status"><strong>Your result: {Math.round(view.result.points * 100) / 100} / {Math.round(view.result.total * 100) / 100}</strong></p>
            : resultWithdrawn && resultAccess !== "closed" ? <p className="field-help" role="status">Your result has been withdrawn for review. If you keep this page open, the result appears here again once it is released.</p>
            : resultAccess === "closed" ? <p className="field-help" role="status">This page has stopped checking for your result. Your exam organiser will tell you how to see it.</p>
            : <p className="field-help" role="status">If you keep this page open, your result appears here once it is released.</p>}
          <p className="field-help">You can close this page.</p></section>
          : message ? <section className="candidate-card"><h2>{message[0]}</h2><p>{SAVED_NOTE_STATES.has(view.state) ? `${savedNote(draft !== undefined, view.completed.length)} ${message[1]}` : message[1]}</p>
            <p>Time allowed: {plural(view.durationMinutes, "minute")}. During the exam, this page lets your invigilator know when it is hidden, leaves full screen or another window has the focus, including short switches that add up.</p>
            {view.sessionId && <p className="candidate-reference">Reference for your invigilator: <code title={view.sessionId}>{shortReference(view.sessionId)}</code></p>}
            <button onClick={() => void load()}>Check again</button></section>
            : q && writable ? <section className="candidate-card" data-question-type={q.type}>
              <div className="candidate-question-head"><span>Question {q.number + 1} of {view.total}</span></div>
              <h2 data-assessment-copy>{q.prompt}</h2>
              {plugin ? <plugin.Render question={q} value={draft ?? q.answer} disabled={busy} onChange={editAnswer} seed={view.sessionId ?? ""}/>
                : <p className="notice notice-warning" role="alert"><span>This question type can't be shown by this version of the app. Tell your invigilator.</span></p>}
              <div className="candidate-question-head"><span role="status" className="candidate-save-state">{(() => {
                const label = saveLabel({ saving: busy && draft !== undefined, hasDraft: draft !== undefined, retrying: retry > 0, conflict, answered: !!q.answer });
                return label === "Saved" ? <><Icon name="check" size={14}/> Saved</> : label;
              })()}</span>
              {q.answer && (q.type === "choice" || q.type === "multi_choice") && <button disabled={busy} onClick={() => editAnswer("")}>Clear answer</button>}</div>
              {draft !== undefined && draftTarget.current?.number === q.number && draftTarget.current.version !== view.version && <div className="notice notice-warning" role="alert"><span>A newer answer to this question was saved from another window.</span><button onClick={() => { setError(""); setDraft(undefined); draftTarget.current = undefined; setConflict(false); clearDraft(storage, view.sessionId); }}>Use saved answer</button><button onClick={() => { draftTarget.current = { number: q.number, version: view.version }; setError(""); setConflict(false); storeDraft(storage, view.sessionId, { number: q.number, version: view.version, value: draft }); }}>Keep this answer</button></div>}
              <div className="candidate-buttons"><button disabled={busy || q.number === 0} onClick={() => changeQuestion(q.number - 1)}>Previous</button>
                <button disabled={busy || draft === undefined} onClick={() => void act(async () => { await save(); })}>Save answer</button>
                <button className="button-primary" disabled={busy || q.number + 1 >= view.total} onClick={() => changeQuestion(q.number + 1)}>Next question</button></div>
              {clipboard && <p className="field-help" role="status">Copying question text isn't allowed in this exam.</p>}
            </section> : !connectionLost && <p role="status" className="candidate-status">Checking your exam status…</p>}
        {!view.receipt && view.deadline && <div className="candidate-buttons candidate-submit"><button disabled={busy || connectionLost || (!writable && draft !== undefined)} onClick={() => setConfirm(true)}>Submit exam</button></div>}
      </>}
      {error && <div className="notice notice-warning" role="alert"><span>{error}</span>{view && <button onClick={() => { setError(""); void load(); }}>Try again</button>}</div>}
      {!view && connectionLost && <div className="notice notice-warning" role="alert"><span>Can't reach the exam service. Check your internet connection.</span><button onClick={() => void load()}>Try again</button></div>}
      {confirm && <ConfirmDialog title="Submit your exam?" description={`You have answered ${view?.completed.length ?? 0} of ${plural(view?.total ?? 0, "question")}. After submitting you can't change your answers.`} confirmLabel="Submit exam" busyLabel="Submitting…" busy={busy} onCancel={() => setConfirm(false)} onConfirm={finish}>
        {submitRetrying && <p className="field-help" role="status">{SUBMITTING_SLOWLY}</p>}</ConfirmDialog>}
    </main>
  </div>;
}

/** The signed receipt; copying goes through the app (the page has no clipboard access). */
function ReceiptDigest({ digest }: { digest: string }) {
  const [copied, setCopied] = React.useState<"" | "done" | "failed">("");
  async function copy() {
    try { await invoke("copy_receipt", { digest }); setCopied("done"); } catch { setCopied("failed"); }
  }
  return <div className="candidate-receipt">
    <p className="candidate-receipt-title">Receipt</p>
    <div className="receipt-digest"><code aria-label={`Receipt ${shortDigest(digest).split(" ").join(", ")}`} title={digest}>{shortDigest(digest)}</code>
      <button className="button-small" onClick={() => void copy()}>{copied === "done" ? "Copied" : "Copy receipt"}</button></div>
    <p className="field-help">This receipt proves exactly which answers were submitted. Keep a copy in case you need to ask about your result.</p>
    {copied === "failed" && <p className="field-help" role="status">Copying isn't available here. Write down the receipt shown above.</p>}
  </div>;
}
