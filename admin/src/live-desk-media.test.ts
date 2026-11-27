import assert from "node:assert/strict";
import test from "node:test";
import { coveredSessions, mediaHeader, newlyReceiving, receivingNow } from "./live-desk-media";

const item = (sessionId: string, screen = "waiting", camera = "waiting", covered?: boolean) => ({ sessionId, screen: { state: screen }, camera: { state: camera }, covered });

test("LiveKit: the console reports only what it receives while connected", () => {
  assert.deepEqual(receivingNow(true, { connected: true, receiving: ["b", "a"] }, []), { connected: true, receiving: ["a", "b"] });
  assert.deepEqual(receivingNow(true, { connected: false, receiving: ["a"] }, []), { connected: false, receiving: [] });
  assert.deepEqual(receivingNow(true, undefined, [item("a", "live")]), { connected: false, receiving: [] }, "no media state yet: nothing");
});

test("JPEG fallback: a tile counts once a preview frame is live", () => {
  assert.deepEqual(receivingNow(false, undefined, [item("a", "live"), item("b"), item("c", "waiting", "live")]), { connected: true, receiving: ["a", "c"] });
});

test("only newly visible candidates trigger a report write; coverage comes from the server", () => {
  assert.deepEqual(newlyReceiving(new Set(["a"]), { connected: true, receiving: ["a", "b"] }), ["b"]);
  assert.deepEqual(newlyReceiving(new Set(), { connected: false, receiving: ["a"] }), []);
  assert.deepEqual(coveredSessions([item("a", "live", "live", true), item("b", "live", "live", false), item("c")]), ["a"]);
  assert.equal(JSON.parse(mediaHeader({ connected: true, receiving: Array.from({ length: 300 }, (_, i) => String(i)) })).receiving.length, 200);
});
