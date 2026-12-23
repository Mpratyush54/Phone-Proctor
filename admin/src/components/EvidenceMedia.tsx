import React from "react";
import { api } from "../api/client";
import { CLIP_STARTS_AT_FLAG, checkVideos, clipStatusText, clipTitle, flagName, orderClips, playable, stillCaption, stillLabel, stillsConsentNote, type EvidenceClip, type EvidenceStill, type SessionEvidence } from "../evidence";
import { EmptyState, ErrorNotice, Icon, Loading, useResource } from "./ui";
import "./evidence.css";

/**
 * Flag stills and evidence clips (#107). Stills load through the authorized thumbnail route and
 * clips through /api/v1/media/:id/clip; the server records every view in the access log. Nothing
 * loads until it is on screen (stills) or played (clips: preload="none").
 */

/** One flag still: thumbnail with a visible caption, an error state, and an in-page viewer. */
function Still({ still, flag, onOpen }: { still: EvidenceStill; flag: string; onOpen: () => void }) {
  const [failed, setFailed] = React.useState(false);
  const label = stillLabel(still, flag);
  return <li><figure className="evidence-still">
    {failed ? <div className="evidence-still-error" role="img" aria-label={`${label}: could not be loaded`}><Icon name="alert" size={16}/><span>Frame couldn't be loaded</span></div>
      : <button type="button" className="evidence-still-open" onClick={onOpen} aria-label={`View ${label}`}>
        <img src={still.url} alt="" loading="lazy" onError={() => setFailed(true)}/></button>}
    <figcaption title={`${flag} · ${stillCaption(still)}`}><strong>{flag}</strong><span>{stillCaption(still)}</span></figcaption>
  </figure></li>;
}

/** Full-size still in a dialog, so the frame opens in the console (the view is still logged by the server). */
function StillViewer({ still, flag, onClose }: { still: EvidenceStill; flag: string; onClose: () => void }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  return <dialog ref={ref} className="confirm-dialog evidence-viewer" aria-label={stillLabel(still, flag)} onCancel={(e) => { e.preventDefault(); onClose(); }}
    onClick={(e) => { if (e.target === ref.current) onClose(); }}>
    <h2>{flag}</h2><p>{stillCaption(still)}</p>
    {failed ? <div className="evidence-still-error is-large" role="status"><Icon name="alert" size={18}/><span>This frame couldn't be loaded. Try again later.</span></div>
      : <img src={still.url} alt={stillLabel(still, flag)} onError={() => setFailed(true)}/>}
    <div className="dialog-actions"><button onClick={onClose} autoFocus>Close</button></div>
  </dialog>;
}

export function StillStrip({ stills, fallbackFlag }: { stills: EvidenceStill[]; fallbackFlag?: string }) {
  const [open, setOpen] = React.useState<EvidenceStill | null>(null);
  if (!stills.length) return null;
  const flagOf = (still: EvidenceStill) => flagName(still.type ?? fallbackFlag, still.details, still.stream ?? undefined);
  return <>
    <ul className="evidence-stills" aria-label="Frames that raised the flag">
      {stills.map((still) => <Still key={still.asset_id} still={still} flag={flagOf(still)} onOpen={() => setOpen(still)}/>)}
    </ul>
    {open && <StillViewer still={open} flag={flagOf(open)} onClose={() => setOpen(null)}/>}
  </>;
}

export function ClipPlayer({ clip }: { clip: EvidenceClip }) {
  const kind = playable(clip);
  const title = clipTitle(clip);
  return <figure className={`evidence-clip ${kind ? "" : "is-pending"}`}>
    {kind === "video" && <video controls preload="none" src={clip.url!} aria-label={title}/>}
    {kind === "audio" && <audio controls preload="none" src={clip.url!} aria-label={title}/>}
    {!kind && <div className="evidence-clip-placeholder" role="status">{clipStatusText(clip)}</div>}
    <figcaption>{title}</figcaption>
  </figure>;
}

/** The clips of one queue item, with the forward-only notice. */
export function ClipList({ clips }: { clips: EvidenceClip[] }) {
  if (!clips.length) return null;
  return <div className="evidence-clips-block">
    <div className="evidence-clips">{orderClips(clips).map((clip) => <ClipPlayer key={clip.id} clip={clip}/>)}</div>
    {clips.some((clip) => clip.reason === "flag") && <p className="field-help">{CLIP_STARTS_AT_FLAG}</p>}
  </div>;
}

/** "Recorded evidence" on the candidate page: flag stills, flag clips and the recorded checks. */
export function EvidencePanel({ sessionId }: { sessionId: string }) {
  const evidence = useResource<SessionEvidence>(() => api(`/api/v1/sessions/${sessionId}/evidence`), [sessionId]);
  React.useEffect(() => { const timer = setInterval(evidence.refresh, 15_000); return () => clearInterval(timer); }, [sessionId]);
  const data = evidence.data;
  const flagClips = data?.clips.filter((clip) => clip.reason === "flag") ?? [];
  const checks = checkVideos(data?.clips ?? []);
  const consent = stillsConsentNote(data?.stills_without_consent);
  return <section className="panel evidence-panel" aria-labelledby="evidence-heading">
    <div className="panel-heading"><div><h2 id="evidence-heading">Recorded evidence</h2>
      <p>Frames that raised a flag, clips recorded from each flag onward, and video of the recorded checks. Every view is logged.</p></div></div>
    <ErrorNotice error={evidence.error} retry={evidence.retry}/>
    {evidence.loading && !data ? <Loading label="Loading evidence…"/>
      : data && !data.stills.length && !data.clips.length ? consent ? <EmptyState icon="lock" title="No stills kept" description={consent}/>
        : <EmptyState title="Nothing recorded"
        description={data.clips_enabled ? "Stills and clips appear here when an automatic check flags this candidate, and check videos once the candidate does the recorded checks."
          : "Stills appear here when an automatic check flags this candidate. Clips and check videos are not set up on this exam service."}/>
      : data && <div className="evidence-sections">
        {consent && <p className="field-help">{consent}</p>}
        {data.stills.length > 0 && <div><h3>Flag stills</h3><StillStrip stills={data.stills}/></div>}
        {flagClips.length > 0 && <div><h3>Flag clips</h3><ClipList clips={flagClips}/></div>}
        {checks.length > 0 && <div><h3>Recorded checks</h3>{checks.map((group) => <div key={group.step} className="evidence-check">
          <h4>{group.title}</h4><div className="evidence-clips">{group.clips.map((clip) => <ClipPlayer key={clip.id} clip={clip}/>)}</div></div>)}</div>}
      </div>}
  </section>;
}
