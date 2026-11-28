import React from "react";
import { api } from "../api/client";
import { CLIP_STARTS_AT_FLAG, checkVideos, clipStatusText, clipTitle, flagName, orderClips, playable, stillLabel, type EvidenceClip, type EvidenceStill, type SessionEvidence } from "../evidence";
import { EmptyState, ErrorNotice, Loading, useResource } from "./ui";
import "./evidence.css";

/**
 * Flag stills and evidence clips (#107). Stills load through the authorized thumbnail route and
 * clips through /api/v1/media/:id/clip; the server records every view in the access log. Nothing
 * loads until it is on screen (stills) or played (clips: preload="none").
 */

export function StillStrip({ stills, fallbackFlag }: { stills: EvidenceStill[]; fallbackFlag?: string }) {
  if (!stills.length) return null;
  return <ul className="evidence-stills" aria-label="Frames that raised the flag">
    {stills.map((still) => {
      const label = stillLabel(still, flagName(still.type ?? fallbackFlag));
      return <li key={still.asset_id}><a href={still.url} target="_blank" rel="noreferrer" aria-label={`Open ${label}`}>
        <img src={still.url} alt={label} loading="lazy"/></a></li>;
    })}
  </ul>;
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
  return <section className="panel evidence-panel" aria-labelledby="evidence-heading">
    <div className="panel-heading"><div><h2 id="evidence-heading">Recorded evidence</h2>
      <p>Frames that raised a flag, clips recorded from each flag onward, and video of the recorded checks. Every view is logged.</p></div></div>
    <ErrorNotice error={evidence.error} retry={evidence.retry}/>
    {evidence.loading && !data ? <Loading label="Loading evidence…"/>
      : data && !data.stills.length && !data.clips.length ? <EmptyState title="Nothing recorded"
        description={data.clips_enabled ? "Stills and clips appear here when an automatic check flags this candidate, and check videos once the candidate does the recorded checks."
          : "Stills appear here when an automatic check flags this candidate. Clips and check videos are not set up on this exam service."}/>
      : data && <div className="evidence-sections">
        {data.stills.length > 0 && <div><h3>Flag stills</h3><StillStrip stills={data.stills}/></div>}
        {flagClips.length > 0 && <div><h3>Flag clips</h3><ClipList clips={flagClips}/></div>}
        {checks.length > 0 && <div><h3>Recorded checks</h3>{checks.map((group) => <div key={group.step} className="evidence-check">
          <h4>{group.title}</h4><div className="evidence-clips">{group.clips.map((clip) => <ClipPlayer key={clip.id} clip={clip}/>)}</div></div>)}</div>}
      </div>}
  </section>;
}
