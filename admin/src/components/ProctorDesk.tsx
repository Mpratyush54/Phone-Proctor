import React from "react";
import { api } from "../api/client";
import type { Snapshot } from "../stream";
import { needsRefresh, usePush } from "../push";
import { ProctorWall, type WallFeed, type WallSeat, type WallSystemAlert } from "./ProctorWall";
import { ErrorNotice, Icon } from "./ui";
import { statusLabel } from "../labels";
import { LiveTile, useLiveKitDesk, type LiveKitDesk } from "./LiveKitView";
import { coveredSessions, mediaHeader, newlyReceiving, receivingNow, type MediaReport } from "../live-desk-media";
import { SLOT_LABELS, healthBadge, slotHealth, streamKey, tileKey, type Slot } from "../livekit-view";
import type { TileBadge } from "../attention";

export const LIVE_ROOM_LIMIT = 100;
/** Live desk read cadence while push is down; the lease heartbeat while it is live; the minimum spacing of pushed wake-ups. */
const POLL_MS = 1250, HEARTBEAT_MS = 2500, WAKE_SPACING_MS = 1000;
type Feed = { state: "unavailable" | "waiting" | "live"; at?: number; data?: string };
type Phone = { state: "disabled" | "unavailable" | "not_paired" | "waiting" | "snapshot" | "stale"; url?: string; at?: number; stale_after_s?: number };
type Feeds = { sessionId: string; covered?: boolean; screen: Feed; camera: Feed; phone?: Phone };
type Candidate = Snapshot["sessions"][number];
const observationLabels: Record<string, string> = {
  FACE_ABSENT: "Face not visible", MULTIPLE_FACES: "More than one face visible", OBSERVATION_UNAVAILABLE: "Observation interrupted",
};
const connectionLabels: Record<string, string> = { DISCONNECTED: "Laptop disconnected", RECONNECTED: "Laptop reconnected after an interruption" };
const phoneLabels: Record<string, string> = { PHONE_LOST: "Phone stopped responding", PHONE_RESTORED: "Phone responding again", PHONE_UNPAIRED: "Candidate unpaired their phone" };
const streamNames: Record<string, string> = { "laptop:camera": "Webcam", "laptop:screen_share": "Screen", "laptop:microphone": "Microphone",
  "phone:camera": SLOT_LABELS.phone, "phone:front": SLOT_LABELS.phoneFront };
export function streamLabel(signal: { kind: string; stream?: string }) {
  const name = streamNames[signal.stream || ""] || "A live";
  return signal.kind === "STREAM_LOST" ? `${name} stream stopped` : signal.kind === "STREAM_RESTORED" ? `${name} stream restored` : undefined;
}

export function rosterOrder(sessions: Candidate[]) {
  return [...sessions].sort((a, b) => String(a.display_name || "").localeCompare(String(b.display_name || ""), undefined, { numeric: true }) || a.session_id.localeCompare(b.session_id));
}

function frame(feed?: Feed): WallFeed {
  if (feed?.state === "live" && feed.data) return { image: `data:image/jpeg;base64,${feed.data}`, message: "Frame unavailable", badge: "Preview", tone: "good" };
  return { message: feed?.state === "unavailable" ? "Unavailable" : "Waiting for preview" };
}

function phoneSnapshot(feed: Phone | undefined, now?: number): WallFeed {
  const messages = { disabled: "Disabled by policy", unavailable: "Unavailable", not_paired: "Phone unpaired", waiting: "Waiting for snapshot", snapshot: "Waiting for snapshot", stale: "Snapshot stale" };
  if ((feed?.state === "snapshot" || feed?.state === "stale") && feed.url) {
    const age = now != null && feed.at != null ? Math.max(0, Math.floor((now - feed.at) / 1000)) : 0;
    const time = age < 60 ? `${age}s ago` : `${Math.floor(age / 60)}m ago`;
    return { image: feed.url, message: "Snapshot unavailable", badge: feed.state === "stale" ? `Stale · ${time}` : time, tone: feed.state === "stale" ? "attention" : undefined };
  }
  return { message: feed ? messages[feed.state] : "Waiting for snapshot" };
}

/** A wall tile filled from LiveKit, with its stream health as the badge. The phone's room view
 *  reads "Room view: glances only" while muted between glances (#115). */
function liveFeed(desk: LiveKitDesk, row: Candidate, slot: Slot): WallFeed {
  const tile = desk.tile(row.session_id, slot);
  const label = SLOT_LABELS[slot];
  const signal = row.stream_signal as { kind: string; stream?: string } | undefined;
  const health = slotHealth(slot, { room: desk.state, published: tile.published, layer: tile.layer, hasTrack: !!tile.track, muted: tile.muted,
    lostSignal: signal?.kind === "STREAM_LOST" && signal.stream === streamKey(slot) });
  const shown = healthBadge[health];
  return { label, message: shown.message, badge: shown.badge, tone: shown.tone,
    preview: <LiveTile desk={desk} tileId={tileKey(row.session_id, slot)} track={health === "live" ? tile.track : undefined} label={label} message={shown.message}/> };
}

export function ProctorDesk({ examId, sessions, canWatch, onCoverage, mediaTransport, rosterCount, setupLink, badges, queueLink, attention, systemAlerts }: { examId: string; sessions: Candidate[]; canWatch: boolean; onCoverage?: (sessionIds: string[]) => void; mediaTransport?: string; rosterCount?: number; setupLink?: string;
  /** Open queue items per candidate (attention.ts): the tile's badge. */ badges?: Map<string, TileBadge>; queueLink?: string;
  /** "Needs attention" and the exam-wide items, for the Alerts list (#134). */ attention?: number; systemAlerts?: WallSystemAlert[] }) {
  const [watching, setWatching] = React.useState(false);
  const [focused, setFocused] = React.useState<string>();
  // LiveKit falls back to JPEG previews for this viewing after repeated connection failures.
  const [fallback, setFallback] = React.useState(false);
  const [feeds, setFeeds] = React.useState<Record<string, Feeds>>({});
  const [clock, setClock] = React.useState<{ serverTime: number; receivedAt: number }>();
  const [status, setStatus] = React.useState("Viewing off");
  const [error, setError] = React.useState<unknown>();
  const activeLease = React.useRef<{ route: string; id: string }>();
  const sorted = rosterOrder(sessions);
  const ids = sorted.slice(0, LIVE_ROOM_LIMIT).map((row) => row.session_id).join(",");
  const serverTime = clock && clock.serverTime + (performance.now() - clock.receivedAt);
  const livekit = mediaTransport === "livekit" && !fallback;
  // What LiveKit actually delivers (connected, and whose video arrives). Sent with every lease
  // heartbeat: the server counts coverage only from media that is really flowing (#111).
  const media = React.useRef<MediaReport>();
  const desk = useLiveKitDesk(examId, livekit && watching && canWatch && !!ids, (state) => { media.current = state; });
  React.useEffect(() => { desk?.configure(ids ? ids.split(",") : [], focused); });
  React.useEffect(() => { if (desk?.failed) setFallback(true); });
  React.useEffect(() => { if (!watching) setFallback(false); }, [watching]);
  // Seat metadata and coverage changes are pushed (#93): a change fetches at once, and the lease
  // read below slows to a heartbeat. Frames themselves still come from that read or LiveKit.
  const wake = React.useRef<() => void>();
  const pushed = usePush(watching && canWatch && ids ? { topic: "livedesk", exam_id: examId } : null,
    (event) => { if (needsRefresh(event)) wake.current?.(); }, { intervalMs: POLL_MS });
  const pushLive = React.useRef(false);
  pushLive.current = pushed.live;

  function stopActiveLease() {
    const lease = activeLease.current;
    activeLease.current = undefined;
    if (lease) void api(lease.route, { method: "DELETE", headers: { "X-Live-Desk": lease.id }, keepalive: true }).catch(() => undefined);
  }

  React.useEffect(() => {
    const hidden = () => { if (document.hidden) setWatching(false); };
    document.addEventListener("visibilitychange", hidden);
    return () => { document.removeEventListener("visibilitychange", hidden); stopActiveLease(); };
  }, []);

  React.useEffect(() => {
    if (!watching || !canWatch || !ids) {
      stopActiveLease();
      setFeeds({});
      setStatus("Viewing off");
      onCoverage?.([]);
      return;
    }
    const route = `/api/v1/exams/${examId}/live-desk`;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let after = 0;
    let shown: Feeds[] = [];
    let inFlight = false, woken = false, lastRead = 0, lease = "";
    wake.current = () => {
      if (!lease || controller.signal.aborted) return;
      if (inFlight) { woken = true; return; }
      clearTimeout(timer);
      timer = setTimeout(() => void poll(lease), Math.max(0, WAKE_SPACING_MS - (performance.now() - lastRead)));
    };
    const reported = new Set<string>();
    const failed = (err: unknown) => {
      if (controller.signal.aborted) return;
      setError(err);
      setWatching(false);
      onCoverage?.([]);
    };

    async function poll(lease: string) {
      inFlight = true;
      try {
        const report = receivingNow(livekit, media.current, shown);
        const fresh = newlyReceiving(reported, report);
        if (fresh.length) {
          // Newly visible candidates: a write, so the server can open papers waiting for supervision.
          await api(`${route}/media`, { method: "POST", headers: { "X-Live-Desk": lease }, body: mediaHeader(report),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4800)]) });
          for (const id of fresh) reported.add(id);
        }
        for (const id of [...reported]) if (!report.receiving.includes(id)) reported.delete(id);
        const next: { items: Feeds[]; serverTime: number } = await api(`${route}?after=${after}`, {
          headers: { "X-Live-Desk": lease, "X-Live-Desk-Media": mediaHeader(report) }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4800)]),
        });
        shown = next.items;
        if (controller.signal.aborted) return;
        // A short overlap allows frames decoded concurrently to arrive out of order.
        after = Math.max(0, next.serverTime - 2000);
        setClock({ serverTime: next.serverTime, receivedAt: performance.now() });
        setFeeds((previous) => Object.fromEntries(next.items.map((item) => {
          const old = previous[item.sessionId];
          const merge = (fresh: Feed, saved?: Feed) => fresh.state === "live" && fresh.at === saved?.at && !fresh.data ? { ...fresh, data: saved?.data } : fresh;
          return [item.sessionId, { ...item, screen: merge(item.screen, old?.screen), camera: merge(item.camera, old?.camera) }];
        })));
        setStatus("Viewing on");
        onCoverage?.(coveredSessions(next.items));
        inFlight = false; lastRead = performance.now();
        // Pushed: the read is a lease and media heartbeat (well inside the 7 s lease); a pushed change wakes it early.
        timer = setTimeout(() => void poll(lease), woken ? WAKE_SPACING_MS : pushLive.current ? HEARTBEAT_MS : POLL_MS);
        woken = false;
      } catch (err) { inFlight = false; failed(err); }
    }

    setError(undefined);
    setStatus(activeLease.current ? "Updating roster…" : "Connecting previews…");
    void api(route, { method: "POST", body: JSON.stringify({ sessionIds: ids.split(","), mode: "room", frames: !livekit }), signal: AbortSignal.timeout(5000) })
      .then((row: { lease: string }) => {
        if (controller.signal.aborted) {
          void api(route, { method: "DELETE", headers: { "X-Live-Desk": row.lease }, keepalive: true }).catch(() => undefined);
          return;
        }
        activeLease.current = { route, id: row.lease };
        lease = row.lease;
        void poll(row.lease);
      }).catch(failed);
    return () => { controller.abort(); clearTimeout(timer); wake.current = undefined; };
  }, [examId, ids, canWatch, watching, livekit]);

  const seats: WallSeat[] = sorted.map((row, index) => {
    const observation = row.observation_signal as { kind: string; at: number } | undefined;
    const item = feeds[row.session_id];
    const isActive = watching && canWatch && index < LIVE_ROOM_LIMIT && row.desired === "IN_EXAM" && row.lifecycle === "IN_EXAM" && row.connectivity === "online";
    const phone = item?.phone;
    const staleAt = isActive && phone?.state === "stale" && phone.at != null ? phone.at + (phone.stale_after_s ?? 20) * 1000 : undefined;
    const observations = [];
    if (observation) observations.push({ label: observationLabels[observation.kind] || "Observation received", at: observation.at });
    const connection = row.connection_signal as { kind: string; at: number } | undefined;
    if (connection && connectionLabels[connection.kind]) observations.push({ label: connectionLabels[connection.kind], at: connection.at });
    const phoneSignal = row.phone_signal as { kind: string; at: number } | undefined;
    if (phoneSignal && phoneLabels[phoneSignal.kind]) observations.push({ label: phoneLabels[phoneSignal.kind], at: phoneSignal.at });
    const streamSignal = row.stream_signal as { kind: string; at: number; stream?: string } | undefined;
    const streamText = streamSignal && streamLabel(streamSignal);
    if (streamSignal && streamText) observations.push({ label: streamText, at: streamSignal.at });
    if (staleAt != null) observations.push({ label: "Phone snapshot has stopped updating", at: staleAt });
    const placeholder = { message: !canWatch ? "Invigilator access required" : !watching ? "Viewing off" : index >= LIVE_ROOM_LIMIT ? "Outside live coverage" : row.connectivity !== "online" ? "Offline" : row.desired === "PAUSED" || row.lifecycle === "PAUSED" ? "Paused" : row.desired === "ENDED" || row.lifecycle === "ENDED" ? "Session ended" : "Waiting for session" };
    return {
      id: row.session_id, name: String(row.display_name || "Candidate"), connection: String(row.connectivity || "unknown"),
      state: statusLabel(row.lifecycle || "waiting"),
      screen: !isActive ? placeholder : desk ? liveFeed(desk, row, "screen") : frame(item?.screen),
      webcam: !isActive ? placeholder : desk ? liveFeed(desk, row, "webcam") : frame(item?.camera),
      // A phone that publishes over LiveKit is shown live (desk view, and its room view in a slot of its own); otherwise its latest snapshot.
      phone: !isActive ? placeholder : desk && desk.tile(row.session_id, "phone").published ? liveFeed(desk, row, "phone") : phoneSnapshot(phone, serverTime),
      phoneFront: isActive && desk && desk.tile(row.session_id, "phoneFront").published ? liveFeed(desk, row, "phoneFront") : undefined,
      observations,
      details: `/sessions/${row.session_id}`,
      risk: Number(row.risk || 0),
      checks: row.checks as WallSeat["checks"],
      badge: badges?.get(row.session_id),
    };
  });
  return <><ErrorNotice error={error}/>
    {sorted.length > LIVE_ROOM_LIMIT && <div className="notice notice-warning" role="status"><Icon name="alert"/><span>Live previews cover the first {LIVE_ROOM_LIMIT} candidates in roster order.</span></div>}
    {mediaTransport === "livekit" && fallback && watching && <div className="notice notice-warning" role="status"><Icon name="alert"/><span>The live video server is unreachable. Showing still previews instead.</span></div>}
    <ProctorWall seats={seats} status={canWatch ? desk && desk.state !== "connected" && watching ? "Connecting live video…" : status : "Invigilator access required"} referenceTime={serverTime}
      onFocusChange={setFocused} rosterCount={rosterCount} setupLink={setupLink} queueLink={queueLink} attention={attention} systemAlerts={systemAlerts}
      description={livekit ? "Live screen, webcam and phone video for each candidate." : "Screen, webcam and the latest phone snapshot for each candidate."}
      actions={canWatch && !!ids && <button className={watching ? "button-danger-quiet" : "button-primary"} onClick={() => setWatching(!watching)}>{watching ? "Stop live viewing" : "Start live viewing"}</button>}/>
  </>;
}
