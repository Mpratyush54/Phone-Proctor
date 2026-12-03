import React from "react";
import type { ConnectionState, RemoteParticipant, RemoteTrackPublication, RemoteVideoTrack, Room } from "livekit-client";
import { api } from "../api/client";
import {
  GRID_FPS, mediaState, reconcileSubscriptions, reconnectDelay, sameMediaState, tileKey, tokenRefreshDelay, tokenStale,
  type Layer, type MediaState, type PublicationRow, type RoomState, type Slot,
} from "../livekit-view";

type Grant = { url: string; token: string; expires_at: string };
type SDK = typeof import("livekit-client");
/** The SDK loads with the first live view only, keeping it out of the main console bundle. */
let sdk: Promise<SDK> | undefined;
const loadSdk = () => sdk ??= import("livekit-client");
export type TileTrack = { published: boolean; track?: RemoteVideoTrack; muted: boolean; layer: Layer };
/** After this many failed connection attempts in a row the desk falls back to JPEG previews. */
const FALLBACK_AFTER = 3;

/**
 * One console's subscribe-only connection to an exam room. It never publishes. Tracks are
 * subscribed by hand (autoSubscribe off, adaptiveStream off) so the plan in livekit-view.ts
 * decides every subscription and simulcast layer.
 */
export class LiveKitDesk {
  room?: Room;
  state: RoomState = "connecting";
  failures = 0;
  failed = false;
  private grant?: Grant;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private planTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private visible = new Map<string, boolean>();
  private order = new Map<string, number>();
  private focus?: string;
  /** Track SID -> layer for every publication in the room. */
  private layers = new Map<string, Layer>();
  /** Tile key -> its one authorized publication's track SID. */
  private tiles = new Map<string, string>();
  private lk?: SDK;

  constructor(private examId: string, private changed: () => void,
              private fetchGrant: (examId: string) => Promise<Grant> = (id) => api(`/api/v1/exams/${id}/media/token`, { method: "POST", body: "{}" })) {}

  start() { void this.connect(); }

  close() {
    this.closed = true;
    clearTimeout(this.refreshTimer); clearTimeout(this.retryTimer); clearTimeout(this.planTimer);
    const room = this.room;
    this.room = undefined;
    if (room) { room.removeAllListeners(); void room.disconnect(true); }
  }

  private async token(): Promise<Grant> {
    if (!this.grant || tokenStale(this.grant.expires_at, Date.now())) await this.renew();
    return this.grant!;
  }

  /** Renew the 10-minute token ahead of expiry; a later full reconnect uses the fresh one. */
  private async renew() {
    clearTimeout(this.refreshTimer);
    try {
      this.grant = await this.fetchGrant(this.examId);
    } finally {
      if (!this.closed) {
        const delay = this.grant ? tokenRefreshDelay(this.grant.expires_at, Date.now()) : 15_000;
        this.refreshTimer = setTimeout(() => void this.renew().catch(() => undefined), delay);
      }
    }
  }

  private async connect() {
    if (this.closed) return;
    this.state = this.failures ? "reconnecting" : "connecting";
    this.changed();
    let room: Room | undefined;
    try {
      const lk = this.lk ??= await loadSdk();
      const { ConnectionState, RoomEvent } = lk;
      room = new lk.Room({ adaptiveStream: false, dynacast: false });
      const grant = await this.token();
      if (this.closed) return;
      this.room = room;
      const update = () => { this.schedulePlan(); this.changed(); };
      room
        .on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
          this.state = state === ConnectionState.Connected ? "connected" : state === ConnectionState.Disconnected ? "disconnected"
            : state === ConnectionState.Connecting ? "connecting" : "reconnecting";
          this.changed();
        })
        .on(RoomEvent.Disconnected, () => { if (room && this.room === room) this.retry(); })
        .on(RoomEvent.TrackPublished, update).on(RoomEvent.TrackUnpublished, update)
        .on(RoomEvent.TrackSubscribed, update).on(RoomEvent.TrackUnsubscribed, update)
        .on(RoomEvent.TrackMuted, update).on(RoomEvent.TrackUnmuted, update)
        .on(RoomEvent.ParticipantConnected, update).on(RoomEvent.ParticipantDisconnected, update)
        .on(RoomEvent.TrackSubscriptionFailed, update);
      await room.connect(grant.url, grant.token, { autoSubscribe: false });
      if (this.closed) { void room.disconnect(true); return; }
      this.failures = 0;
      this.failed = false;
      this.state = "connected";
      this.applyPlan();
      this.changed();
    } catch (error) {
      console.warn("Live video connection failed:", error instanceof Error ? error.message : error);
      if (this.room === room || !this.room) this.retry();
    }
  }

  private retry() {
    if (this.closed) return;
    const room = this.room;
    this.room = undefined;
    if (room) { room.removeAllListeners(); void room.disconnect(true).catch(() => undefined); }
    this.failures += 1;
    this.failed = this.failures >= FALLBACK_AFTER;
    this.state = "disconnected";
    this.layers.clear();
    this.tiles.clear();
    this.changed();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), reconnectDelay(this.failures));
  }

  /** Roster order (lower first) and the opened candidate drive the plan. */
  configure(order: string[], focus?: string) {
    const next = new Map(order.map((id, index) => [id, index]));
    const same = focus === this.focus && next.size === this.order.size && order.every((id, index) => this.order.get(id) === index);
    if (same) return;
    this.order = next;
    this.focus = focus;
    this.schedulePlan();
  }

  setVisible(key: string, visible: boolean) {
    if (this.visible.get(key) === visible) return;
    this.visible.set(key, visible);
    this.schedulePlan();
  }

  /** Every remote publication in the room, authorized or not: reconciliation must see all of them. */
  private publications() {
    const rows: { row: PublicationRow; publication: RemoteTrackPublication; participant: RemoteParticipant }[] = [];
    const lk = this.lk;
    if (!lk) return rows;
    for (const participant of this.room?.remoteParticipants.values() ?? []) {
      for (const publication of participant.trackPublications.values()) {
        rows.push({ publication, participant, row: {
          sid: publication.trackSid, identity: participant.identity, source: publication.source, name: publication.trackName,
          video: publication.kind === lk.Track.Kind.Video, subscribed: publication.isSubscribed,
          joinedAt: participant.joinedAt?.getTime(),
        } });
      }
    }
    return rows;
  }

  private reconcile() {
    const rows = this.publications();
    const result = reconcileSubscriptions(rows.map((item) => item.row), this.order, (key) => this.visible.get(key) === true, this.focus);
    return { rows, ...result };
  }

  private schedulePlan() {
    if (this.planTimer) return;
    this.planTimer = setTimeout(() => { this.planTimer = undefined; this.applyPlan(); this.changed(); }, 100);
  }

  /**
   * Apply the plan to the room. Reconciles against what is actually subscribed: anything not
   * authorized for the current roster (a removed session, a replaced device's duplicate track,
   * a non-device participant) is unsubscribed, and each tile keeps one publication by track SID.
   */
  applyPlan() {
    const lk = this.lk;
    if (!this.room || !lk || this.state !== "connected") return;
    const { rows, tiles, layers } = this.reconcile();
    this.tiles = tiles;
    this.layers = layers;
    for (const { row, publication } of rows) {
      const layer = layers.get(row.sid) ?? "off";
      if (layer === "off") { if (publication.isSubscribed) publication.setSubscribed(false); continue; }
      if (!publication.isSubscribed) publication.setSubscribed(true);
      publication.setEnabled(layer !== "paused");
      if (layer === "high") publication.setVideoQuality(lk.VideoQuality.HIGH);
      else if (layer === "low") { publication.setVideoQuality(lk.VideoQuality.LOW); publication.setVideoFPS(GRID_FPS); }
    }
  }

  /** Current track for one tile, for rendering: only the tile's one authorized publication. */
  tile(sessionId: string, slot: Slot): TileTrack {
    const sid = this.tiles.get(tileKey(sessionId, slot));
    const item = sid ? this.publications().find((entry) => entry.row.sid === sid) : undefined;
    if (!item) return { published: false, muted: false, layer: "off" };
    const track = item.publication.isSubscribed ? item.publication.videoTrack as RemoteVideoTrack | undefined : undefined;
    return { published: true, track, muted: item.publication.isMuted, layer: this.layers.get(sid!) ?? "off" };
  }

  /** Server-checkable media readiness the console reports (see mediaState in livekit-view.ts). */
  mediaState(): MediaState {
    const connected = !!this.room && this.state === "connected";
    const bySid = new Map(this.publications().map((entry) => [entry.row.sid, entry]));
    const tiles = [...this.tiles].flatMap(([key, sid]) => {
      const item = bySid.get(sid);
      if (!item) return [];
      const track = item.publication.videoTrack;
      return [{ sessionId: key.slice(0, key.lastIndexOf(":")), subscribed: item.publication.isSubscribed, hasTrack: !!track,
        muted: item.publication.isMuted, live: track?.mediaStreamTrack?.readyState === "live", layer: this.layers.get(sid) ?? "off" }];
    });
    return mediaState(connected, tiles);
  }
}

/**
 * Subscribe-only LiveKit connection for the live desk, alive while `enabled`.
 *
 * `onMediaState` (optional) is called whenever the console's media readiness changes:
 * `connected` is true only while the room is connected, and `receiving` lists (sorted) the
 * session ids with at least one authorized tile track that is subscribed, forwarded (not
 * paused off screen), unmuted and whose media track is live. It is reported as
 * `{ connected: false, receiving: [] }` when the desk is disabled or closes.
 */
export function useLiveKitDesk(examId: string, enabled: boolean, onMediaState?: (state: MediaState) => void) {
  const [desk, setDesk] = React.useState<LiveKitDesk>();
  const [, setVersion] = React.useState(0);
  const report = React.useRef(onMediaState);
  report.current = onMediaState;
  React.useEffect(() => {
    let last: MediaState | undefined;
    const emit = (state: MediaState) => {
      if (sameMediaState(last, state)) return;
      last = state;
      report.current?.(state);
    };
    if (!enabled) { setDesk(undefined); emit({ connected: false, receiving: [] }); return; }
    let frame = 0;
    const next = new LiveKitDesk(examId, () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; setVersion((n) => n + 1); emit(next.mediaState()); });
    });
    setDesk(next);
    next.start();
    // Frames can start or stop without a room event (a track's media ends): re-check periodically.
    const poll = setInterval(() => emit(next.mediaState()), 2000);
    return () => { cancelAnimationFrame(frame); clearInterval(poll); next.close(); emit({ connected: false, receiving: [] }); };
  }, [examId, enabled]);
  return desk;
}

/** One wall tile's LiveKit video. Reports its visibility so off-screen tiles pause. */
export function LiveTile({ desk, tileId, track, label, message }: { desk: LiveKitDesk; tileId: string; track?: RemoteVideoTrack; label: string; message: string }) {
  const wrapper = React.useRef<HTMLDivElement>(null);
  const video = React.useRef<HTMLVideoElement>(null);
  React.useEffect(() => {
    const node = wrapper.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") { desk.setVisible(tileId, true); return; }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) desk.setVisible(tileId, entry.isIntersecting);
    }, { rootMargin: "200px 0px" });
    observer.observe(node);
    return () => { observer.disconnect(); desk.setVisible(tileId, false); };
  }, [desk, tileId]);
  React.useEffect(() => {
    const element = video.current;
    if (!track || !element) return;
    track.attach(element);
    return () => { track.detach(element); };
  }, [track]);
  return <div ref={wrapper} className="wall-live-tile" data-live-tile={tileId}>
    {track ? <video ref={video} muted playsInline autoPlay aria-label={`${label} live video`}/>
      : <div className="wall-feed-empty"><span>{message}</span></div>}
  </div>;
}
