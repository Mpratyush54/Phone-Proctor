import React from "react";
import { Link } from "react-router-dom";
import type { RemoteVideoTrack } from "livekit-client";
import { CandidateControls, CandidateTimeline, useCandidateRecord } from "./StudentDrawer";
import { ErrorNotice, Icon, Loading, Status } from "./ui";
import { shortReference } from "../labels";
import { candidateRecordPath } from "../navigation";
import type { WallFeed } from "./ProctorWall";
import "./candidate-panel.css";

export type PanelFeeds = { screen?: WallFeed; webcam?: WallFeed; phone?: WallFeed; phoneFront?: WallFeed };

/** A large live feed in the panel: its own video element, so the wall tile keeps its own (and its visibility). */
function PanelVideo({ track, label }: { track: RemoteVideoTrack; label: string }) {
  const ref = React.useRef<HTMLVideoElement>(null);
  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    track.attach(element);
    return () => { track.detach(element); };
  }, [track]);
  return <video ref={ref} muted playsInline autoPlay aria-label={`${label} live video`}/>;
}

function PanelFeed({ label, feed }: { label: string; feed?: WallFeed }) {
  const name = feed?.label || label;
  return <figure className="panel-feed">
    <figcaption><span>{name}</span>{feed?.badge && <span className={`wall-feed-badge ${feed.tone ? `is-${feed.tone}` : ""}`}>{feed.badge}</span>}</figcaption>
    <div className="panel-feed-scene">
      {feed?.track ? <PanelVideo track={feed.track} label={name}/>
        : feed?.image ? <img src={feed.image} alt={`${name} preview`}/>
        : <div className="wall-feed-empty"><span>{feed?.message ?? "Not available"}</span></div>}
    </div>
  </figure>;
}

/**
 * The right-side candidate panel (Live and Candidates tabs): large feeds, state, actions and a short
 * timeline. Opened by ?candidate=<session id>, so it can be linked; Esc closes it. The full record
 * stays one click away ("Open full record").
 */
export function CandidatePanel({ sessionId, examId, onClose, feeds, viewing, onStartViewing, liveLink }: {
  sessionId: string; examId: string; onClose: () => void;
  /** Live feeds from the wall; absent outside the Live tab. */ feeds?: PanelFeeds;
  /** Whether live viewing is on (feeds show placeholders until it is). */ viewing?: boolean; onStartViewing?: () => void;
  /** Where to watch this candidate live, when the panel is not on the Live tab. */ liveLink?: string;
}) {
  const record = useCandidateRecord(sessionId);
  const { detail, session } = record;
  const ref = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  React.useEffect(() => { ref.current?.focus({ preventScroll: true }); }, [sessionId]);
  const name = detail.data?.candidate?.display_name || (detail.data ? "Unnamed candidate" : "Candidate");
  return <aside ref={ref} className="candidate-panel" aria-label={`Candidate ${name}`} tabIndex={-1}>
    <header className="candidate-panel-header">
      <div className="candidate-panel-title"><h2 title={name}>{name}</h2>
        <small>{[detail.data?.candidate?.student_external_id, `Ref ${shortReference(sessionId)}`].filter(Boolean).join(" · ")}</small></div>
      <Link className="button button-small" to={candidateRecordPath(examId, sessionId)}>Open full record</Link>
      <button className="icon-button" aria-label="Close candidate panel (Esc)" onClick={onClose}><Icon name="close" size={16}/></button>
    </header>
    <div className="candidate-panel-body">
      <ErrorNotice error={detail.error} retry={detail.retry}/><ErrorNotice error={record.error}/>
      {record.notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{record.notice}</span></div>}
      {feeds ? <>
        {!viewing && <div className="notice" role="status"><Icon name="live"/><span>Live viewing is off. The feeds appear when it is on.</span>{onStartViewing && <button className="button-small button-primary" onClick={onStartViewing}>Start live viewing</button>}</div>}
        <div className={`panel-feeds ${feeds.phoneFront ? "has-four" : ""}`}>
          <PanelFeed label="Screen" feed={feeds.screen}/><PanelFeed label="Webcam" feed={feeds.webcam}/>
          <PanelFeed label="Phone – desk view" feed={feeds.phone}/>{feeds.phoneFront && <PanelFeed label="Phone – room view" feed={feeds.phoneFront}/>}
        </div></>
        : liveLink && <p className="panel-caption"><Link className="text-link" to={liveLink}>Watch this candidate live</Link> to see their screen, webcam and phone.</p>}
      {detail.loading && !detail.data ? <Loading label="Loading candidate…"/> : session && <>
        <dl className="panel-states">
          <div><dt>Requested</dt><dd><Status value={session.desired}/></dd></div>
          <div><dt>Laptop reports</dt><dd><Status value={session.observed}/></dd></div>
          <div><dt>Connection</dt><dd><Status value={session.connectivity}/></dd></div>
        </dl>
        {record.stateNotice && <div className={record.stateNotice.tone === "warning" ? "notice notice-warning" : "notice"} role="status"><Icon name="alert"/><span>{record.stateNotice.text}</span></div>}
        <section className="panel-section" aria-label="Actions"><h3>Actions</h3><CandidateControls record={record}/></section>
        <section className="panel-section" aria-label="Recent events"><h3>Recent events <Link className="text-link" to={candidateRecordPath(examId, sessionId)}>All events and evidence</Link></h3>
          <CandidateTimeline record={record} limit={12}/></section>
      </>}
    </div>
    {record.dialogs}
  </aside>;
}
