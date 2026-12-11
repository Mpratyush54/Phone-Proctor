/**
 * Pure decisions for the staff live view over LiveKit (#94/#98): which candidate tracks the
 * console subscribes to and at which simulcast layer, how each tile's stream health reads,
 * and when to refresh the 10-minute subscribe token. No browser or SDK types here, so the
 * rules are unit-tested in Node (livekit-view.test.ts).
 */

/**
 * `phone` is the phone's desk view (`phone-main`: its front camera, facing the candidate, since the
 * 2026-12-11 product decision; `phone-back` from older apps), `phoneFront` its room view (`phone-room`:
 * the back camera; `phone-front` from older apps, #115). The slot keeps its legacy name.
 */
export type Slot = "screen" | "webcam" | "phone" | "phoneFront";
/** high: the opened candidate (top simulcast layer); low: grid tile (lowest layer, low fps);
 *  paused: subscribed but not forwarded (scrolled away, resumes instantly); off: unsubscribed. */
export type Layer = "high" | "low" | "paused" | "off";
/** glances: the room view is muted between the short looks most phones take with their room camera. */
export type Health = "live" | "reconnecting" | "lost" | "waiting" | "paused" | "glances";

/**
 * The phone app's camera track names (#115), by role: the room view is `phone-room`, or `phone-front`
 * from apps before the 2026-12-11 role swap. Every other phone camera track (`phone-main`,
 * `phone-back`, or unnamed from older apps) is the desk view.
 */
export const PHONE_ROOM_TRACK = "phone-room";
export const PHONE_FRONT_TRACK = "phone-front";
export const PHONE_ROOM_TRACKS: ReadonlySet<string> = new Set([PHONE_ROOM_TRACK, PHONE_FRONT_TRACK]);
export const SLOT_LABELS: Record<Slot, string> = { screen: "Screen", webcam: "Webcam", phone: "Phone – desk view", phoneFront: "Phone – room view" };
export type RoomState = "connecting" | "connected" | "reconnecting" | "disconnected";

/** Concurrent video subscriptions per console (100 tiles), of which at most 4 at the top layer. */
export const SUBSCRIPTION_CAP = 100;
export const HIGH_CAP = 4;
/** Frame rate asked for grid tiles; the opened candidate gets the publisher's full rate. */
export const GRID_FPS = 5;
/** Renew the subscribe token this long before it expires (tokens last 10 minutes). */
export const TOKEN_REFRESH_LEAD_MS = 120_000;
export const TOKEN_REFRESH_MIN_MS = 5_000;
export const RECONNECT_CAP_MS = 30_000;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Since #129 every token has its own identity: `session:device:kind:<hex>`.
const IDENTITY = new RegExp(`^(${UUID}):(${UUID}):(laptop|phone)(?::[0-9a-f]{8,32})?$`, "i");

/** A device participant's identity, as the control plane issues it (`session:device:kind`). Staff and unknown identities are ignored. */
export function parseIdentity(identity: string): { sessionId: string; kind: "laptop" | "phone" } | undefined {
  const match = IDENTITY.exec(identity);
  return match ? { sessionId: match[1].toLowerCase(), kind: match[3].toLowerCase() as "laptop" | "phone" } : undefined;
}

/** Which wall tile a published video track fills (the phone's two cameras by track name). Audio and unexpected sources have no tile. */
export function slotFor(kind: "laptop" | "phone", source: string, name?: string): Slot | undefined {
  if (kind === "phone") return source === "camera" ? PHONE_ROOM_TRACKS.has(name ?? "") ? "phoneFront" : "phone" : undefined;
  return source === "camera" ? "webcam" : source === "screen_share" ? "screen" : undefined;
}

/** The server's stream key for a tile (STREAM_LOST/RESTORED `details.stream`; the room view is never reported lost). */
export function streamKey(slot: Slot) {
  return slot === "screen" ? "laptop:screen_share" : slot === "webcam" ? "laptop:camera" : slot === "phoneFront" ? "phone:front" : "phone:camera";
}

export const tileKey = (sessionId: string, slot: Slot) => `${sessionId}:${slot}`;

export type TileDemand = {
  key: string;
  /** Roster position; lower is more important when the caps bind. */
  order: number;
  /** On screen (IntersectionObserver). */
  visible: boolean;
  /** Tile of the candidate the invigilator opened. */
  focused: boolean;
  /** A track is published for this tile right now. */
  published: boolean;
};

/**
 * Subscription plan. Opened candidate first (HIGH, at most `maxHigh` tracks; the rest LOW),
 * then on-screen tiles in roster order (LOW), then off-screen tiles stay subscribed but paused
 * while the cap allows; everything past `maxSubscribed` is unsubscribed. Tiles without a
 * published track take no slot.
 */
export function planSubscriptions(tiles: TileDemand[], maxSubscribed = SUBSCRIPTION_CAP, maxHigh = HIGH_CAP): Map<string, Layer> {
  const plan = new Map<string, Layer>();
  const rank = (tile: TileDemand) => tile.focused ? 0 : tile.visible ? 1 : 2;
  const ordered = tiles.filter((tile) => tile.published).sort((a, b) => rank(a) - rank(b) || a.order - b.order || a.key.localeCompare(b.key));
  let subscribed = 0;
  let high = 0;
  for (const tile of ordered) {
    if (subscribed >= maxSubscribed) { plan.set(tile.key, "off"); continue; }
    subscribed += 1;
    if (tile.focused && high < maxHigh) { high += 1; plan.set(tile.key, "high"); }
    else plan.set(tile.key, tile.focused || tile.visible ? "low" : "paused");
  }
  for (const tile of tiles) if (!plan.has(tile.key)) plan.set(tile.key, "off");
  return plan;
}

/**
 * Stream health shown on a tile. A published track wins over an older STREAM_LOST signal
 * (the publisher came back); an unpublished track whose stream the server reported lost
 * reads "lost" rather than "waiting". A muted track normally reads "reconnecting"; with `glances`
 * (the phone's room view, muted between short looks by design) it reads "glances".
 */
export function tileHealth(input: { room: RoomState; published: boolean; layer: Layer; hasTrack: boolean; muted?: boolean; lostSignal?: boolean; glances?: boolean }): Health {
  if (input.room === "reconnecting" || input.room === "connecting") return "reconnecting";
  if (input.room === "disconnected") return "lost";
  if (!input.published) return input.lostSignal ? "lost" : "waiting";
  if (input.layer === "paused" || input.layer === "off") return "paused";
  if (input.muted) return input.glances ? "glances" : "reconnecting";
  return input.hasTrack ? "live" : "waiting";
}

/**
 * tileHealth for one slot: only the room view mutes by design, and it is never "Stream lost" (DESIGN.md,
 * #145): the server never reports it lost, and a phone without it is not a problem. It waits instead.
 */
export function slotHealth(slot: Slot, input: Omit<Parameters<typeof tileHealth>[0], "glances">): Health {
  const health = tileHealth({ ...input, glances: slot === "phoneFront" });
  return slot === "phoneFront" && health === "lost" ? "waiting" : health;
}

export const healthBadge: Record<Health, { badge?: string; tone?: "good" | "attention"; message: string }> = {
  live: { badge: "Live", tone: "good", message: "Live" },
  reconnecting: { badge: "Reconnecting", tone: "attention", message: "Reconnecting…" },
  lost: { badge: "Stream lost", tone: "attention", message: "Stream lost" },
  waiting: { message: "Waiting for stream" },
  paused: { badge: "Paused", message: "Paused while off screen" },
  glances: { badge: "Glances only", message: "Room view: glances only" },
};

/** Milliseconds until the subscribe token should be renewed (lead before expiry, never sooner than `minMs`). */
export function tokenRefreshDelay(expiresAt: string | number, now: number, leadMs = TOKEN_REFRESH_LEAD_MS, minMs = TOKEN_REFRESH_MIN_MS) {
  const expiry = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(expiry)) return minMs;
  return Math.max(minMs, expiry - leadMs - now);
}

/** True when a token is too close to expiry to start a (re)connection with it. */
export function tokenStale(expiresAt: string | number, now: number, marginMs = 30_000) {
  const expiry = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
  return !Number.isFinite(expiry) || expiry - now < marginMs;
}

/** Full-jitter exponential backoff for reconnecting the console to the media server. */
export function reconnectDelay(attempt: number, random = Math.random, capMs = RECONNECT_CAP_MS) {
  const ceiling = Math.min(capMs, 1000 * 2 ** Math.max(0, Math.min(attempt, 10)));
  return Math.max(250, Math.floor(random() * ceiling));
}

/** One remote publication as the room reports it (no SDK types). */
export type PublicationRow = {
  /** Track SID: the only key the server and SDK both agree on. */
  sid: string;
  identity: string;
  source: string;
  /** Track name: tells the phone's two cameras apart (`phone-main` / `phone-room`; `phone-back` / `phone-front` from older apps). */
  name?: string;
  video: boolean;
  subscribed: boolean;
  /** Participant join time (ms); the newest device wins a contested tile. */
  joinedAt?: number;
};

export type Reconciliation = {
  /** Tile key -> the one authorized publication (track SID) shown there. */
  tiles: Map<string, string>;
  /** Track SID -> layer, for EVERY publication in the room. Anything not authorized is "off". */
  layers: Map<string, Layer>;
};

/**
 * Reconcile the room's actual publications against the roster (#111). Only video tracks of
 * device identities whose session is on the current roster are authorized, and each tile gets
 * exactly one publication (the newest participant's, then the highest SID), so a replaced or
 * duplicate device can never take a second slot. The cap counts track SIDs, and every other
 * publication, including ones subscribed earlier for a session since removed, is planned "off".
 */
export function reconcileSubscriptions(rows: PublicationRow[], roster: Map<string, number>, visible: (tile: string) => boolean,
  focus?: string, maxSubscribed = SUBSCRIPTION_CAP, maxHigh = HIGH_CAP): Reconciliation {
  const chosen = new Map<string, { row: PublicationRow; sessionId: string }>();
  for (const row of rows) {
    if (!row.video) continue;
    const who = parseIdentity(row.identity);
    if (!who || !roster.has(who.sessionId)) continue;
    const slot = slotFor(who.kind, row.source, row.name);
    if (!slot) continue;
    const key = tileKey(who.sessionId, slot);
    const current = chosen.get(key);
    const newer = !current || (row.joinedAt ?? 0) > (current.row.joinedAt ?? 0) ||
      (row.joinedAt ?? 0) === (current.row.joinedAt ?? 0) && row.sid > current.row.sid;
    if (newer) chosen.set(key, { row, sessionId: who.sessionId });
  }
  const tiles = new Map<string, string>();
  const demand: TileDemand[] = [];
  for (const [key, { row, sessionId }] of chosen) {
    tiles.set(key, row.sid);
    demand.push({ key: row.sid, order: roster.get(sessionId)!, visible: visible(key), focused: sessionId === focus, published: true });
  }
  const plan = planSubscriptions(demand, maxSubscribed, maxHigh);
  const layers = new Map<string, Layer>();
  for (const row of rows) layers.set(row.sid, plan.get(row.sid) ?? "off");
  return { tiles, layers };
}

export type MediaState = { connected: boolean; receiving: string[] };

/**
 * What the console can honestly report as watched (#111 finding 3): the room is connected and,
 * per session, at least one authorized tile track is subscribed, forwarded (layer high or low),
 * unmuted and its media track is live. Paused (off-screen) and unsubscribed tiles do not count.
 */
export function mediaState(connected: boolean, tiles: { sessionId: string; subscribed: boolean; hasTrack: boolean; muted: boolean; live: boolean; layer: Layer }[]): MediaState {
  if (!connected) return { connected: false, receiving: [] };
  const receiving = new Set<string>();
  for (const tile of tiles) {
    if (tile.subscribed && tile.hasTrack && !tile.muted && tile.live && (tile.layer === "high" || tile.layer === "low")) receiving.add(tile.sessionId);
  }
  return { connected: true, receiving: [...receiving].sort() };
}

export const sameMediaState = (a: MediaState | undefined, b: MediaState) =>
  !!a && a.connected === b.connected && a.receiving.length === b.receiving.length && a.receiving.every((id, i) => id === b.receiving[i]);
