import React from "react";
import { Link } from "react-router-dom";
import type { RemoteVideoTrack } from "livekit-client";
import { EmptyState, Icon } from "./ui";
import { plural } from "../labels";
import { flaggedFirst } from "../queue";
import { seatState } from "../desk-status";
import { RECOVERY_SIGNALS, badgeText, tileProblems, type TileBadge } from "../attention";
import { tileChecks, type ChecksSummary } from "../checks";
import { wallSignals } from "../wall-alerts";
import { SLOT_LABELS } from "../livekit-view";
import { TILE_MIN_WIDTH, type TileSize } from "../navigation";
import "./checks.css";
import "./proctor-desk.css";

/** An exam-wide open item (no candidate) for the Alerts rail (#134). */
export type WallSystemAlert = { id: string; headline: string; text: string };

export type WallFeed = {
  image?: string;
  preview?: React.ReactNode;
  /** The live video track, so the candidate panel can show it large in its own element. */
  track?: RemoteVideoTrack;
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

/** A tile needs attention: an open queue item, or a live problem that has not recovered. */
export const seatNeedsAttention = (seat: Pick<WallSeat, "badge" | "observations">) => !!seat.badge || !!seat.observations?.some(({ label }) => !RECOVERY_SIGNALS.test(label));

function WallEmpty({ rosterCount, setupLink }: { rosterCount?: number; setupLink?: string }) {
  const action = setupLink ? <Link className="button" to={setupLink}>Go to Setup</Link> : undefined;
  if (rosterCount === 0) return <EmptyState large icon="people" title="No candidates on the roster" description="Add candidates and give them sign-in details in Setup." action={action}/>;
  if (rosterCount) return <EmptyState large icon="people" title="No one has joined yet"
    description={`${plural(rosterCount, "candidate is", "candidates are")} on the roster. Each appears here after signing in to the Phone-Proctor app.`} action={action}/>;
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
        : feed.preview || <div className="wall-feed-empty"><Icon name={column === "Screen" ? "exams" : column.startsWith("Phone") ? "phone" : "people"} size={17}/><span>{feed.image ? "Image unavailable" : feed.message}</span></div>}
    </div>
  </div>;
}

const SIZES: { id: TileSize; label: string }[] = [{ id: "s", label: "S" }, { id: "m", label: "M" }, { id: "l", label: "L" }];

/**
 * The Live tab: one slim status bar, the candidate wall filling the rest, alerts in a collapsible
 * right rail (never over the wall), and the selected candidate's panel on the right.
 */
export function ProctorWall({ seats: rosterSeats, actions, chips, menu, status, referenceTime, rosterCount, setupLink, queueLink, attention, systemAlerts = [],
  size = "m", onSize, attentionOnly = false, onAttentionOnly, railOpen = true, onRail, selected, onSelect, renderPanel }: {
  seats: WallSeat[]; actions?: React.ReactNode; status: string; referenceTime?: number;
  /** Status chips (joined, in exam, needs attention) at the start of the bar. */ chips?: React.ReactNode; menu?: React.ReactNode;
  /** Candidates on the exam's roster, for the empty state. */ rosterCount?: number; setupLink?: string; queueLink?: string;
  /** The exam's "Needs attention" count (attention.ts), so Alerts agrees with the header and the Flags tab (#134). */ attention?: number;
  /** Exam-wide open items, listed first under Alerts. */ systemAlerts?: WallSystemAlert[];
  size?: TileSize; onSize?: (size: TileSize) => void; attentionOnly?: boolean; onAttentionOnly?: (on: boolean) => void;
  railOpen?: boolean; onRail?: (open: boolean) => void;
  /** The candidate whose panel is open (their tile is highlighted and watched at full quality). */ selected?: string; onSelect?: (id?: string) => void;
  renderPanel?: (seat: WallSeat | undefined) => React.ReactNode }) {
  // Candidates with an open queue item first (most urgent first), then by risk, then roster order.
  const seats = React.useMemo(() => {
    const order = { bad: 3, warning: 2, info: 1 } as const;
    const ranked = flaggedFirst(rosterSeats);
    return ranked.map((seat, index) => ({ seat, index })).sort((a, b) => (b.seat.badge ? order[b.seat.badge.tone] : 0) - (a.seat.badge ? order[a.seat.badge.tone] : 0) || a.index - b.index).map(({ seat }) => seat);
  }, [rosterSeats]);
  const [dismissed, setDismissed] = React.useState<Record<string, number>>({});
  const seatRefs = React.useRef(new Map<string, HTMLElement>());
  // Problems from the last two minutes, not dismissed; recoveries are never alerts (wall-alerts.ts, #145).
  const { recent } = wallSignals(seats, referenceTime, dismissed);
  // The Alerts count is "Needs attention" (attention.ts): the exam's open queue items, exam-wide ones
  // included (#134). Recent live signals are listed under it but not counted: the queue owns the count.
  const queued = seats.filter((seat) => seat.badge);
  const alertCount = attention ?? systemAlerts.length + queued.reduce((sum, seat) => sum + seat.badge!.count, 0);
  const listed = systemAlerts.length + queued.length + recent.length;
  const dismiss = (alert: (typeof recent)[number]) => setDismissed((current) => ({ ...current, [alert.key]: alert.observation.at }));
  const shown = attentionOnly ? seats.filter(seatNeedsAttention) : seats;
  const select = (id: string) => {
    onSelect?.(id);
    requestAnimationFrame(() => seatRefs.current.get(id)?.scrollIntoView({ block: "nearest" }));
  };
  const panelOpen = !!selected && !!renderPanel;

  return <section className={`proctor-wall ${panelOpen ? "has-panel" : railOpen ? "has-rail" : ""}`} aria-label="Candidate observation wall">
    <header className="wall-statusbar">
      <div className="wall-chips">{chips}</div>
      <div className="wall-tools">
        <span role="status" className={`wall-status ${status === "Viewing off" ? "sr-only" : ""}`}>{status}</span>
        {actions}
        <div className="segmented" role="group" aria-label="Tile size">{SIZES.map((option) => <button key={option.id} aria-pressed={size === option.id} className={size === option.id ? "is-on" : ""} onClick={() => onSize?.(option.id)} title={`${option.label === "S" ? "Small" : option.label === "M" ? "Medium" : "Large"} tiles`}>{option.label}</button>)}</div>
        <label className="toggle-chip"><input type="checkbox" checked={attentionOnly} onChange={(e) => onAttentionOnly?.(e.target.checked)}/>Needs attention only</label>
        {menu}
        {!panelOpen && !railOpen && <button className="button-small" aria-expanded={railOpen} aria-controls="wall-alerts" onClick={() => onRail?.(!railOpen)}><Icon name="alert" size={15}/>Alerts <span className="wall-count">{alertCount}</span></button>}
      </div>
    </header>
    <div className="wall-body">
      <div className="wall-scroll">
        {seats.length ? shown.length ? <ol className="wall-grid" style={{ "--tile-min": `${TILE_MIN_WIDTH[size]}px` } as React.CSSProperties}>{shown.map((seat, index) => {
          const isSelected = selected === seat.id;
          const hasObservations = !!seat.observations?.length;
          const problem = seatNeedsAttention(seat);
          return <li key={seat.id} className={`wall-seat ${isSelected ? "is-focused" : ""} ${problem ? "has-observation" : ""}`}>
            <article ref={(node) => { if (node) seatRefs.current.set(seat.id, node); else seatRefs.current.delete(seat.id); }} tabIndex={-1} aria-label={seat.name}
              onClick={(event) => { if (!(event.target as Element).closest("a, button")) select(seat.id); }}>
              <header className="wall-seat-header"><span className="wall-seat-number">{String(index + 1).padStart(2, "0")}</span>
                <h3 title={seat.name}><button className="wall-seat-name" aria-pressed={isSelected} onClick={() => isSelected ? onSelect?.(undefined) : select(seat.id)} aria-label={`${isSelected ? "Close" : "Open"} ${seat.name}`}>{seat.name}</button></h3>
                <ChecksBadge summary={seat.checks}/>{seat.badge && <span className={`status status-${seat.badge.tone} wall-seat-badge`} title={`Open in the queue: ${badgeText(seat.badge)}`}><span aria-hidden="true"/>{badgeText(seat.badge)}</span>}</header>
              <div className={`wall-feeds ${seat.phoneFront ? "has-room-view" : ""}`}><Feed label="Screen" feed={seat.screen}/><Feed label="Webcam" feed={seat.webcam}/><Feed label={SLOT_LABELS.phone} feed={seat.phone}/>
                {seat.phoneFront && <Feed label={SLOT_LABELS.phoneFront} feed={seat.phoneFront}/>}</div>
              <footer className="wall-seat-footer"><span className="wall-seat-state">{seat.badge
                // Open queue items decide the footer (#134): a later "restored" event is not all clear.
                ? <span className="wall-observation" title={`Open in the queue: ${tileProblems(seat.badge)}`}><Icon name="alert" size={14}/> {tileProblems(seat.badge)}</span>
                : hasObservations ? seat.observations!.map(({ label }) => RECOVERY_SIGNALS.test(label)
                  ? <span key={label} className="wall-observation is-recovered">{label}</span>
                  : <span key={label} className="wall-observation"><Icon name="alert" size={14}/> {label}</span>) : seatState(seat)}</span></footer>
            </article>
          </li>;
        })}</ol> : <EmptyState icon="check" title="No one needs attention" description="Every candidate on the wall looks fine right now. Turn off “Needs attention only” to see everyone."/>
          : <WallEmpty rosterCount={rosterCount} setupLink={setupLink}/>}
      </div>
      {panelOpen ? <div className="wall-side">{renderPanel!(seats.find((seat) => seat.id === selected))}</div>
        : railOpen && <aside id="wall-alerts" className="wall-side wall-rail" aria-label="Alerts">
          <div className="wall-rail-heading"><strong>Alerts</strong><span className="wall-count">{alertCount}</span><button className="icon-button" aria-label="Close alerts" onClick={() => onRail?.(false)}><Icon name="close" size={16}/></button></div>
          {listed ? <>{systemAlerts.length + queued.length > 0 && <><p className="wall-alert-subheading">Flags waiting · {plural(alertCount, "open item")}</p><ul>
            {systemAlerts.map((alert) => <li key={`system:${alert.id}`} className="is-system"><div><strong>{alert.headline}</strong><p>{alert.text}</p></div>
              {queueLink && <Link className="button button-small" to={`${queueLink}#item-${alert.id}`}>Open flag</Link>}</li>)}
            {queued.map((seat) => <li key={`queue:${seat.id}`}><button className="wall-alert-main" onClick={() => select(seat.id)}><strong>{seat.name}</strong><p>{badgeText(seat.badge!)}: {tileProblems(seat.badge!)}</p></button>
              {queueLink && <Link className="button button-small" to={`${queueLink}#item-${seat.badge!.itemId}`}>Open flag</Link>}</li>)}</ul></>}
            {recent.length > 0 && <><p className="wall-alert-subheading">Recent live signals</p><ul>
            {recent.map((alert) => <li key={alert.key}><button className="wall-alert-main" onClick={() => { dismiss(alert); select(alert.seat.id); }}><strong>{alert.seat.name}</strong><p>{alert.observation.label}</p></button>
              <button className="icon-button" aria-label={`Dismiss: ${alert.seat.name}, ${alert.observation.label}`} onClick={() => dismiss(alert)}><Icon name="close" size={14}/></button></li>)}</ul></>}</>
            : <p className="wall-rail-empty">No alerts right now.</p>}
        </aside>}
    </div>
  </section>;
}
