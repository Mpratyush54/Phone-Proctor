import React from "react";
import { screenCodeQr } from "@admin/components/ScreenCode";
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
type Active = { step: string; phase: Phase; count?: number; photo?: string; error?: string; slowMedia?: boolean; live?: boolean };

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

const title = (row: CheckStep) => copy.CHECK_TITLES[row.step] ?? row.step;
/** A step the candidate can still do (not passed, not with an invigilator, attempts left). */
const open = (row: CheckStep) => ["pending", "in_progress"].includes(row.state) || (row.state === "failed" && row.attempt < MAX_ATTEMPTS);
/** A step only an invigilator can move on now. */
const withInvigilator = (row: CheckStep) => row.state === "needs_review" || (row.state === "failed" && row.attempt >= MAX_ATTEMPTS);

/**
 * The one thing to do now on the checks screen: the next laptop step to start, else the next phone
 * step, else wait (a verdict is on its way, or an invigilator has a step). Never a dead end: a step
 * out of attempts says an invigilator helps and the app stays open.
 */
export function nextAction(view: ChecksView, microphoneAllowed: boolean): { text: string; tone: "info" | "warning" | "success"; placement?: boolean } {
  if (view.ready) return { text: copy.CHECKS_READY, tone: "success" };
  const laptop = view.laptop.find((r) => r.can_start && open(r));
  if (laptop) {
    if (laptop.step === "voice_sample" && !microphoneAllowed) return { text: copy.NEXT_MICROPHONE, tone: "info" };
    return { text: copy.NEXT_LAPTOP(title(laptop)), tone: "info" };
  }
  const phone = view.phone.find(open);
  if (phone) return phone.step === "placement" ? { text: copy.NEXT_PLACEMENT, tone: "info", placement: true } : { text: copy.NEXT_PHONE(title(phone)), tone: "info" };
  if ([...view.laptop, ...view.phone].some((r) => r.state === "submitted")) return { text: copy.NEXT_CHECKING, tone: "info" };
  const help = [...view.laptop, ...view.phone].find(withInvigilator);
  if (help) return { text: copy.NEXT_HELP(title(help)), tone: "warning" };
  return { text: copy.CHECKS_PENDING, tone: "info" };
}

/** The phone's placement check needs this screen's code: shown until that step has passed. */
export function needsPlacementCode(view: ChecksView) {
  return !view.ready && view.phone.some((r) => r.step === "placement" && r.state !== "passed");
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
      set({ step, phase: "ready", slowMedia: !!started?.livekit && started.media_live === false, live: !!started?.livekit });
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
      set({ ...activeRef.current, step, phase, count: left, photo });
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
  const next = nextAction(view, microphoneAllowed);
  const placementCode = needsPlacementCode(view);
  const code = placementCode && <PlacementCode/>;
  return <>
    <section className="candidate-intro"><h1>{copy.CHECKS_TITLE}</h1><p>{copy.CHECKS_EXPLANATION}</p></section>
    <NowBox text={next.text} tone={next.tone}/>
    {notice && <div className={`notice notice-${notice.tone}`} role="status"><span>{notice.text}</span></div>}
    {next.placement && code}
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
    {!next.placement && code}
    <p className="checks-overall" role="status" aria-live="polite">{overallStatus(view)}</p>
  </>;
}

/** The single "what to do now" line at the top of each screen. */
export function NowBox({ text, tone = "info" }: { text: string; tone?: "info" | "warning" | "success" }) {
  return <section className="now-box" data-tone={tone} aria-label={copy.NOW_LABEL}>
    <b>{copy.NOW_LABEL}</b><p aria-live="polite">{text}</p>
  </section>;
}

type ScreenCode = { code: string; valid_until: number; server_time: number };
/**
 * About 15 px per module (29 modules with the quiet zone), about 8 cm wide on a laptop screen. The
 * worker's QR reader needs about 5 px per module in the phone's frame: at 60 cm a phone's 1280 px wide
 * view takes in about 75 cm, so the code must be roughly this big (the exam page's corner badge is not).
 */
export const PLACEMENT_QR_PX = 440;

/**
 * The rotating screen code (the same code and `PPSC1:` QR as the exam page's corner badge) for the
 * phone's placement check: the AI worker must read it in the phone's view together with a face.
 * Refreshed just after each code window turns over, on the server's clock.
 */
export function PlacementCode({ sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { sleep?: (ms: number) => Promise<unknown> }) {
  const [code, setCode] = React.useState<string>();
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    let stopped = false;
    void (async () => {
      while (!stopped) {
        let delay = 3_000;
        try {
          const next = await invoke<ScreenCode>("check_screen_code");
          if (stopped) return;
          setCode(next.code);
          setFailed(false);
          delay = Math.min(15_000, Math.max(500, next.valid_until - next.server_time + 250));
        } catch {
          if (stopped) return;
          setCode(undefined);
          setFailed(true);
        }
        await sleep(delay);
      }
    })();
    return () => { stopped = true; };
  }, []);
  const qr = React.useMemo(() => code ? screenCodeQr(code, PLACEMENT_QR_PX) : undefined, [code]);
  return <section className="candidate-card placement-code" aria-labelledby="placement-code-title">
    <h2 id="placement-code-title" className="checks-heading"><Icon name="phone" size={18}/>{copy.PLACEMENT_TITLE}</h2>
    <p className="placement-help">{copy.PLACEMENT_HELP}</p>
    {qr && code
      ? <div className="placement-qr" role="img" aria-label={`Screen code ${code.split("").join(" ")}`} data-code={code}>
        <svg width={qr.px} height={qr.px} viewBox={`0 0 ${qr.total} ${qr.total}`} shapeRendering="crispEdges" aria-hidden="true">
          <rect width={qr.total} height={qr.total} fill="#fff"/><path d={qr.path} fill="#000"/>
        </svg>
        <span className="placement-text">{code}</span>
      </div>
      : <p className="field-help" role="status">{failed ? copy.PLACEMENT_FAILED : copy.PLACEMENT_LOADING}</p>}
  </section>;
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
    ? <><blockquote className="checks-sentence">{copy.VOICE_SENTENCE}</blockquote><p className="checks-big" role="status">{copy.VOICE_READING} {active.count}</p>
      {active.live && <MicMeter/>}</>
    : <><p>{copy.VOICE_INTRO}</p><blockquote className="checks-sentence">{copy.VOICE_SENTENCE}</blockquote>
      {active.live && <MicMeter/>}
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

type MicLevel = { published: boolean; frames: number; peak: number; error?: string | null };
/** Peak (of 32767) above which the voice is clearly heard, and below which it is near silence. */
export const MIC_HEARD_PEAK = 300;
export const MIC_SILENT_PEAK = 60;

/**
 * The voice sample's level meter, from what the app captures before it goes to the media server: a
 * published microphone with no sound from the device is still a published track (it carries digital
 * silence), so the candidate is told at once when nothing arrives, instead of a "no speech" later.
 */
export function MicMeter({ sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { sleep?: (ms: number) => Promise<unknown> }) {
  const [level, setLevel] = React.useState<MicLevel & { polls: number; loud: number }>({ published: false, frames: 0, peak: 0, polls: 0, loud: 0 });
  React.useEffect(() => {
    let stopped = false;
    void (async () => {
      while (!stopped) {
        try {
          const reply = await invoke<MicLevel | null>("check_microphone_level");
          if (stopped) return;
          const next: MicLevel = { published: !!reply?.published, frames: Number(reply?.frames) || 0, peak: Number(reply?.peak) || 0, error: reply?.error ?? null };
          setLevel((prev) => ({ ...next, polls: prev.polls + 1, loud: next.peak >= MIC_HEARD_PEAK ? prev.polls + 1 : prev.loud }));
        } catch { /* keep the last reading */ }
        await sleep(250);
      }
    })();
    return () => { stopped = true; };
  }, []);
  const width = Math.min(100, Math.round(100 * Math.log10(1 + level.peak) / Math.log10(32768)));
  let text = "", tone: "good" | "warn" | undefined;
  if (level.error) { text = copy.MIC_FAILED; tone = "warn"; }
  else if (level.polls >= 12 && level.frames === 0) { text = copy.MIC_NO_SOUND; tone = "warn"; }
  else if (level.loud && level.polls - level.loud <= 8) { text = copy.MIC_HEARD; tone = "good"; }
  else if (level.frames > 0 && level.peak < MIC_SILENT_PEAK && level.polls >= 12) { text = copy.MIC_QUIET; tone = "warn"; }
  return <div className="mic-meter" data-tone={tone}>
    <span className="field-help">{copy.MIC_LABEL}</span>
    <div className="mic-bar" role="meter" aria-label={copy.MIC_LABEL} aria-valuemin={0} aria-valuemax={100} aria-valuenow={width}><span style={{ width: `${width}%` }}/></div>
    {text && <p className={tone === "warn" ? "notice notice-warning" : "status-dot"} data-tone={tone} role="status">{text}</p>}
  </div>;
}
