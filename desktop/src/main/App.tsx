import React from "react";
import { Icon } from "../shared/ui";
import { invoke, listen } from "../shared/ipc";
import * as copy from "./copy";
import { Checks, NowBox, type ChecksView } from "./Checks";

export type Notice = { id: string; text: string; sha256: string; agreement: string; details: string };
export type PairingView = {
  mode: "loading" | "pair_step" | "banner" | "done"; phone_state: string; qr_svg?: string | null; session_id?: string | null;
  code?: string | null; expires_in_s?: number | null; message?: string | null; exam_paused_for_phone: boolean;
};
export type AppState = {
  screen: "sign_in" | "choose_exam" | "consent" | "pairing" | "close_apps" | "checks" | "waiting" | "error" | "exam";
  busy: boolean;
  notice?: string | null;
  can_reconnect: boolean;
  choices?: { exam_id: string; title: string; code: string }[];
  notices?: Notice[];
  screen_policy?: boolean;
  pairing?: PairingView | null;
  waiting?: { title: string; detail: string; tone?: "info" | "warning" } | null;
  error?: { title: string; detail: string; retry: boolean } | null;
  exam_title?: string | null;
  /** Live media from Rust (LiveKit): what is shared with the invigilator right now. */
  media?: { state: string; published: string[]; failures: number; frames?: Record<string, number> } | null;
  /** Pre-exam checks (screen "checks"): the required steps on this laptop and on the phone. */
  checks?: ChecksView | null;
  microphone_allowed?: boolean;
  /** Screen `close_apps`: other open apps to close before a locked exam (the list updates by itself). */
  other_apps?: OpenApp[];
  /** The exam window is open: `waiting` then means waiting for the invigilator to start. */
  exam_open?: boolean;
};
export type OpenApp = { id: number; title: string; app: string; background?: boolean };

const INITIAL: AppState = { screen: "sign_in", busy: false, can_reconnect: false };

/** Which of copy.STEPS a screen belongs to (-1: none, e.g. an error). */
export function stepIndex(state: AppState): number {
  switch (state.screen) {
    case "sign_in": case "choose_exam": return 0;
    case "consent": return 1;
    case "pairing": return 2;
    case "close_apps": return 3;
    case "checks": return 4;
    case "waiting": return state.exam_open ? 5 : 2;
    case "exam": return 5;
    default: return -1;
  }
}

/** The journey at the top of every screen: done, current, still to come. */
export function Steps({ state }: { state: AppState }) {
  const current = stepIndex(state);
  if (current < 0) return null;
  return <nav className="journey" aria-label={copy.STEPS_LABEL}>
    <ol>{copy.STEPS.map((label, i) => {
      const status = i < current ? "done" : i === current ? "current" : "todo";
      return <li key={label} data-status={status} aria-current={status === "current" ? "step" : undefined}>
        <span className="journey-dot" aria-hidden="true">{status === "done" ? "✓" : i + 1}</span>
        <span>{label}</span>{status === "done" && <span className="sr-only"> (done)</span>}
      </li>;
    })}</ol>
  </nav>;
}

/** The waiting screen's single "what to do now". */
export function waitingNow(state: AppState): string {
  if (!state.exam_open) return copy.NOW_CONNECTING;
  const title = state.waiting?.title ?? "";
  if (/ended/i.test(title)) return copy.NOW_ENDED;
  if (/running/i.test(title)) return copy.NOW_RUNNING;
  return copy.NOW_WAITING;
}

/** Runs a command; the new state arrives through the `app-state` event (and the reply). */
async function run(command: string, args?: Record<string, unknown>) {
  try { return await invoke<AppState>(command, args); } catch { return undefined; }
}

export function App({ initial }: { initial?: AppState }) {
  const [state, setState] = React.useState<AppState>(initial ?? INITIAL);
  React.useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<AppState>("app-state", setState).then((stop) => { unlisten = stop; });
    void run("get_state").then((next) => next && setState(next));
    return () => unlisten?.();
  }, []);
  const apply = (next?: AppState) => { if (next) setState(next); };
  return <div className="candidate-shell">
    <header className="candidate-header"><span><span className="brand-mark"><Icon name="shield" size={16}/></span><b>Phone-Proctor</b></span>
      {state.exam_title && <span className="field-help">{state.exam_title}</span>}</header>
    <main className="candidate-main" id="main-content">
      <Steps state={state}/>
      {state.screen === "sign_in" && <SignIn state={state} apply={apply}/>}
      {state.screen === "choose_exam" && <ChooseExam state={state} apply={apply}/>}
      {state.screen === "consent" && <Consent state={state} apply={apply}/>}
      {state.screen === "pairing" && state.pairing && <Pairing view={state.pairing}/>}
      {state.screen === "checks" && state.checks && <Checks view={state.checks} media={state.media} microphoneAllowed={!!state.microphone_allowed}/>}
      {state.screen === "close_apps" && <CloseApps state={state} apply={apply}/>}
      {state.screen === "waiting" && <Waiting state={state}/>}
      {state.screen === "exam" && <Waiting state={{ ...state, exam_open: true, waiting: { title: "Your exam is open", detail: "Your exam is in its own full-screen window. Keep this app open until you have your receipt." } }}/>}
      {state.screen === "error" && <ErrorScreen state={state} apply={apply}/>}
    </main>
  </div>;
}

function Field({ id, label, help, children }: { id: string; label: string; help: string; children: React.ReactNode }) {
  return <div className="field"><label htmlFor={id}>{label}</label>{children}<span className="field-help" id={`${id}-help`}>{help}</span></div>;
}

export function SignIn({ state, apply }: { state: AppState; apply: (s?: AppState) => void }) {
  const [userId, setUserId] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [shown, setShown] = React.useState(false);
  const [other, setOther] = React.useState(false);
  const [token, setToken] = React.useState("");
  const [tokenShown, setTokenShown] = React.useState(false);
  const [local, setLocal] = React.useState("");
  const password_ = React.useRef<HTMLInputElement>(null);
  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    if (!userId.trim() || !password.trim()) { setLocal(copy.MISSING_SIGN_IN_TEXT); return; }
    setLocal("");
    apply(await run("sign_in", { userId: userId.trim(), password }));
  }
  async function connectToken() {
    const clean = token.split(/\s+/).join("");
    if (!clean) { setLocal(copy.MISSING_TOKEN_TEXT); return; }
    setLocal("");
    apply(await run("connect_token", { token: clean }));
  }
  const message = local || state.notice;
  return <>
    <section className="candidate-intro"><h1>{copy.SIGN_IN_TITLE}</h1><p>{copy.SIGN_IN_EXPLANATION}</p></section>
    <NowBox text={copy.NOW_SIGN_IN}/>
    <form className="candidate-card app-form" onSubmit={signIn} aria-busy={state.busy}>
      <Field id="user-id" label={copy.USER_ID_LABEL} help={copy.USER_ID_HELP}>
        <input id="user-id" value={userId} maxLength={200} autoComplete="username" autoFocus aria-describedby="user-id-help" disabled={state.busy}
          onChange={(e) => setUserId(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); password_.current?.focus(); } }}/>
      </Field>
      <Field id="password" label={copy.PASSWORD_LABEL} help={copy.PASSWORD_HELP}>
        <div className="app-row"><input id="password" ref={password_} type={shown ? "text" : "password"} value={password} maxLength={64} autoComplete="current-password"
          aria-describedby="password-help" disabled={state.busy} onChange={(e) => setPassword(e.target.value)}/>
          <button type="button" aria-label={shown ? "Hide password" : "Show password"} onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button></div>
      </Field>
      {message && <div className="notice notice-warning" role="alert"><span>{message}</span></div>}
      <div className="app-actions">
        <button className="button-primary" type="submit" disabled={state.busy}>{state.busy ? "Signing in…" : copy.SIGN_IN_LABEL}</button>
        {state.can_reconnect && <button type="button" disabled={state.busy} onClick={async () => apply(await run("reconnect"))}>{copy.RECONNECT_LABEL}</button>}
      </div>
      <button type="button" className="app-link" aria-expanded={other} onClick={() => setOther(!other)}>{copy.OTHER_WAYS_LABEL}</button>
      {other && <div className="app-form">
        <p className="field-help">{copy.CONNECT_EXPLANATION}</p>
        <Field id="token" label={copy.TOKEN_LABEL} help={copy.TOKEN_HELP}>
          <div className="app-row"><input id="token" type={tokenShown ? "text" : "password"} value={token} autoComplete="off" maxLength={128} disabled={state.busy}
            onChange={(e) => setToken(e.target.value)}/>
            <button type="button" aria-label={tokenShown ? "Hide laptop token" : "Show laptop token"} onClick={() => setTokenShown(!tokenShown)}>{tokenShown ? "Hide" : "Show"}</button></div>
        </Field>
        <button type="button" disabled={state.busy} onClick={() => void connectToken()}>Connect with laptop token</button>
      </div>}
    </form>
  </>;
}

function ChooseExam({ state, apply }: { state: AppState; apply: (s?: AppState) => void }) {
  return <>
    <section className="candidate-intro"><h1>{copy.CHOOSE_EXAM_TITLE}</h1><p>{copy.CHOOSE_EXAM_PROMPT}</p></section>
    <NowBox text={copy.NOW_CHOOSE_EXAM}/>
    <section className="candidate-card">
      <ul className="exam-list">{(state.choices ?? []).map((choice) => <li key={choice.exam_id}>
        <button disabled={state.busy} onClick={async () => apply(await run("choose_exam", { examId: choice.exam_id }))}>{choice.title} ({choice.code})</button></li>)}</ul>
      <button className="app-link" disabled={state.busy} onClick={async () => apply(await run("back_to_sign_in"))}>Back to sign-in</button>
    </section>
  </>;
}

export function Consent({ state, apply }: { state: AppState; apply: (s?: AppState) => void }) {
  const notices = state.notices ?? [];
  const find = (prefix: string) => notices.find((n) => n.id.startsWith(prefix));
  const camera = find("laptop.camera."), integrity = find("laptop.integrity."), screen = find("laptop.screen.");
  const [answers, setAnswers] = React.useState({ camera: false, integrity: false, screen: false });
  const [local, setLocal] = React.useState("");
  async function submit() {
    if (!answers.camera || !answers.integrity) { setLocal(copy.CONSENT_REQUIRED); return; }
    setLocal("");
    apply(await run("submit_consent", answers));
  }
  const item = (key: keyof typeof answers, notice?: Notice) => notice && <div className="consent-item" key={notice.id}>
    <label><input type="checkbox" checked={answers[key]} disabled={state.busy} onChange={(e) => setAnswers({ ...answers, [key]: e.target.checked })}
      aria-describedby={notice.details ? `${notice.id}-details` : undefined}/><span>{notice.agreement}</span></label>
    {notice.details && <p className="consent-details" id={`${notice.id}-details`}>{notice.details}</p>}
  </div>;
  const message = local || state.notice;
  return <>
    <section className="candidate-intro"><h1>{copy.CONSENT_TITLE}</h1><p>{copy.CONSENT_EXPLANATION}</p></section>
    <NowBox text={copy.NOW_CONSENT}/>
    <section className="candidate-card app-form">
      {item("camera", camera)}
      {item("integrity", integrity)}
      {state.screen_policy !== false && item("screen", screen)}
      <p className="field-help">{copy.SCREEN_NOTICE_HELP}</p>
      <p className="field-help">{copy.LOCK_NOTICE}</p>
      {message && <div className="notice notice-warning" role="alert"><span>{message}</span></div>}
      <div className="app-actions"><button className="button-primary" disabled={state.busy} onClick={() => void submit()}>{state.busy ? "Saving…" : "Continue"}</button></div>
    </section>
  </>;
}

export function Pairing({ view, banner = false }: { view: PairingView; banner?: boolean }) {
  const tone = view.phone_state === "connected" ? "good" : view.phone_state === "lost" ? "warn" : undefined;
  const state = { connected: "Phone connected", lost: "Phone connection lost", paired: "Phone paired, waiting for it to connect", not_paired: "Phone not paired yet" }[view.phone_state] ?? "Checking your phone…";
  return <>
    <section className="candidate-intro"><h1>{copy.PAIR_TITLE}</h1><p>{copy.PAIR_EXPLANATION}</p></section>
    {!banner && <NowBox text={copy.NOW_PAIRING}/>}
    <section className="candidate-card">
      <p className="status-dot" data-tone={tone} role="status" aria-live="polite">{state}</p>
      <div className="pairing">
        <div className="pairing-qr" role="img" aria-label="Pairing code for the Phone-Proctor phone app">{view.qr_svg ? <span dangerouslySetInnerHTML={{ __html: view.qr_svg }}/> : <span className="field-help">Loading code…</span>}</div>
        <div>
          <ol className="pairing-steps">{copy.PAIR_STEPS.map((s) => <li key={s}>{s}</li>)}</ol>
          {view.code && <><p className="field-help">{copy.PAIR_MANUAL}</p>
            <dl className="pairing-manual"><dt>Session</dt><dd data-selectable>{view.session_id}</dd><dt>Code</dt><dd data-selectable>{view.code}</dd></dl>
            {typeof view.expires_in_s === "number" && <p className="field-help">This code works once and expires in {Math.ceil(view.expires_in_s / 60)} min. A new one appears by itself.</p>}</>}
        </div>
      </div>
      {view.exam_paused_for_phone && <div className="notice notice-warning" role="status"><span>{copy.PAUSED_FOR_PHONE}</span></div>}
      {view.message && <div className="notice notice-warning" role="alert"><span>{view.message}</span></div>}
    </section>
  </>;
}

/**
 * Before a locked exam: the other open apps, updated by Rust every second. The exam window opens by
 * itself once the list is empty. "I can't close them" never traps the candidate: after a
 * confirmation the exam goes on with them open, and the invigilator sees which apps were left open.
 */
export function CloseApps({ state, apply }: { state: AppState; apply: (s?: AppState) => void }) {
  const apps = state.other_apps ?? [];
  const [closing, setClosing] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  async function closeThem() {
    setClosing(true);
    try { apply(await run("close_other_apps")); } finally { setClosing(false); }
  }
  async function leaveOpen() {
    setClosing(true);
    try { apply(await run("cannot_close_apps")); } finally { setClosing(false); setConfirming(false); }
  }
  return <>
    <section className="candidate-intro"><h1>{copy.CLOSE_APPS_TITLE}</h1><p>{copy.CLOSE_APPS_EXPLANATION}</p></section>
    <NowBox text={copy.NOW_CLOSE_APPS}/>
    <section className="candidate-card">
      <p className="status-dot" data-tone={apps.length ? "warn" : "good"} role="status" aria-live="polite">
        {apps.length ? `${apps.length} ${apps.length === 1 ? "app is" : "apps are"} still open` : "Checking for other apps…"}</p>
      <ul className="app-list" aria-label="Apps to close">{apps.map((app) => <li key={`${app.background ? "b" : "w"}${app.id}`}>
        <b>{app.title}</b>
        {app.background ? <span className="field-help">{copy.CLOSE_APPS_BACKGROUND}</span> : app.app && <span className="field-help">{app.app}</span>}</li>)}</ul>
      <p className="field-help">{copy.CLOSE_APPS_HELP}</p>
      {state.notice && <div className="notice" role="status"><span>{state.notice}</span></div>}
      {confirming ? <div className="notice" role="alertdialog" aria-label={copy.CLOSE_APPS_CANT_TITLE}>
        <span><b>{copy.CLOSE_APPS_CANT_TITLE}</b> {copy.CLOSE_APPS_CANT_DETAIL}</span>
        <div className="app-actions">
          <button className="button-primary" disabled={closing} onClick={() => void leaveOpen()}>{copy.CLOSE_APPS_CANT_CONFIRM}</button>
          <button disabled={closing} onClick={() => setConfirming(false)}>{copy.CLOSE_APPS_CANT_BACK}</button>
        </div>
      </div> : <div className="app-actions">
        <button className="button-primary" disabled={closing || !apps.length} onClick={() => void closeThem()}>{closing ? "Closing…" : copy.CLOSE_APPS_BUTTON}</button>
        <button disabled={closing || !apps.length} onClick={() => setConfirming(true)}>{copy.CLOSE_APPS_CANT}</button>
      </div>}
    </section>
  </>;
}

function Waiting({ state }: { state: AppState }) {
  const waiting = state.waiting ?? { title: "Connecting to your institution…", detail: "" };
  return <>
    <section className="candidate-intro"><h1>{waiting.title}</h1></section>
    <NowBox text={waitingNow(state)} tone={waiting.tone === "warning" ? "warning" : "info"}/>
    <section className="candidate-card">
      <p role="status" aria-live="polite">{waiting.detail}</p>
      <LiveSharing media={state.media}/>
      {state.notice && <div className={`notice ${waiting.tone === "warning" ? "notice-warning" : ""}`} role="alert"><span>{state.notice}</span></div>}
      {state.pairing?.mode === "banner" && <Pairing view={state.pairing} banner/>}
    </section>
  </>;
}

const SHARED: Record<string, string> = { camera: "camera", screen: "screen", microphone: "microphone" };

/** Candidates always see when they are streamed live, and when that streaming has trouble. */
function LiveSharing({ media }: { media?: AppState["media"] }) {
  if (media?.state === "publishing" && media.published.length) {
    return <p className="status-dot" data-tone="good" role="status">Shared live with your invigilator: {media.published.map((s) => SHARED[s] ?? s).join(", ")}</p>;
  }
  if (media?.state === "retrying") {
    return <p className="status-dot" data-tone="warn" role="status">Live sharing is reconnecting. Keep this app open; your exam continues.</p>;
  }
  return null;
}

function ErrorScreen({ state, apply }: { state: AppState; apply: (s?: AppState) => void }) {
  const error = state.error ?? { title: "Something went wrong", detail: "", retry: true };
  return <>
    <section className="candidate-intro"><h1>{error.title}</h1></section>
    <NowBox text={copy.NOW_ERROR} tone="warning"/>
    <section className="candidate-card">
      <p>{error.detail}</p>
      <div className="app-actions">
        {error.retry && <button className="button-primary" onClick={async () => apply(await run("retry"))}>Try again</button>}
        <button onClick={async () => apply(await run("back_to_sign_in"))}>Back to sign-in</button>
      </div>
    </section>
  </>;
}
