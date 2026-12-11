import React from "react";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { SLOT_LABELS, healthBadge, slotHealth, tileKey } from "../livekit-view";
import { LiveTile, useLiveKitDesk, type LiveKitDesk } from "./LiveKitView";
import { useResource } from "./ui";
import "./proctor-desk.css";

type ExamMedia = { media_available?: boolean; media_transport?: string };
const SLOTS = ["phone", "phoneFront"] as const;

/** One of the phone's two cameras, live, with its own label and stream state. */
function PhoneSlot({ desk, sessionId, slot }: { desk: LiveKitDesk; sessionId: string; slot: (typeof SLOTS)[number] }) {
  const tile = desk.tile(sessionId, slot);
  const label = SLOT_LABELS[slot];
  const health = slotHealth(slot, { room: desk.state, published: tile.published, layer: tile.layer, hasTrack: !!tile.track, muted: tile.muted });
  const shown = healthBadge[health];
  // Phones without a usable second camera publish only the desk view.
  const message = slot === "phoneFront" && health === "waiting" ? "No room view from this phone yet" : shown.message;
  return <figure className="phone-camera-slot">
    <figcaption><span>{label}</span>{shown.badge && <span className={`wall-feed-badge ${shown.tone ? `is-${shown.tone}` : ""}`}>{shown.badge}</span>}</figcaption>
    <div className="phone-camera-scene">
      <LiveTile desk={desk} tileId={tileKey(sessionId, slot)} track={health === "live" ? tile.track : undefined} label={label} message={message}/>
    </div>
  </figure>;
}

/**
 * The candidate's phone cameras live (#115): the desk view (front camera: the candidate, desk and
 * laptop screen) and the room view (back camera), each in its own slot. Most phones show the room view only in short
 * glances; between them its slot reads "Room view: glances only". Shown only when the exam uses
 * live media and the viewer may watch; it connects only when asked to.
 */
export function PhoneCameras({ examId, sessionId, active }: { examId: string; sessionId: string; active: boolean }) {
  const auth = useAuth();
  const canWatch = auth.can("session.live_view");
  const exam = useResource<ExamMedia>(() => canWatch ? api(`/api/v1/exams/${examId}`) : Promise.resolve({}), [examId, canWatch]);
  const livekit = exam.data?.media_available === true && exam.data.media_transport === "livekit";
  const [watching, setWatching] = React.useState(false);
  const desk = useLiveKitDesk(examId, livekit && canWatch && active && watching);
  React.useEffect(() => { desk?.configure([sessionId], sessionId); });
  if (!livekit || !canWatch || !active) return null;
  return <div className="phone-cameras">
    <div className="panel-heading"><div><h2>Phone cameras</h2><p>Live from the candidate's paired phone: the desk view, and the room view when the phone has one.</p></div>
      <button className={watching ? "button-danger-quiet" : undefined} onClick={() => setWatching(!watching)}>{watching ? "Stop watching" : "Watch phone cameras"}</button></div>
    {watching && desk && <>
      <p className="muted" role="status">{desk.state === "connected" ? "" : "Connecting live video…"}</p>
      <div className="phone-camera-slots">{SLOTS.map((slot) => <PhoneSlot key={slot} desk={desk} sessionId={sessionId} slot={slot}/>)}</div>
    </>}
  </div>;
}
