/**
 * Pure decisions for the staff live view over LiveKit (#94/#98): which candidate tracks the
 * console subscribes to and at which simulcast layer, how each tile's stream health reads,
 * and when to refresh the 10-minute subscribe token. No browser or SDK types here, so the
 * rules are unit-tested in Node (livekit-view.test.ts).
 */

export type Slot = "screen" | "webcam" | "phone";
/** high: the opened candidate (top simulcast layer); low: grid tile (lowest layer, low fps);
 *  paused: subscribed but not forwarded (scrolled away, resumes instantly); off: unsubscribed. */
export type Layer = "high" | "low" | "paused" | "off";
export type Health = "live" | "reconnecting" | "lost" | "waiting" | "paused";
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
const IDENTITY = new RegExp(`^(${UUID}):(${UUID}):(laptop|phone)$`, "i");

/** A device participant's identity, as the control plane issues it (`session:device:kind`). Staff and unknown identities are ignored. */
export function parseIdentity(identity: string): { sessionId: string; kind: "laptop" | "phone" } | undefined {
  const match = IDENTITY.exec(identity);
  return match ? { sessionId: match[1].toLowerCase(), kind: match[3].toLowerCase() as "laptop" | "phone" } : undefined;
}

/** Which wall tile a published video track fills. Audio and unexpected sources have no tile. */
export function slotFor(kind: "laptop" | "phone", source: string): Slot | undefined {
  if (kind === "phone") return source === "camera" ? "phone" : undefined;
  return source === "camera" ? "webcam" : source === "screen_share" ? "screen" : undefined;
}

/** The server's stream key for a tile (STREAM_LOST/RESTORED `details.stream`). */
export function streamKey(slot: Slot) {
  return slot === "screen" ? "laptop:screen_share" : slot === "webcam" ? "laptop:camera" : "phone:camera";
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
 * reads "lost" rather than "waiting".
 */
export function tileHealth(input: { room: RoomState; published: boolean; layer: Layer; hasTrack: boolean; muted?: boolean; lostSignal?: boolean }): Health {
  if (input.room === "reconnecting" || input.room === "connecting") return "reconnecting";
  if (input.room === "disconnected") return "lost";
  if (!input.published) return input.lostSignal ? "lost" : "waiting";
  if (input.layer === "paused" || input.layer === "off") return "paused";
  if (input.muted) return "reconnecting";
  return input.hasTrack ? "live" : "waiting";
}

export const healthBadge: Record<Health, { badge?: string; tone?: "good" | "attention"; message: string }> = {
  live: { badge: "Live", tone: "good", message: "Live" },
  reconnecting: { badge: "Reconnecting", tone: "attention", message: "Reconnecting…" },
  lost: { badge: "Stream lost", tone: "attention", message: "Stream lost" },
  waiting: { message: "Waiting for stream" },
  paused: { badge: "Paused", message: "Paused while off screen" },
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
