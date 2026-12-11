import assert from "node:assert/strict";
import test from "node:test";
import {
  HIGH_CAP, SUBSCRIPTION_CAP, parseIdentity, planSubscriptions, reconnectDelay, slotFor, streamKey, tileHealth, tileKey,
  tokenRefreshDelay, tokenStale, type TileDemand, reconcileSubscriptions, mediaState, sameMediaState, type PublicationRow,
  SLOT_LABELS, healthBadge, slotHealth,
} from "./livekit-view.ts";

const S = "11111111-1111-4111-8111-111111111111";
const D = "22222222-2222-4222-8222-222222222222";

test("device identities map to wall tiles; staff and unknown identities are ignored", () => {
  assert.deepEqual(parseIdentity(`${S}:${D}:laptop`), { sessionId: S, kind: "laptop" });
  assert.deepEqual(parseIdentity(`${S.toUpperCase()}:${D}:PHONE`), { sessionId: S, kind: "phone" });
  // #129: one LiveKit identity per token.
  assert.deepEqual(parseIdentity(`${S}:${D}:phone:0a1b2c3d4e5f`), { sessionId: S, kind: "phone" });
  assert.equal(parseIdentity(`${S}:${D}:laptop:not-hex`), undefined);
  assert.equal(parseIdentity("staff:abc:1234"), undefined);
  assert.equal(parseIdentity(`${S}:${D}:tablet`), undefined);
  assert.equal(slotFor("laptop", "camera"), "webcam");
  assert.equal(slotFor("laptop", "screen_share"), "screen");
  assert.equal(slotFor("laptop", "microphone"), undefined, "audio has no video tile");
  assert.equal(slotFor("phone", "camera"), "phone");
  assert.equal(slotFor("phone", "screen_share"), undefined);
  assert.equal(streamKey("screen"), "laptop:screen_share");
  assert.equal(streamKey("phone"), "phone:camera");
});

const tiles = (count: number, visible: (i: number) => boolean, focused?: number): TileDemand[] =>
  Array.from({ length: count }, (_, i) => ({ key: `t${i}`, order: i, visible: visible(i), focused: i === focused, published: true }));

test("grid tiles subscribe LOW, the opened candidate HIGH, off-screen tiles pause", () => {
  const plan = planSubscriptions(tiles(10, (i) => i < 6, 2));
  assert.equal(plan.get("t2"), "high");
  assert.deepEqual([0, 1, 3, 4, 5].map((i) => plan.get(`t${i}`)), ["low", "low", "low", "low", "low"]);
  assert.deepEqual([6, 7, 8, 9].map((i) => plan.get(`t${i}`)), ["paused", "paused", "paused", "paused"]);
});

test("at most HIGH_CAP tracks at the top layer, even when the opened candidate has more", () => {
  const demand = Array.from({ length: 6 }, (_, i) => ({ key: `f${i}`, order: 0, visible: true, focused: true, published: true }));
  const plan = planSubscriptions(demand);
  assert.equal([...plan.values()].filter((layer) => layer === "high").length, HIGH_CAP);
  assert.equal([...plan.values()].filter((layer) => layer === "low").length, 6 - HIGH_CAP);
});

test("the subscription cap keeps the opened and on-screen tiles; the rest unsubscribe", () => {
  const demand = tiles(250, (i) => i >= 200, 240);
  const plan = planSubscriptions(demand);
  const subscribed = [...plan.values()].filter((layer) => layer !== "off").length;
  assert.equal(subscribed, SUBSCRIPTION_CAP);
  assert.equal(plan.get("t240"), "high");
  for (let i = 200; i < 250; i++) assert.notEqual(plan.get(`t${i}`), "off", `visible t${i} kept`);
  assert.equal(plan.get("t0"), "paused", "earliest off-screen tiles stay paused while room remains");
  assert.equal(plan.get("t199"), "off");
  const small = planSubscriptions(tiles(5, () => true), 3, 1);
  assert.deepEqual([...small.entries()].filter(([, layer]) => layer === "off").map(([key]) => key), ["t3", "t4"], "roster order decides");
});

test("tiles without a published track take no subscription slot", () => {
  const demand = tiles(4, () => true);
  demand[0].published = false;
  const plan = planSubscriptions(demand, 3);
  assert.equal(plan.get("t0"), "off");
  assert.deepEqual(["t1", "t2", "t3"].map((key) => plan.get(key)), ["low", "low", "low"]);
});

test("tile health: live, reconnecting, lost (room or STREAM_LOST), waiting, paused", () => {
  const base = { room: "connected" as const, published: true, layer: "low" as const, hasTrack: true };
  assert.equal(tileHealth(base), "live");
  assert.equal(tileHealth({ ...base, room: "reconnecting" }), "reconnecting");
  assert.equal(tileHealth({ ...base, room: "disconnected" }), "lost");
  assert.equal(tileHealth({ ...base, muted: true }), "reconnecting");
  assert.equal(tileHealth({ ...base, layer: "paused" }), "paused");
  assert.equal(tileHealth({ ...base, hasTrack: false }), "waiting", "subscribing");
  assert.equal(tileHealth({ ...base, published: false }), "waiting");
  assert.equal(tileHealth({ ...base, published: false, lostSignal: true }), "lost");
  assert.equal(tileHealth({ ...base, lostSignal: true }), "live", "the publisher is back: a newer track wins");
  assert.equal(tileKey(S, "screen"), `${S}:screen`);
});

test("token refresh is scheduled two minutes before expiry, never in a tight loop", () => {
  const now = Date.parse("2026-11-28T10:00:00Z");
  assert.equal(tokenRefreshDelay("2026-11-28T10:10:00Z", now), 8 * 60_000);
  assert.equal(tokenRefreshDelay(now + 60_000, now), 5_000, "already inside the lead window: soon, not immediately");
  assert.equal(tokenRefreshDelay("not a date", now), 5_000);
  assert.equal(tokenStale(now + 20_000, now), true);
  assert.equal(tokenStale("2026-11-28T10:10:00Z", now), false);
});

test("reconnect backoff is jittered, grows and is capped", () => {
  assert.equal(reconnectDelay(0, () => 0), 250, "floor");
  assert.equal(reconnectDelay(1, () => 0.999), 1998);
  assert.equal(reconnectDelay(3, () => 0.5), 4000);
  assert.equal(reconnectDelay(40, () => 0.999), 29_970, "capped at 30 s");
});

const S2 = "33333333-3333-4333-8333-333333333333";
const D2 = "44444444-4444-4444-8444-444444444444";

test("reconcile: a session removed from the roster is planned off even while still subscribed", () => {
  const rows: PublicationRow[] = [
    { sid: "TR_a", identity: `${S}:${D}:laptop`, source: "camera", video: true, subscribed: true },
    { sid: "TR_b", identity: `${S2}:${D2}:laptop`, source: "camera", video: true, subscribed: true },
    { sid: "TR_staff", identity: "staff:x:1", source: "camera", video: true, subscribed: true },
    { sid: "TR_mic", identity: `${S}:${D}:laptop`, source: "microphone", video: false, subscribed: true },
  ];
  const { tiles, layers } = reconcileSubscriptions(rows, new Map([[S, 0]]), () => true);
  assert.equal(layers.get("TR_a"), "low");
  assert.equal(layers.get("TR_b"), "off", "not on the roster any more");
  assert.equal(layers.get("TR_staff"), "off");
  assert.equal(layers.get("TR_mic"), "off");
  assert.deepEqual([...tiles], [[tileKey(S, "webcam"), "TR_a"]]);
});

test("reconcile: one publication per tile (newest device wins) and the cap counts track SIDs", () => {
  const old = { sid: "TR_old", identity: `${S}:${D}:laptop`, source: "camera", video: true, subscribed: true, joinedAt: 1 };
  const replacement = { sid: "TR_new", identity: `${S}:${D2}:laptop`, source: "camera", video: true, subscribed: false, joinedAt: 2 };
  const other = { sid: "TR_other", identity: `${S2}:${D2}:laptop`, source: "camera", video: true, subscribed: false, joinedAt: 1 };
  const { tiles, layers } = reconcileSubscriptions([old, replacement, other], new Map([[S, 0], [S2, 1]]), () => true, undefined, 2);
  assert.equal(tiles.get(tileKey(S, "webcam")), "TR_new");
  assert.equal(layers.get("TR_old"), "off", "the duplicate never takes a slot");
  assert.equal(layers.get("TR_new"), "low");
  assert.equal(layers.get("TR_other"), "low", "the cap of 2 is not consumed by the duplicate");
  assert.equal([...layers.values()].filter((l) => l !== "off").length, 2);
});

// ---------------------------------------------------------------- the phone's two cameras (#115)

test("phone-back and phone-front fill separate, labelled slots; an unnamed phone camera is the desk view", () => {
  assert.equal(slotFor("phone", "camera", "phone-back"), "phone");
  assert.equal(slotFor("phone", "camera", "phone-front"), "phoneFront");
  // Role-named tracks (2026-12-11): the front camera is the desk view, the back camera the room view.
  assert.equal(slotFor("phone", "camera", "phone-main"), "phone");
  assert.equal(slotFor("phone", "camera", "phone-room"), "phoneFront");
  assert.equal(slotFor("phone", "camera"), "phone", "older apps publish one unnamed camera track");
  assert.equal(slotFor("laptop", "camera", "phone-front"), "webcam", "only a phone has a room view");
  assert.equal(streamKey("phoneFront"), "phone:front");
  assert.equal(SLOT_LABELS.phone, "Phone – desk view");
  assert.equal(SLOT_LABELS.phoneFront, "Phone – room view");
});

test("reconcile: both phone cameras are subscribed, each in its own tile; the opened candidate gets all four at the top layer", () => {
  const rows: PublicationRow[] = [
    { sid: "TR_screen", identity: `${S}:${D}:laptop`, source: "screen_share", video: true, subscribed: false },
    { sid: "TR_cam", identity: `${S}:${D}:laptop`, source: "camera", video: true, subscribed: false },
    { sid: "TR_back", identity: `${S}:${D2}:phone`, source: "camera", name: "phone-back", video: true, subscribed: false },
    { sid: "TR_front", identity: `${S}:${D2}:phone`, source: "camera", name: "phone-front", video: true, subscribed: false },
  ];
  const { tiles, layers } = reconcileSubscriptions(rows, new Map([[S, 0]]), () => true, S);
  assert.equal(tiles.get(tileKey(S, "phone")), "TR_back");
  assert.equal(tiles.get(tileKey(S, "phoneFront")), "TR_front", "the front track no longer competes for the phone tile");
  assert.deepEqual(["TR_screen", "TR_cam", "TR_back", "TR_front"].map((sid) => layers.get(sid)), ["high", "high", "high", "high"]);
  const grid = reconcileSubscriptions(rows, new Map([[S, 0]]), () => true);
  assert.equal(grid.layers.get("TR_front"), "low");
});

test("a muted room view reads 'glances only', not reconnecting; a muted desk view still reads reconnecting", () => {
  const base = { room: "connected" as const, published: true, layer: "low" as const, hasTrack: true, muted: true };
  assert.equal(tileHealth({ ...base, glances: true }), "glances");
  assert.equal(tileHealth({ ...base, glances: true, muted: false }), "live", "during a glance the room view is live");
  assert.equal(tileHealth(base), "reconnecting");
  assert.equal(tileHealth({ ...base, glances: true, layer: "paused" }), "paused");
  assert.equal(healthBadge.glances.message, "Room view: glances only");
  assert.equal(healthBadge.glances.tone, undefined, "expected, not an alert");
  assert.equal(slotHealth("phoneFront", { ...base }), "glances");
  assert.equal(slotHealth("phone", { ...base }), "reconnecting");
});

test("mediaState reports only connected, forwarded, unmuted live tracks", () => {
  const tile = { sessionId: S, subscribed: true, hasTrack: true, muted: false, live: true, layer: "low" as const };
  assert.deepEqual(mediaState(true, [tile, { ...tile, sessionId: S2, layer: "paused" }]), { connected: true, receiving: [S] });
  assert.deepEqual(mediaState(true, [{ ...tile, muted: true }]), { connected: true, receiving: [] });
  assert.deepEqual(mediaState(true, [{ ...tile, live: false }]).receiving, []);
  assert.deepEqual(mediaState(false, [tile]), { connected: false, receiving: [] });
  assert.equal(sameMediaState({ connected: true, receiving: [S] }, { connected: true, receiving: [S] }), true);
  assert.equal(sameMediaState(undefined, { connected: false, receiving: [] }), false);
});
