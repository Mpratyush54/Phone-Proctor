import React from "react";
import { asIpcError, invoke } from "../shared/ipc";
import { Icon } from "../shared/ui";
import * as copy from "./copy";

/** One step of the server's checks, as Rust shapes it (pp-core prechecks::StepView). */
export type CheckStep = {
  step: string; on_phone: boolean; state: string; attempt: number; instructions: string; message?: string | null; can_start: boolean;
};
export type ChecksView = { laptop: CheckStep[]; phone: CheckStep[]; ready: boolean };

export const MAX_ATTEMPTS = 3;
/** Gaze calibration: 9 points, 1.5 s each (the server needs an 8 s window; the worker needs 5+ head-pose samples). */
export const GAZE_POINTS: [number, number][] = [0.1, 0.5, 0.9].flatMap((y) => [0.1, 0.5, 0.9].map((x) => [x, y] as [number, number]));
export const GAZE_DOT_MS = 1500;
/** Voice sample: the sentence is read in this time (the server needs at least 3 s). */
export const VOICE_SECONDS = 8;
/** id_face: look at the camera this long after the ID photo. */
export const FACE_SECONDS = 4;

type Phase = "starting" | "ready" | "running" | "saving" | "error";
type Active = { step: string; phase: Phase; count?: number; photo?: string; error?: string; slowMedia?: boolean };

/** How a step's state reads to the candidate. */
export function stateLabel(row: CheckStep): { text: string; tone?: "good" | "warn" | "bad" } {
  if (row.on_phone && (row.state === "pending" || row.state === "in_progress")) {
    return { text: row.state === "pending" ? copy.CHECK_ON_PHONE : copy.CHECK_IN_PROGRESS_PHONE };
  }
  switch (row.state) {
    case "passed": return { text: copy.CHECK_STATE.passed, tone: "good" };
    case "needs_review": return { text: copy.CHECK_STATE.needs_review, tone: "warn" };
    case "failed": return { text: row.attempt >= MAX_ATTEMPTS ? copy.CHECK_NO_ATTEMPTS : copy.CHECK_STATE.failed, tone: "bad" };
    case "submitted": return { text: copy.CHECK_STATE.submitted };
    case "in_progress": return { text: copy.CHECK_STATE.in_progress };
    default: return { text: copy.CHECK_STATE.pending };
  }
}

function startLabel(row: CheckStep) {
  if (row.state === "failed") return `${copy.CHECK_TRY_AGAIN} (attempt ${Math.min(row.attempt + 1, MAX_ATTEMPTS)} of ${MAX_ATTEMPTS})`;
  return row.state === "in_progress" ? copy.CHECK_START_AGAIN : copy.CHECK_START;
}

/** The overall line under the lists. */
export function overallStatus(view: ChecksView) {
  const all = [...view.laptop, ...view.phone];
  if (view.ready) return copy.CHECKS_READY;
  if (all.some((s) => s.state === "needs_review" || (s.state === "failed" && s.attempt >= MAX_ATTEMPTS))) return copy.CHECKS_REVIEW;
  if (all.some((s) => s.state === "submitted")) return copy.CHECKS_CHECKING;
  return copy.CHECKS_PENDING;
}

export function Checks({ view, media, microphoneAllowed, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }:
  { view: ChecksView; media?: { state: string; published: string[] } | null; microphoneAllowed: boolean; sleep?: (ms: number) => Promise<unknown> }) {
  const [active, setActive] = React.useState<Active | null>(null);
  const [notice, setNotice] = React.useState<{ text: string; tone: "warning" | "success" } | null>(null);
  const activeRef = React.useRef<Active | null>(null);
  const mounted = React.useRef(true);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const set = (next: Active | null) => { activeRef.current = next; if (mounted.current) setActive(next); };
  /** The step is still the one on screen (not left, not replaced, the screen not gone). */
  const still = (step: string) => mounted.current && activeRef.current?.step === step;

  async function begin(step: string) {
    setNotice(null);
    set({ step, phase: "starting" });
    try {
      const started = await invoke<{ media_live?: boolean; livekit?: boolean }>("check_begin", { step });
      if (!still(step)) return;
      set({ step, phase: "ready", slowMedia: !!started?.livekit && started.media_live === false });
    } catch (err) {
      if (!still(step)) return;
      set({ step, phase: "error", error: asIpcError(err).message || copy.CHECK_NOT_STARTED });
    }
  }

  async function finish(step: string) {
    set({ ...(activeRef.current ?? { step }), phase: "saving" });
    try {
      await invoke("check_finish", { step });
      if (!still(step)) return;
      set(null);
      setNotice({ text: copy.CHECK_SAVED, tone: "success" });
    } catch (err) {
      if (!still(step)) return;
      set({ step, phase: "error", error: asIpcError(err).message || copy.CHECK_NOT_SAVED });
    }
  }

  async function leave(step: string) {
    set(null);
    setNotice({ text: copy.CHECK_LEFT, tone: "warning" });
    try { await invoke("check_cancel", { step }); } catch { /* the next start abandons it anyway */ }
  }

  async function countdown(step: string, seconds: number, phase: Phase, photo?: string) {
    for (let left = seconds; left > 0; left--) {
      if (!still(step)) return false;
      set({ step, phase, count: left, photo });
      await sleep(1000);
    }
    return still(step);
  }

  async function takePhoto() {
    try {
      const photo = await invoke<string>("check_photo");
      if (await countdown("id_face", FACE_SECONDS, "running", photo)) await finish("id_face");
    } catch (err) {
      if (still("id_face")) set({ step: "id_face", phase: "ready", error: asIpcError(err).message || copy.CHECK_PHOTO_FAILED });
    }
  }

  async function runGaze() {
    for (let i = 0; i < GAZE_POINTS.length; i++) {
      if (!still("gaze_calibration")) return;
      set({ step: "gaze_calibration", phase: "running", count: i });
      await sleep(GAZE_DOT_MS);
    }
    if (still("gaze_calibration")) await finish("gaze_calibration");
  }

  async function runVoice() {
    if (await countdown("voice_sample", VOICE_SECONDS, "running")) await finish("voice_sample");
  }

  if (active) {
    return <ActiveStep active={active} media={media} onLeave={() => void leave(active.step)} onRetry={() => void begin(active.step)}
      onPhoto={() => void takePhoto()} onGaze={() => void runGaze()} onVoice={() => void runVoice()}/>;
  }

  const voiceBlocked = !microphoneAllowed;
  return <>
    <section className="candidate-intro"><h1>{copy.CHECKS_TITLE}</h1><p>{copy.CHECKS_EXPLANATION}</p></section>
    {notice && <div className={`notice notice-${notice.tone}`} role="status"><span>{notice.text}</span></div>}
    {view.laptop.length > 0 && <section className="candidate-card checks-card" aria-labelledby="laptop-checks">
      <h2 id="laptop-checks" className="checks-heading"><Icon name="exams" size={18}/>{copy.CHECKS_LAPTOP}</h2>
      <ul className="checks-list">{view.laptop.map((row) => {
        const label = stateLabel(row);
        const blocked = row.step === "voice_sample" && voiceBlocked && row.can_start;
        return <li key={row.step} className="checks-row" data-step={row.step} data-state={row.state}>
          <div className="checks-row-text">
            <b>{copy.CHECK_TITLES[row.step] ?? row.step}</b>
            <span className="status-dot" data-tone={label.tone === "bad" ? "warn" : label.tone} aria-label={`${copy.CHECK_TITLES[row.step] ?? row.step}: ${label.text}`}>{label.text}</span>
            <span className="field-help">{blocked ? copy.CHECK_MICROPHONE_FIRST : row.message || copy.CHECK_SUMMARIES[row.step] || row.instructions}</span>
          </div>
          {blocked
            ? <button onClick={() => void invoke("check_microphone").catch(() => undefined)}>{copy.CHECK_ALLOW_MICROPHONE}</button>
            : row.can_start && <button className="button-primary" onClick={() => void begin(row.step)} aria-label={`${startLabel(row)}: ${copy.CHECK_TITLES[row.step] ?? row.step}`}>{startLabel(row)}</button>}
        </li>;
      })}</ul>
    </section>}
    {view.phone.length > 0 && <section className="candidate-card checks-card" aria-labelledby="phone-checks">
      <h2 id="phone-checks" className="checks-heading"><Icon name="phone" size={18}/>{copy.CHECKS_PHONE}</h2>
      <p className="field-help">{copy.CHECKS_PHONE_HELP}</p>
      <ul className="checks-list">{view.phone.map((row) => {
        const label = stateLabel(row);
        return <li key={row.step} className="checks-row" data-step={row.step} data-state={row.state}>
          <div className="checks-row-text">
            <b>{copy.CHECK_TITLES[row.step] ?? row.step}</b>
            <span className="status-dot" data-tone={label.tone === "bad" ? "warn" : label.tone}>{label.text}</span>
            <span className="field-help">{row.message || row.instructions}</span>
          </div>
        </li>;
      })}</ul>
    </section>}
    <p className="checks-overall" role="status" aria-live="polite">{overallStatus(view)}</p>
  </>;
}

/** The live preview from Rust (local only: the page never touches the camera). */
function Preview({ mirrored = true }: { mirrored?: boolean }) {
  const [src, setSrc] = React.useState<string | null>(null);
  React.useEffect(() => {
    let stop = false;
    const tick = async () => {
      while (!stop) {
        try { const next = await invoke<string | null>("check_preview"); if (!stop && next) setSrc(next); } catch { /* keep the last picture */ }
        await new Promise((r) => setTimeout(r, 200));
      }
    };
    void tick();
    return () => { stop = true; };
  }, []);
  return <div className="checks-preview" data-mirrored={mirrored}>
    {src ? <img src={src} alt={copy.CHECK_PREVIEW_ALT}/> : <span className="field-help">{copy.CHECK_CAMERA_STARTING}</span>}
  </div>;
}

function LiveLine({ media }: { media?: { state: string; published: string[] } | null }) {
  if (media?.state === "publishing" && media.published.length) {
    return <p className="status-dot" data-tone="good" role="status">{copy.CHECK_SHARED_LIVE}: {media.published.join(", ")}</p>;
  }
  return null;
}

function ActiveStep({ active, media, onLeave, onRetry, onPhoto, onGaze, onVoice }: {
  active: Active; media?: { state: string; published: string[] } | null;
  onLeave: () => void; onRetry: () => void; onPhoto: () => void; onGaze: () => void; onVoice: () => void;
}) {
  const title = copy.CHECK_TITLES[active.step] ?? active.step;
  const leave = <button onClick={onLeave} disabled={active.phase === "saving"}>{copy.CHECK_LEAVE}</button>;
  if (active.step === "gaze_calibration" && active.phase === "running") {
    const [x, y] = GAZE_POINTS[active.count ?? 0];
    return <div className="gaze-stage" role="img" aria-label={`${copy.GAZE_RUNNING} ${(active.count ?? 0) + 1} of ${GAZE_POINTS.length}`}>
      <span className="gaze-dot" style={{ left: `${x * 100}%`, top: `${y * 100}%` }}/>
      <p className="gaze-hint">{copy.GAZE_RUNNING} {(active.count ?? 0) + 1} of {GAZE_POINTS.length}</p>
    </div>;
  }
  let body: React.ReactNode = null;
  if (active.phase === "starting") body = <p role="status">{copy.CHECK_STARTING}</p>;
  else if (active.phase === "saving") body = <p role="status">{copy.CHECK_SAVING}</p>;
  else if (active.phase === "error") body = <>
    <div className="notice notice-warning" role="alert"><span>{active.error}</span></div>
    <div className="app-actions"><button className="button-primary" onClick={onRetry}>{copy.CHECK_TRY_AGAIN}</button></div>
  </>;
  else if (active.step === "id_face") body = active.phase === "running"
    ? <><p className="checks-big" role="status">{copy.ID_LOOK} {active.count}</p>
      {active.photo && <figure className="checks-photo"><img src={active.photo} alt={copy.ID_PHOTO_ALT}/><figcaption className="field-help">{copy.ID_PHOTO_CAPTION}</figcaption></figure>}</>
    : <><ol className="pairing-steps">{copy.ID_STEPS.map((s) => <li key={s}>{s}</li>)}</ol>
      {active.error && <div className="notice notice-warning" role="alert"><span>{active.error}</span></div>}
      <div className="app-actions"><button className="button-primary" onClick={onPhoto}>{copy.ID_TAKE_PHOTO}</button></div></>;
  else if (active.step === "gaze_calibration") body = <>
    <ol className="pairing-steps">{copy.GAZE_STEPS.map((s) => <li key={s}>{s}</li>)}</ol>
    <div className="app-actions"><button className="button-primary" onClick={onGaze}>{copy.GAZE_BEGIN}</button></div>
  </>;
  else if (active.step === "voice_sample") body = active.phase === "running"
    ? <><blockquote className="checks-sentence">{copy.VOICE_SENTENCE}</blockquote><p className="checks-big" role="status">{copy.VOICE_READING} {active.count}</p></>
    : <><p>{copy.VOICE_INTRO}</p><blockquote className="checks-sentence">{copy.VOICE_SENTENCE}</blockquote>
      <div className="app-actions"><button className="button-primary" onClick={onVoice}>{copy.VOICE_BEGIN}</button></div></>;
  return <>
    <section className="candidate-intro"><h1>{title}</h1><p>{copy.CHECK_INTROS[active.step]}</p></section>
    <section className="candidate-card checks-active" aria-busy={active.phase === "starting" || active.phase === "saving"}>
      <Preview/>
      <LiveLine media={media}/>
      {active.slowMedia && active.phase !== "error" && <div className="notice notice-warning" role="status"><span>{copy.CHECK_SLOW_MEDIA}</span></div>}
      {body}
      <div className="checks-leave">{leave}</div>
    </section>
  </>;
}
