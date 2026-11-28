import React from "react";
import { Link } from "react-router-dom";
import { EmptyState, Icon } from "./ui";
import { plural, statusLabel } from "../labels";
import { flaggedFirst } from "../queue";
import { joinedLabel, seatState } from "../desk-status";
import { badgeText, type TileBadge } from "../attention";
import { tileChecks, type ChecksSummary } from "../checks";
import "./checks.css";
import "./proctor-desk.css";

export type WallFeed = {
  image?: string;
  preview?: React.ReactNode;
  message: string;
  badge?: string;
  tone?: "good" | "attention";
  /** Overrides the column's label (the live phone desk view reads "Phone – desk view"). */
  label?: string;
};
type Observation = { label: string; at: number };
export type WallSeat = {
  id: string;
  name: string;
  state: string;
  connection?: string;
  screen: WallFeed;
  webcam: WallFeed;
  phone: WallFeed;
  /** The phone's room view (front camera, #115), when it publishes one. */
  phoneFront?: WallFeed;
  observations?: Observation[];
  details?: string;
  /** Server-side risk score (AI checks); flagged candidates sort to the front of the wall. */
  risk?: number;
  /** Checks before the exam (x of y passed; needs review highlighted). */
  checks?: ChecksSummary;
  /** The candidate's open queue items (attention.ts): severity and count. */
  badge?: TileBadge;
};

function WallEmpty({ rosterCount, setupLink }: { rosterCount?: number; setupLink?: string }) {
  const action = setupLink ? <Link className="button" to={setupLink}>Go to Exam setup</Link> : undefined;
  if (rosterCount === 0) return <EmptyState large icon="people" title="No candidates on the roster" description="Import candidates and issue each one a laptop token in Exam setup." action={action}/>;
  if (rosterCount) return <EmptyState large icon="people" title="No one has joined yet"
    description={`${plural(rosterCount, "candidate is", "candidates are")} on the roster. Each appears here after connecting from the installed app with a laptop token from Exam setup.`} action={action}/>;
  return <EmptyState large title="No candidates yet" description="Candidates appear here as they join this exam on their laptops."/>;
}

function ChecksBadge({ summary }: { summary?: ChecksSummary }) {
  const shown = tileChecks(summary);
  if (!shown) return null;
  return <span className={`wall-checks ${shown.attention ? "is-attention" : summary!.ready ? "is-done" : ""}`} title={shown.label} aria-label={shown.label}>
    {shown.attention && <Icon name="alert" size={12}/>}Checks {shown.text}</span>;
}

function Feed({ label: column, feed }: { label: string; feed: WallFeed }) {
  const [failedImage, setFailedImage] = React.useState<string>();
  const image = feed.image !== failedImage ? feed.image : undefined;
  const label = feed.label || column;
  return <div className="wall-feed">
    <div className="wall-feed-header"><span className="wall-feed-label" title={label}>{label}</span>{feed.badge && <span className={`wall-feed-badge ${feed.tone ? `is-${feed.tone}` : ""}`}>{feed.badge}</span>}</div>
    <div className="wall-feed-scene">
      {image ? <img src={image} loading="lazy" decoding="async" draggable={false} alt={`${label} preview`} onError={() => setFailedImage(image)}/>
        : feed.preview || <div className="wall-feed-empty"><Icon name={column === "Screen" ? "exams" : column === "Phone" ? "lock" : "people"} size={17}/><span>{feed.image ? "Image unavailable" : feed.message}</span></div>}
    </div>
  </div>;
}

export function ProctorWall({ seats: rosterSeats, actions, status, description, referenceTime, onFocusChange, rosterCount, setupLink, queueLink }: { seats: WallSeat[]; actions?: React.ReactNode; status: string; description: string; referenceTime?: number; onFocusChange?: (id?: string) => void;
  /** Candidates on the exam's roster, so the count reads "2 of 3 joined". */ rosterCount?: number; setupLink?: string; queueLink?: string }) {
  // Candidates with an open queue item first (most urgent first), then by risk, then roster order.
  const seats = React.useMemo(() => {
    const order = { bad: 3, warning: 2, info: 1 } as const;
    const ranked = flaggedFirst(rosterSeats);
    return ranked.map((seat, index) => ({ seat, index })).sort((a, b) => (b.seat.badge ? order[b.seat.badge.tone] : 0) - (a.seat.badge ? order[a.seat.badge.tone] : 0) || a.index - b.index).map(({ seat }) => seat);
  }, [rosterSeats]);
  const [focused, setFocused] = React.useState<string>();
  // The live view subscribes the opened candidate at the top simulcast layer.
  React.useEffect(() => { onFocusChange?.(focused); }, [focused]);
  const [showAlerts, setShowAlerts] = React.useState(false);
  const [dismissed, setDismissed] = React.useState<Record<string, number>>({});
  const seatRefs = React.useRef(new Map<string, HTMLElement>());
  const alerts = seats.flatMap((seat) => (seat.observations ?? []).map((observation) => ({
    seat, observation, key: `${seat.id}:${observation.label}`,
  }))).sort((a, b) => b.observation.at - a.observation.at);
  // The Alerts list counts what still needs someone: open queue items, then recent live signals.
  const queued = seats.filter((seat) => seat.badge);
  const alertCount = queued.length + alerts.length;
  const pending = alerts.filter(({ observation, key }) => (referenceTime == null || observation.at >= referenceTime - 2 * 60_000) && dismissed[key] !== observation.at);
  const latest = pending[0];
  const dismiss = (alert: (typeof alerts)[number]) => setDismissed((current) => ({ ...current, [alert.key]: alert.observation.at }));
  const focusSeat = (id: string) => {
    setFocused(id);
    requestAnimationFrame(() => {
      seatRefs.current.get(id)?.focus({ preventScroll: true });
      seatRefs.current.get(id)?.scrollIntoView({ block: "nearest" });
    });
  };

  return <section className="proctor-wall" aria-label="Candidate observation wall">
    <header className="wall-toolbar">
      <div><div className="wall-title"><h2>Candidates</h2><span className="wall-count">{rosterCount == null ? seats.length : joinedLabel(seats.length, rosterCount)}</span></div><p>{description}</p></div>
      <div className="wall-tools"><span role="status" className="wall-status">{status}</span>
        <button onClick={() => setShowAlerts(!showAlerts)} aria-expanded={showAlerts} aria-controls="wall-review-alerts"><Icon name="alert" size={16}/> Alerts <span className="wall-count">{alertCount}</span></button>{actions}
      </div>
    </header>
    <div className="wall-alert-area">
      {latest && !showAlerts && <aside className="wall-popup" aria-label="Latest alert">
        <span className="wall-alert-icon"><Icon name="alert" size={17}/></span>
        <div role="status"><strong>{latest.seat.name}</strong><p>{latest.observation.label}</p>{pending.length > 1 && <p>{plural(pending.length - 1, "more alert")}</p>}</div>
        <button className="button-small" onClick={() => { dismiss(latest); focusSeat(latest.seat.id); }}>View candidate</button>
        <button className="icon-button" aria-label="Dismiss latest alert" onClick={() => dismiss(latest)}><Icon name="close" size={16}/></button>
      </aside>}
      {showAlerts && <section id="wall-review-alerts" className="wall-alert-list" aria-label="Alerts">
        <div className="wall-alert-list-heading"><strong>Alerts</strong><button className="icon-button" aria-label="Close alerts" onClick={() => setShowAlerts(false)}><Icon name="close" size={16}/></button></div>
        {alertCount ? <ul>{queued.map((seat) => <li key={`queue:${seat.id}`}><div><strong>{seat.name}</strong><p>{badgeText(seat.badge!)}: waiting in the queue</p></div>
          {queueLink ? <Link className="button button-small" to={queueLink}>Open queue</Link> : <button className="button-small" onClick={() => { setShowAlerts(false); focusSeat(seat.id); }}>View candidate</button>}</li>)}
          {alerts.map((alert) => <li key={alert.key}><div><strong>{alert.seat.name}</strong><p>{alert.observation.label}</p></div><button className="button-small" onClick={() => { setShowAlerts(false); dismiss(alert); focusSeat(alert.seat.id); }}>View candidate</button></li>)}</ul>
          : <p>No alerts right now.</p>}
      </section>}
    </div>
    {seats.length ? <ol className="wall-grid">{seats.map((seat, index) => {
      const expanded = focused === seat.id;
      const hasObservations = !!seat.observations?.length;
      return <li key={seat.id} className={`wall-seat ${expanded ? "is-focused" : ""} ${hasObservations || seat.badge ? "has-observation" : ""}`}>
        <article ref={(node) => { if (node) seatRefs.current.set(seat.id, node); else seatRefs.current.delete(seat.id); }} tabIndex={-1} aria-label={seat.name}>
          <header className="wall-seat-header"><span className="wall-seat-number">{String(index + 1).padStart(2, "0")}</span><h3 title={seat.name}>{seat.name}</h3><ChecksBadge summary={seat.checks}/>{seat.badge && <span className={`status status-${seat.badge.tone} wall-seat-badge`} title={`Open in the queue: ${badgeText(seat.badge)}`}><span aria-hidden="true"/>{badgeText(seat.badge)}</span>}</header>
          <div className={`wall-feeds ${seat.phoneFront ? "has-room-view" : ""}`}><Feed label="Screen" feed={seat.screen}/><Feed label="Webcam" feed={seat.webcam}/><Feed label="Phone" feed={seat.phone}/>
            {seat.phoneFront && <Feed label="Phone" feed={seat.phoneFront}/>}</div>
          <footer className="wall-seat-footer"><span className="wall-seat-state">{hasObservations ? seat.observations!.map(({ label }) => <span key={label} className="wall-observation"><Icon name="alert" size={14}/> {label}</span>) : seatState(seat)}</span>
            {expanded && seat.details && <Link className="wall-details" to={seat.details}>Open candidate</Link>}
            <button className="button-small" aria-expanded={expanded} onClick={() => expanded ? setFocused(undefined) : focusSeat(seat.id)} aria-label={`${expanded ? "Collapse" : "Enlarge"} ${seat.name}`}>{expanded ? "Collapse" : "Enlarge"}</button></footer>
        </article>
      </li>;
    })}</ol> : <WallEmpty rosterCount={rosterCount} setupLink={setupLink}/>}
  </section>;
}
