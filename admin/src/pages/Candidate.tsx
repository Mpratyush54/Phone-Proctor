import React from "react";
import { ConfirmDialog, Icon } from "../components/ui";
import { ScreenCodeBadge } from "../components/ScreenCode";
import { CandidateStatusReads, shouldFlushDraft, watchReleasedResult, type DraftTarget } from "../candidate-status";
import { candidateMessage, CONNECTION_LOST, CONNECTION_LOST_NOTHING_SAVED, readHandoff, SIGN_IN_AGAIN_SIGNAL } from "../candidate-errors";
import { pausedMessage, receiptMessage, supervisionMessage, type ReceiptReason } from "../candidate-copy";
import { plural, shortDigest, shortReference } from "../labels";
import { classifySaveFailure, clearDraft, loadDraft, saveLabel, saveRetryDelay, savedNote, storeDraft } from "../autosave";
import { submitWithRetry, SUBMITTING_SLOWLY } from "../submit-retry";
import { reportPageAway, watchWindowFocus, type ExamPageSignal, type SignalExtra } from "../window-focus";
import { QuestionRenderer, type QuestionView } from "../questions";
import "./candidate.css";

/** Local draft copies are strings: a v2 answer (an object) is kept as JSON behind this marker. */
const JSON_DRAFT = "\u0000json:";
const encodeDraft = (value: unknown) => typeof value === "string" ? value : JSON_DRAFT + JSON.stringify(value);
const decodeDraft = (value: string): unknown => value.startsWith(JSON_DRAFT) ? JSON.parse(value.slice(JSON_DRAFT.length)) : value;

type View = {
  title: string; instructions: string; durationMinutes: number; state: string; sessionId?: string;
  serverTime: number; deadline?: number; version?: number; csrf?: string; restrictClipboard: boolean;
  total: number; completed: number[];
  /** v1 papers: choice/written with string answers. v2 papers (schemaVersion 2): question-view.schema.json. */
  question?: QuestionView;
  /** schemaVersion 2 papers: sections, the current one, and whether its time just ran out. */
  schemaVersion?: 2; section?: number; sectionClosing?: boolean;
  sections?: { index: number; title: string; start: number; count: number; status: "not_started" | "current" | "open" | "closing" | "closed";
    timeLimitMinutes?: number; noGoingBack?: boolean; instructions?: string; deadline?: number }[];
  receipt?: { id: string; at: number; reason: ReceiptReason; digest?: string; chainHead?: string };
  /** Present only after staff release results, and only for this candidate (#88). */
  result?: { points: number; total: number };
  clockStopped?: boolean; creditedMinutes?: number;
  /** The limit on time added back, whether a hold has reached it, and offline time awaiting approval (#118). */
  clockCapMinutes?: number; clockCapReached?: boolean; pendingCreditMinutes?: number;
  pauseReason?: "staff" | "phone_lost" | "rescan_required";
  /** The server waits for this page to say where it stands (#139 G4): it reports on this poll. */
  reportState?: boolean;
  warnings?: { id: string; at: number; message: string }[];
};
/** States in which answers exist but cannot be edited right now: their copy says whether everything is saved. */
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

class CandidateError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly network = false, readonly retryAfterS?: number) { super(message); }
}
/**
 * Set when the installed app opened this page after the candidate signed in with User ID and
 * password (it passes a one-time handoff in the address): access problems are then fixed by the
 * app, never by asking for a candidate code.
 */
let signedInPage = false;
function describe(err: unknown, context: "join" | "exam" = "exam") {
  return err instanceof CandidateError ? candidateMessage(err, context, signedInPage) : CONNECTION_LOST;
}
/** Ask the app to renew this page's sign-in (agent/desktop_client.py listens for it). */
function askAppToSignInAgain() {
  if (signedInPage) console.info(SIGN_IN_AGAIN_SIGNAL);
}
const failureOf = (err: unknown) => err instanceof CandidateError
  ? { status: err.status, code: err.code, message: err.message, network: err.network, retryAfterS: err.retryAfterS } : { status: 0, network: true };
/**
 * A submit may wait in the server's write queue up to SUBMIT_QUEUE_MAX_WAIT_MS (20 s, #154), longer
 * than other writes: the page waits for it rather than giving up at the usual 8 s.
 */
const SUBMIT_TIMEOUT_MS = 30_000;
async function request<T>(route: string, method = "GET", body?: unknown, csrf = "", timeoutMs = 8_000): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/api/v1/candidate/" + route, {
      method, credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", "x-candidate-csrf": csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch { throw new CandidateError(0, CONNECTION_LOST, "NETWORK", true); }
  const result = response.status === 204 ? null : await response.json().catch(() => null);
  const retryAfter = Number(response.headers.get("retry-after"));
  if (!response.ok) throw new CandidateError(response.status, result?.error || "The exam service could not complete this request.", result?.code, false,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
  return result as T;
}

export function Candidate() {
  const [view, setView] = React.useState<View>();
  const [booting, setBooting] = React.useState(true);
  const [code, setCode] = React.useState("");
  const [draft, setDraftState] = React.useState<unknown>();
  /** The latest draft, for a save that returns while the candidate kept typing (it must not drop the newer text). */
  const draftRef = React.useRef<unknown>();
  const setDraft = (value: unknown) => { draftRef.current = value; setDraftState(value); };
  const [leaveSection, setLeaveSection] = React.useState<number | undefined>();
  const [error, setError] = React.useState("");
  const [connectionLost, setConnectionLost] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [confirm, setConfirm] = React.useState(false);
  const [now, setNow] = React.useState(Date.now());
  const [clipboard, setClipboard] = React.useState(false);
  const [dismissed, setDismissed] = React.useState<string[]>([]);
  /** After submission: `closed` once the candidate's access has ended, so the page stops checking for a result. */
  const [resultAccess, setResultAccess] = React.useState<"open" | "closed">("open");
  /** A result shown on this page was later withdrawn: staff reopened it for review (#121). */
  const [resultWithdrawn, setResultWithdrawn] = React.useState(false);
  const current = React.useRef({ number: 0, csrf: "", offset: 0 });
  const pending = React.useRef(false);
  const loaded = React.useRef(false);
  const statusReads = React.useRef(new CandidateStatusReads());
  /** Question and version the pending draft belongs to; survives responses (like `closing`) that omit the question. */
  const draftTarget = React.useRef<DraftTarget>();
  /** Autosave retries after transient failures (0: none pending); `conflict` while the candidate must choose. */
  const [retry, setRetry] = React.useState(0);
  const [conflict, setConflict] = React.useState(false);
  /** A submit refused under load is being retried (#154): the dialog says so calmly. */
  const [submitRetrying, setSubmitRetrying] = React.useState(false);
  const mounted = React.useRef(true);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const restored = React.useRef(false);
  const storage = React.useMemo(() => { try { return window.localStorage; } catch { return undefined; } }, []);

  function receive(next: View) {
    if (next.csrf) current.current.csrf = next.csrf;
    // The server may serve another question than asked (a v2 section moved on by itself): follow it.
    if (next.question && draftRef.current === undefined) current.current.number = next.question.number;
    current.current.offset = next.serverTime - Date.now();
    loaded.current = !next.receipt && next.state !== "ended";
    setView(next);
    setConnectionLost(false);
  }
  async function load() {
    if (pending.current) return;
    const ticket = statusReads.current.begin();
    try {
      const next = await request<View>("assessment?number=" + current.current.number);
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
  /** Redeem the app's one-time sign-in handoff; an earlier access cookie may still work if it can't be used. */
  async function joinWithHandoff(handoff: string) {
    try {
      receive(await request<View>("join", "POST", { handoff }));
    } catch (err) {
      try { receive(await request<View>("assessment?number=" + current.current.number)); }
      catch {
        if (err instanceof CandidateError && err.network) setConnectionLost(true);
        else { setError(describe(err)); askAppToSignInAgain(); }
      }
    } finally { setBooting(false); }
  }
  React.useEffect(() => {
    const handoff = readHandoff(window.location.hash);
    if (handoff) {
      signedInPage = true;
      // The handoff works once: keep it out of the address (and history) as soon as it is read.
      try { window.history.replaceState(null, "", window.location.pathname + window.location.search); } catch { /* ignore */ }
    }
    void (handoff ? joinWithHandoff(handoff) : load());
    const interval = window.setInterval(() => { if (loaded.current) void load(); }, 4500 + Math.random() * 1500);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { statusReads.current.invalidate(); clearInterval(interval); clearInterval(clock); };
  }, []);

  // A draft typed before a reload (or a crash) is restored for the same attempt and saved again.
  React.useEffect(() => {
    if (restored.current || !view?.sessionId || view.state !== "active" || view.receipt) return;
    restored.current = true;
    const kept = loadDraft(storage, view.sessionId);
    if (!kept || kept.number >= view.total) return;
    void (async () => {
      if (kept.number !== current.current.number) {
        const next = await request<View>("open", "POST", { number: kept.number }, current.current.csrf);
        current.current.number = kept.number;
        receive(next);
      }
      draftTarget.current = { number: kept.number, version: kept.version };
      setDraft(decodeDraft(kept.value));
    })().catch(() => undefined);
  }, [view?.sessionId, view?.state]);
  React.useEffect(() => { if (view?.receipt) clearDraft(storage, view.sessionId); }, [view?.receipt, view?.sessionId]);

  // After submission the regular status poll stops; check for a released result with backoff instead (#113).
  // A shown result is still checked every 5 minutes, so one that staff reopen is withdrawn here (#121).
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
      read: () => request<View>("assessment?number=" + current.current.number),
      failureOf: (err) => err instanceof CandidateError ? { status: err.status, network: err.network } : { status: 0, network: true },
      onView: (next) => { if (!pending.current) receive(next); },
      onClosed: () => setResultAccess("closed"),
    });
  }, [receiptId, resultAccess]);

  function report(kind: ExamPageSignal, extra: SignalExtra = {}) {
    if (!current.current.csrf || view?.state !== "active") return;
    // sent_at with occurred_at lets the server date the event on this page's own clock difference (#136).
    void request("signal", "POST", { kind, ...extra, sent_at: Date.now() }, current.current.csrf).catch(() => undefined);
  }
  React.useEffect(() => {
    // The packaged desktop page uses the same candidate signal/CSRF path.
    const blocked = () => { setClipboard(true); report("clipboard_blocked"); };
    document.addEventListener("phone-proctor-clipboard-blocked", blocked);
    return () => document.removeEventListener("phone-proctor-clipboard-blocked", blocked);
  }, [view?.state]);
  React.useEffect(() => {
    document.dispatchEvent(new CustomEvent("phone-proctor-policy", {
      detail: { active: view?.state === "active", restrictClipboard: view?.restrictClipboard === true },
    }));
  }, [view?.state, view?.restrictClipboard]);
  React.useEffect(() => {
    // The server has not heard from this page since the exam became live again (#139 G4), for example a
    // pause shorter than a poll: say where the page stands, or a leave is assumed after a short wait.
    if (view?.state !== "active" || !view?.reportState) return;
    report("state", { state: { visible: !document.hidden, focused: document.hasFocus(), fullscreen: !!document.fullscreenElement } });
  }, [view?.state, view?.reportState, view?.serverTime]);
  React.useEffect(() => {
    if (view?.state !== "active") return;
    // Active again (the exam started or resumed): nothing listened while it was not, so say where the page
    // stands now. The server ends a leave reported before the pause, or starts one (#135).
    report("state", { state: { visible: !document.hidden, focused: document.hasFocus(), fullscreen: !!document.fullscreenElement } });
    // Another window in front without hiding the page or leaving full screen (an always-on-top window, #133):
    // reported after a short grace so the page's own pickers and dialogs do not count; shorter switches are
    // sent in batches and count once they add up (#136).
    const focus = watchWindowFocus(window, report);
    // Returning is reported too, so a brief glance away ends within the server's grace period. Going away
    // sends the brief glances still waiting first (#137).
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
  React.useEffect(() => {
    if (draft === undefined || view?.receipt) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft, view?.receipt]);

  async function act(work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    statusReads.current.invalidate();
    setBusy(true);
    setError("");
    try { await work(); }
    catch (err) {
      // Network failures reconnect on their own: polling continues and autosave resumes once a response arrives.
      if (!(err instanceof CandidateError) || err.network) setConnectionLost(true);
      else setError(describe(err, view ? "exam" : "join"));
    } finally { pending.current = false; setBusy(false); }
  }
  async function join(event: React.FormEvent) {
    event.preventDefault();
    await act(async () => {
      receive(await request<View>("join", "POST", { code: code.trim().toLowerCase() }));
      setCode("");
      setDraft(undefined);
    });
  }
  /**
   * Autosave: 800 ms after the last change, then with backoff after transient failures (network,
   * 5xx, a busy queue). A version conflict shows the conflict choice; a pause keeps the draft
   * until editing resumes. Only access or validation problems stop and ask the candidate.
   */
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
    // Refresh the view so the conflict choice (newer version) or the paused state is shown.
    if (outcome === "conflict") { setConflict(true); setRetry(0); await load(); }
    if (outcome === "paused") { setRetry(0); await load(); }
  }
  React.useEffect(() => {
    if (draft === undefined || busy || error || !view?.question || view.state !== "active") return;
    // Waiting for the candidate to choose between this draft and a newer saved answer.
    if (draftTarget.current && draftTarget.current.number === view.question.number && draftTarget.current.version !== view.version) return;
    const timer = window.setTimeout(() => { void autosave(); }, retry ? saveRetryDelay(retry - 1) : 800);
    return () => clearTimeout(timer);
  }, [draft, busy, error, view?.state, view?.question?.number, view?.version, retry]);

  async function save(): Promise<View | undefined> {
    if (draft === undefined) return view;
    const target = draftTarget.current ?? { number: current.current.number, version: view?.version };
    const sent = draftRef.current;
    const next = await request<View>("answer", "PATCH", { number: target.number, value: sent, version: target.version }, current.current.csrf);
    if (draftRef.current !== sent) {
      // Typed while the save was in flight: keep the newer draft, aimed at the new version.
      draftTarget.current = { number: target.number, version: next.version };
      receive(next);
      return next;
    }
    setDraft(undefined);
    receive(next);
    draftTarget.current = undefined;
    clearDraft(storage, next.sessionId ?? view?.sessionId);
    setRetry(0);
    setConflict(false);
    return next;
  }
  function changeQuestion(number: number) {
    void act(async () => {
      await save();
      // Opening a question is a write, so the furthest question reached is durable (#121 J3).
      const next = await request<View>("open", "POST", { number }, current.current.csrf);
      current.current.number = number;
      receive(next);
    });
  }
  /**
   * Submit, retried by itself after 503 OVERLOADED (Retry-After) or a network failure (#154): an
   * end-of-exam burst can refuse it for a while. Only the submit is repeated, with the version the
   * save returned; the server returns the same receipt to a repeated submit. The dialog stays on a
   * calm "Submitting…" meanwhile; the busy lock (act) keeps a second submit from starting.
   */
  function finish() {
    void act(async () => {
      const saved = await save();
      try {
        const { receipt } = await submitWithRetry({
          send: () => request<{ receipt: View["receipt"] }>("submit", "POST", { version: saved?.version }, current.current.csrf, SUBMIT_TIMEOUT_MS),
          failureOf, onRetry: () => setSubmitRetrying(true), stopped: () => !mounted.current,
        });
        if (saved) receive({ ...saved, serverTime: Date.now() + current.current.offset, state: "submitted", question: undefined, receipt });
        setConfirm(false);
      } finally { setSubmitRetrying(false); }
    });
  }
  // While the clock is stopped, show the time left at the last server update instead of counting down.
  const clockNow = view?.clockStopped ? view.serverTime - current.current.offset : now;
  const remaining = view?.deadline === undefined ? undefined : Math.max(0, Math.ceil((view.deadline - clockNow - current.current.offset) / 1000));
  // A draft waiting on autosave when time runs out is sent at once, even while retrying after a lost
  // connection (the retry backoff is skipped); the server accepts it for a few seconds.
  React.useEffect(() => {
    if (!shouldFlushDraft({ hasDraft: draft !== undefined, busy, connectionLost: false, error: !!error, receipt: !!view?.receipt, state: view?.state, remaining })) return;
    void autosave();
  }, [draft, busy, error, view?.state, view?.receipt, remaining === 0]);
  const warnings = (view?.warnings || []).filter((w) => !dismissed.includes(w.id));
  const time = remaining === undefined ? "" : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
  const q = view?.question;
  // Typing continues while the connection is down: the draft is kept on this laptop and autosave retries.
  const writable = view?.state === "active" && remaining !== 0;
  const message = view && (view.state === "paused" ? pausedMessage(view)
    : view.state === "awaiting_supervision" ? supervisionMessage({ ...view, started: view.deadline !== undefined })
    : guidance[view.state]);
  const done = view?.receipt && receiptMessage(view.receipt.reason, view.completed.length, view.total);
  function editAnswer(value: unknown) {
    if (draft === undefined) draftTarget.current = { number: current.current.number, version: view?.version };
    // v2 answers clear with null (v1 with "").
    setDraft(value === null && view?.schemaVersion !== 2 ? "" : value);
    // Kept on this laptop until the server confirms it, so a reload or crash does not lose it.
    storeDraft(storage, view?.sessionId, { number: draftTarget.current!.number, version: draftTarget.current!.version, value: encodeDraft(value) });
  }
  /** v2: move to another section (saving first). Leaving a no-going-back section asks first. */
  function changeSection(index: number) {
    void act(async () => {
      const saved = await save();
      const next = await request<View>("section", "POST", { index, version: saved?.version }, current.current.csrf);
      current.current.number = next.question?.number ?? current.current.number;
      receive(next);
      setLeaveSection(undefined);
    });
  }
  const codeActions = (number: number) => ({
    run: (answer: unknown, stdin?: string) => request<never>("run", "POST", { number, answer, ...(stdin !== undefined ? { stdin } : {}) }, current.current.csrf, 90_000),
    terminal: () => request<{ url: string }>("terminal", "POST", { number }, current.current.csrf),
  });
  const sectionNow = view?.sections?.find((s) => s.index === view.section);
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
        {sectionNow && !view.receipt && <section className="candidate-card candidate-section" aria-label="Current section">
          <strong>{sectionNow.title || `Section ${sectionNow.index + 1}`}</strong>
          {sectionNow.deadline !== undefined && <span className="candidate-clock" role="timer"> · section time left {(() => {
            const left = Math.max(0, Math.ceil((sectionNow.deadline - now - current.current.offset) / 1000));
            return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
          })()}</span>}
          {sectionNow.noGoingBack && <span className="field-help"> · You can't come back to this section after you leave it.</span>}
          {sectionNow.instructions && <p className="candidate-instructions">{sectionNow.instructions}</p>}
          {view.sectionClosing && <p role="status">This section's time is up. Your saved answers are kept; the next section opens in a moment.</p>}
        </section>}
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
            : q && writable ? <section className="candidate-card">
              <div className="candidate-question-head"><span>Question {q.number + 1} of {view.total}</span>
                {document.fullscreenEnabled && <button className="button-small" onClick={() => void document.documentElement.requestFullscreen().catch(() => setError("Full screen isn't available in this browser."))}>Full screen</button>}</div>
              {view.schemaVersion === 2
                // Every v2 question type renders through admin/src/questions (the desktop renderer ports these).
                ? <QuestionRenderer question={q} value={draft !== undefined ? draft : q.answer} disabled={!writable} onChange={editAnswer}
                  actions={q.type === "coding" || q.type === "sql" ? codeActions(q.number) : undefined}/>
                : <><h2 data-assessment-copy>{q.prompt}</h2>
                {q.type === "choice" ? <fieldset className="candidate-options"><legend className="candidate-sr">Choose one answer</legend>
                  {q.options?.map((option) => <label key={option.id}><input type="radio" name="choice" disabled={busy} checked={((draft as string | undefined) ?? q.answer) === option.id} onChange={() => editAnswer(option.id)}/><span data-assessment-copy>{option.text}</span></label>)}</fieldset>
                  : <label>Your answer<textarea value={(draft as string | undefined) ?? (q.answer as string)} disabled={busy} maxLength={8000} rows={7} onChange={(event) => editAnswer(event.target.value)}/></label>}</>}
              <div className="candidate-question-head"><span role="status" className="candidate-save-state">{(() => {
                const label = saveLabel({ saving: busy && draft !== undefined, hasDraft: draft !== undefined, retrying: retry > 0, conflict, answered: !!q.answer });
                return label === "Saved" ? <><Icon name="check" size={14}/> Saved</> : label;
              })()}</span>
              {!!q.answer && q.type === "choice" && <button disabled={busy} onClick={() => editAnswer("")}>Clear answer</button>}</div>
              {draft !== undefined && draftTarget.current?.number === q.number && draftTarget.current.version !== view.version && <div className="notice notice-warning" role="alert"><span>A newer answer to this question was saved from another window.</span><button onClick={() => { setError(""); setDraft(undefined); draftTarget.current = undefined; setConflict(false); clearDraft(storage, view.sessionId); }}>Use saved answer</button><button onClick={() => { draftTarget.current = { number: q.number, version: view.version }; setError(""); setConflict(false); storeDraft(storage, view.sessionId, { number: q.number, version: view.version, value: encodeDraft(draft) }); }}>Keep this answer</button></div>}
              <div className="candidate-buttons"><button disabled={busy || q.number === (sectionNow?.start ?? 0)} onClick={() => changeQuestion(q.number - 1)}>Previous</button>
                <button disabled={busy || draft === undefined} onClick={() => void act(async () => { await save(); })}>Save answer</button>
                {sectionNow && q.number + 1 >= sectionNow.start + sectionNow.count
                  ? view.sections!.some((s) => s.index > sectionNow.index) && <button className="button-primary" disabled={busy}
                    onClick={() => sectionNow.noGoingBack ? setLeaveSection(sectionNow.index + 1) : changeSection(sectionNow.index + 1)}>{sectionNow.noGoingBack ? "Submit section" : "Next section"}</button>
                  : <button className="button-primary" disabled={busy || q.number + 1 >= view.total} onClick={() => changeQuestion(q.number + 1)}>Next question</button>}</div>
              {view.sections && <nav className="candidate-sections" aria-label="Sections">{view.sections.map((s) => <button key={s.index} className={s.index === view.section ? "tab active" : "tab"}
                disabled={busy || s.index === view.section || s.status === "closed" || s.status === "closing" || (s.status === "not_started" && s.index !== view.section! + 1)}
                onClick={() => s.status === "not_started" && sectionNow?.noGoingBack ? setLeaveSection(s.index) : changeSection(s.index)}>
                {s.title || `Section ${s.index + 1}`}{s.status === "closed" ? " (done)" : ""}{s.noGoingBack ? " · no going back" : ""}</button>)}</nav>}
              {clipboard && <p className="field-help" role="status">Copying question text isn't allowed in this exam.</p>}
            </section> : !connectionLost && <p role="status" className="candidate-status">Checking your exam status…</p>}
        {!view.receipt && view.deadline && <div className="candidate-buttons candidate-submit"><button disabled={busy || connectionLost || (!writable && draft !== undefined)} onClick={() => setConfirm(true)}>Submit exam</button></div>}
      </>}
      {error && <div className="notice notice-warning" role="alert"><span>{error}</span>{view && <button onClick={() => { setError(""); void load(); }}>Try again</button>}</div>}
      {!view && connectionLost && <div className="notice notice-warning" role="alert"><span>Can't reach the exam service. Check your internet connection.</span><button onClick={() => void load()}>Try again</button></div>}
      {leaveSection !== undefined && <ConfirmDialog title="Submit this section?" description="You can't come back to this section after you leave it. Your saved answers in it are final."
        confirmLabel="Submit section" busyLabel="Submitting…" busy={busy} onCancel={() => setLeaveSection(undefined)} onConfirm={() => changeSection(leaveSection)}/>}
      {confirm && <ConfirmDialog title="Submit your exam?" description={`You have answered ${view?.completed.length ?? 0} of ${plural(view?.total ?? 0, "question")}. After submitting you can't change your answers.`} confirmLabel="Submit exam" busyLabel="Submitting…" busy={busy} onCancel={() => setConfirm(false)} onConfirm={finish}>
        {submitRetrying && <p className="field-help" role="status">{SUBMITTING_SLOWLY}</p>}</ConfirmDialog>}
    </main>
  </div>;
}

/** The signed receipt: a short, readable form of the digest plus a copy of the full value. */
function ReceiptDigest({ digest }: { digest: string }) {
  const [copied, setCopied] = React.useState<"" | "done" | "failed">("");
  async function copy() {
    try { await navigator.clipboard.writeText(digest); setCopied("done"); } catch { setCopied("failed"); }
  }
  return <div className="candidate-receipt">
    <p className="candidate-receipt-title">Receipt</p>
    <div className="receipt-digest"><code aria-label={`Receipt ${shortDigest(digest).split(" ").join(", ")}`} title={digest}>{shortDigest(digest)}</code>
      <button className="button-small" onClick={() => void copy()}>{copied === "done" ? "Copied" : "Copy receipt"}</button></div>
    <p className="field-help">This receipt proves exactly which answers were submitted. Keep a copy in case you need to ask about your result.</p>
    {copied === "failed" && <p className="field-help" role="status">Copying isn't available here. Write down the receipt shown above.</p>}
  </div>;
}
