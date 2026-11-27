import React from "react";
import type { ConnectionState, RemoteParticipant, RemoteTrackPublication, RemoteVideoTrack, Room } from "livekit-client";
import { api } from "../api/client";
import {
  GRID_FPS, parseIdentity, planSubscriptions, reconnectDelay, slotFor, tileKey, tokenRefreshDelay, tokenStale,
  type Layer, type RoomState, type Slot, type TileDemand,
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
  private layers = new Map<string, Layer>();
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

  private publications() {
    const rows: { key: string; sessionId: string; slot: Slot; publication: RemoteTrackPublication; participant: RemoteParticipant }[] = [];
    const lk = this.lk;
    if (!lk) return rows;
    for (const participant of this.room?.remoteParticipants.values() ?? []) {
      const who = parseIdentity(participant.identity);
      if (!who || !this.order.has(who.sessionId)) continue;
      for (const publication of participant.trackPublications.values()) {
        if (publication.kind !== lk.Track.Kind.Video) continue;
        const slot = slotFor(who.kind, publication.source);
        if (slot) rows.push({ key: tileKey(who.sessionId, slot), sessionId: who.sessionId, slot, publication, participant });
      }
    }
    return rows;
  }

  private schedulePlan() {
    if (this.planTimer) return;
    this.planTimer = setTimeout(() => { this.planTimer = undefined; this.applyPlan(); this.changed(); }, 100);
  }

  /** Apply the subscription plan to the room: subscribe, pick the simulcast layer, pause or drop. */
  applyPlan() {
    const lk = this.lk;
    if (!this.room || !lk || this.state !== "connected") return;
    const rows = this.publications();
    const demand: TileDemand[] = rows.map((row) => ({
      key: row.key, order: this.order.get(row.sessionId) ?? Number.MAX_SAFE_INTEGER, visible: this.visible.get(row.key) === true,
      focused: row.sessionId === this.focus, published: true,
    }));
    const plan = planSubscriptions(demand);
    this.layers = plan;
    for (const row of rows) {
      const layer = plan.get(row.key) ?? "off";
      const publication = row.publication;
      if (layer === "off") { if (publication.isSubscribed) publication.setSubscribed(false); continue; }
      if (!publication.isSubscribed) publication.setSubscribed(true);
      publication.setEnabled(layer !== "paused");
      if (layer === "high") publication.setVideoQuality(lk.VideoQuality.HIGH);
      else if (layer === "low") { publication.setVideoQuality(lk.VideoQuality.LOW); publication.setVideoFPS(GRID_FPS); }
    }
  }

  /** Current track for one tile, for rendering. */
  tile(sessionId: string, slot: Slot): TileTrack {
    const key = tileKey(sessionId, slot);
    const row = this.publications().find((item) => item.key === key);
    if (!row) return { published: false, muted: false, layer: "off" };
    const track = row.publication.isSubscribed ? row.publication.videoTrack as RemoteVideoTrack | undefined : undefined;
    return { published: true, track, muted: row.publication.isMuted, layer: this.layers.get(key) ?? "off" };
  }
}

/** Subscribe-only LiveKit connection for the live desk, alive while `enabled`. */
export function useLiveKitDesk(examId: string, enabled: boolean) {
  const [desk, setDesk] = React.useState<LiveKitDesk>();
  const [, setVersion] = React.useState(0);
  React.useEffect(() => {
    if (!enabled) { setDesk(undefined); return; }
    let frame = 0;
    const next = new LiveKitDesk(examId, () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; setVersion((n) => n + 1); });
    });
    setDesk(next);
    next.start();
    return () => { cancelAnimationFrame(frame); next.close(); };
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
