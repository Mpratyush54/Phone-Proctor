import React from "react";
import { ConfirmDialog, Icon } from "../components/ui";
import { CandidateStatusReads } from "../candidate-status";
import "./candidate.css";

type View = {
  title: string; instructions: string; durationMinutes: number; state: string; sessionId?: string;
  serverTime: number; deadline?: number; version?: number; csrf?: string; restrictClipboard: boolean;
  total: number; completed: number[];
  question?: { number: number; type: "written" | "choice"; prompt: string; answer: string; options?: { id: string; text: string }[] };
  receipt?: { id: string; at: number; reason: "submitted" | "time_limit" | "session_ended" };
  clockStopped?: boolean; creditedMinutes?: number;
  warnings?: { id: string; at: number; message: string }[];
};
const guidance: Record<string, [string, string]> = {
  setup: ["Connect the exam app", "Keep the installed Phone-Proctor app connected and review the required camera and screen permissions before observation can start."],
  waiting: ["Waiting for your invigilator", "Keep this page and the laptop agent open. The exam appears when your invigilator starts your session and the laptop confirms it."],
  paused: ["Your exam is paused", "Saved answers are kept. The exam clock is stopped while your exam is paused. Your invigilator will resume your exam."],
  awaiting_supervision: ["Waiting for your invigilator", "Saved answers are kept. The exam clock keeps running. Ask your invigilator to start watching your exam again."],
  reconnecting: ["Waiting for your laptop", "Keep the Phone-Proctor app open and connected. Your invigilator will let you continue. Saved answers are kept, and the time you lose while disconnected is added back."],
  blocked: ["Your exam needs attention", "The laptop camera or its consent check is unavailable. Contact your invigilator for help."],
  ended: ["Your exam ended", "There was no started exam to submit. Contact your invigilator for help."],
  closing: ["Finalizing your answers", "Saved answers are being locked. Keep this page open for your receipt."],
};

class CandidateError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
async function request<T>(route: string, method = "GET", body?: unknown, csrf = ""): Promise<T> {
  const response = await fetch("/api/v1/candidate/" + route, {
    method, credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(8_000),
    headers: { "content-type": "application/json", "x-candidate-csrf": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new CandidateError(response.status, result?.error || "The exam service could not complete this request.");
  return result as T;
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
  const current = React.useRef({ number: 0, csrf: "", offset: 0 });
  const pending = React.useRef(false);
  const loaded = React.useRef(false);
  const statusReads = React.useRef(new CandidateStatusReads());
  const draftVersion = React.useRef<number>();

  function receive(next: View) {
    if (next.csrf) current.current.csrf = next.csrf;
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
        if (loaded.current) setError(err.message);
        setView(undefined);
        loaded.current = false;
      } else {
        setConnectionLost(true);
      }
    } finally { if (statusReads.current.isCurrent(ticket)) setBooting(false); }
  }
  React.useEffect(() => {
    void load();
    const interval = window.setInterval(() => { if (loaded.current) void load(); }, 4500 + Math.random() * 1500);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { statusReads.current.invalidate(); clearInterval(interval); clearInterval(clock); };
  }, []);

  function report(kind: "hidden" | "fullscreen_left" | "clipboard_blocked") {
    if (!current.current.csrf || view?.state !== "active") return;
    void request("signal", "POST", { kind }, current.current.csrf).catch(() => undefined);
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
    if (view?.state !== "active") return;
    const hidden = () => { if (document.hidden) report("hidden"); };
    const fullscreen = () => { if (!document.fullscreenElement) report("fullscreen_left"); };
    document.addEventListener("visibilitychange", hidden);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      document.removeEventListener("fullscreenchange", fullscreen);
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
      setError(err instanceof CandidateError ? err.message : "The connection was interrupted. Check the latest saved answer before continuing.");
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
  React.useEffect(() => {
    if (draft === undefined || busy || connectionLost || error || !view?.question || view.state !== "active") return;
    const timer = window.setTimeout(() => { void act(async () => { await save(); }); }, 800);
    return () => clearTimeout(timer);
  }, [draft, busy, connectionLost, error, view?.state, view?.question?.number]);

  async function save(): Promise<View | undefined> {
    if (draft === undefined) return view;
    const next = await request<View>("answer", "PATCH", { number: current.current.number, value: draft, version: draftVersion.current }, current.current.csrf);
    receive(next);
    setDraft(undefined);
    return next;
  }
  function changeQuestion(number: number) {
    void act(async () => {
      await save();
      const next = await request<View>("assessment?number=" + number);
      current.current.number = number;
      receive(next);
    });
  }
  function finish() {
    void act(async () => {
      const saved = await save();
      const { receipt } = await request<{ receipt: View["receipt"] }>("submit", "POST", { version: saved?.version }, current.current.csrf);
      if (saved) receive({ ...saved, serverTime: Date.now() + current.current.offset, state: "submitted", question: undefined, receipt });
      setConfirm(false);
    });
  }
  // While the clock is stopped, show the time left at the last server update instead of counting down.
  const clockNow = view?.clockStopped ? view.serverTime - current.current.offset : now;
  const remaining = view?.deadline === undefined ? undefined : Math.max(0, Math.ceil((view.deadline - clockNow - current.current.offset) / 1000));
  // A draft waiting on autosave when time runs out is sent at once; the server accepts it for a few seconds.
  React.useEffect(() => {
    if (draft === undefined || busy || connectionLost || error || !view?.question || view.receipt) return;
    if (view.state !== "closing" && remaining !== 0) return;
    void act(async () => { await save(); });
  }, [draft, busy, connectionLost, error, view?.state, view?.receipt, remaining === 0]);
  const warnings = (view?.warnings || []).filter((w) => !dismissed.includes(w.id));
  const time = remaining === undefined ? "" : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
  const q = view?.question;
  const writable = view?.state === "active" && !connectionLost && remaining !== 0;
  const message = view && guidance[view.state];
  function editAnswer(value: string) {
    if (draft === undefined) draftVersion.current = view?.version;
    setDraft(value);
  }
  return <div className="candidate-shell">
    <header className="candidate-header"><span><Icon name="shield"/> <b>Phone-Proctor</b></span><span>Candidate workspace</span></header>
    <main className="candidate-main" id="main-content">
      {booting ? <p role="status">Checking your exam access…</p> : !view ? <>
        <section className="candidate-intro"><div className="eyebrow">Candidate access</div><h1>Join your exam</h1><p>Enter the candidate code issued by your invigilator.</p></section>
        <form className="candidate-card" onSubmit={join}><label htmlFor="candidate-code">Candidate access code</label>
          <input id="candidate-code" value={code} type="password" autoComplete="off" onChange={(event) => setCode(event.target.value)} required maxLength={64}/>
          <button className="button-primary" disabled={busy || !code.trim()}>{busy ? "Joining…" : "Join exam"}</button>
        </form>
      </> : <>
        {warnings.map((w) => <div key={w.id} className="notice notice-warning" role="alert"><strong>Message from your invigilator:</strong> {w.message} <span className="muted">({new Date(w.at).toLocaleTimeString()})</span> <button onClick={() => setDismissed((list) => [...list, w.id])}>I understand</button></div>)}
        <section className="candidate-intro"><div className="eyebrow">Exam</div><h1>{view.title}</h1>
          {view.instructions && view.state !== "submitted" && <p className="candidate-instructions">{view.instructions}</p>}</section>
        {(time && !view.receipt) && <div className="candidate-meter"><span>{view.completed.length} of {view.total} answered</span>
          {writable && <span className="candidate-observation"><Icon name="shield"/> Laptop observation active</span>}
          <span aria-label="Time remaining">{view.clockStopped ? `Clock stopped at ${time}` : `${time} remaining`}</span>
          {!!view.creditedMinutes && <span>{view.creditedMinutes} minute{view.creditedMinutes === 1 ? "" : "s"} added back for interruptions</span>}</div>}
        {connectionLost && !view.receipt && <div className="notice notice-warning" role="status">Connection lost. Editing is paused; only acknowledged answers are saved. <button onClick={() => void load()}>Reconnect</button></div>}
        {view.receipt ? <section className="candidate-card"><Icon name="check"/><h2>Submission received</h2>
          <p>{view.completed.length} of {view.total} answers were saved. {view.receipt.reason === "time_limit" ? "The time limit submitted your saved answers." : view.receipt.reason === "session_ended" ? "Ending the session submitted your saved answers." : "Your answers are now locked."}</p>
          <p>Receipt <code>{view.receipt.id}</code></p><p>{new Date(view.receipt.at).toLocaleString()}</p></section>
          : message ? <section className="candidate-card"><h2>{message[0]}</h2><p>{message[1]}</p>
            <p>Time allowed: {view.durationMinutes} minutes. Your candidate page reports when it is hidden or leaves fullscreen while the exam is active. Your phone is optional unless your institution requires it.</p>
            {view.sessionId && <p>Session ID <code>{view.sessionId}</code></p>}
            <button onClick={() => void load()}>Check status</button></section>
            : q && writable ? <section className="candidate-card">
              <div className="candidate-question-head"><span>Question {q.number + 1} of {view.total}</span>
                {document.fullscreenEnabled && <button onClick={() => void document.documentElement.requestFullscreen().catch(() => setError("Fullscreen is unavailable in this browser."))}>Enter fullscreen</button>}</div>
              <h2 data-assessment-copy>{q.prompt}</h2>
              {q.type === "choice" ? <fieldset className="candidate-options"><legend className="candidate-sr">Choose one answer</legend>
                {q.options?.map((option) => <label key={option.id}><input type="radio" name="choice" disabled={busy} checked={(draft ?? q.answer) === option.id} onChange={() => editAnswer(option.id)}/><span data-assessment-copy>{option.text}</span></label>)}</fieldset>
                : <label>Your answer<textarea value={draft ?? q.answer} disabled={busy} maxLength={8000} rows={7} onChange={(event) => editAnswer(event.target.value)}/></label>}
              <div className="candidate-question-head"><span role="status">{busy ? "Working…" : draft !== undefined ? "Answer has unsaved changes" : q.answer ? "Answer saved" : "Unanswered"}</span>
              {q.answer && q.type === "choice" && <button disabled={busy} onClick={() => editAnswer("")}>Clear answer</button>}</div>
              {draft !== undefined && draftVersion.current !== view.version && <div className="notice notice-warning" role="alert">The server has a newer answer. <button onClick={() => { setError(""); setDraft(undefined); }}>Use saved answer</button> <button onClick={() => { draftVersion.current = view.version; setError(""); }}>Keep my draft</button></div>}
              <div className="candidate-buttons"><button disabled={busy || q.number === 0} onClick={() => changeQuestion(q.number - 1)}>Previous</button>
                <button disabled={busy || draft === undefined} onClick={() => void act(async () => { await save(); })}>Save answer</button>
                <button disabled={busy || q.number + 1 >= view.total} onClick={() => changeQuestion(q.number + 1)}>Next question</button></div>
              {clipboard && <p className="field-help" role="status">Copying question text is restricted for this exam.</p>}
            </section> : !connectionLost && <p role="status">Checking whether the exam has ended…</p>}
        {!view.receipt && view.deadline && <div className="candidate-buttons"><button className="button-primary" disabled={busy || connectionLost || (!writable && draft !== undefined)} onClick={() => setConfirm(true)}>Submit exam</button></div>}
      </>}
      {error && <div className="notice notice-warning" role="alert">{error} {view && <button onClick={() => { setError(""); void load(); }}>Check server state</button>}</div>}
      {!view && connectionLost && <div className="notice notice-warning" role="alert">The exam service is unreachable. <button onClick={() => void load()}>Try again</button></div>}
      {confirm && <ConfirmDialog title="Submit your exam?" description="Your saved answers will be locked and observation will end. You cannot change them after submitting." confirmLabel="Submit exam" busy={busy} onCancel={() => setConfirm(false)} onConfirm={finish}/>}
    </main>
  </div>;
}
