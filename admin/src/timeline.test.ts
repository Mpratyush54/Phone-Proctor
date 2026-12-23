import assert from "node:assert/strict";
import test from "node:test";
import { buildTimeline, describeIntegrity, describeLaptopEvent } from "./timeline.ts";

test("#125 the timeline merges server and laptop events, newest first", () => {
  const t0 = Date.UTC(2026, 10, 28, 10, 0, 0);
  const entries = buildTimeline(
    [{ id: 1, at: t0 + 3000, event_type: "AI_FLAG", details: { type: "FACE_ABSENT", phase: "start" } },
      { id: 2, at: t0 - 2000, event_type: "AI_FLAG", details: { type: "MULTIPLE_FACES", phase: "start" } },
      { id: 3, at: t0 + 1000, event_type: "DISCONNECTED" }],
    [{ seq: 1, payload: { event_type: "CAMERA_OBSERVATION", face_count: 0, observed_at: (t0 + 2000) / 1000 } },
      { seq: 2, payload: { event_type: "BEACON_PLAYED" } }],
  );
  assert.deepEqual(entries.map((e) => e.key), ["server-1", "laptop-1", "server-3", "server-2", "laptop-2"]);
  assert.equal(entries[0].title, "Automatic flag");
  assert.equal(entries[1].text, "No face visible on the webcam.");
  assert.equal(entries[4].at, null, "a report without a time goes last");
});

test("#125 laptop events read as sentences, never key/value pairs or JSON", () => {
  const hint = describeLaptopEvent({ event_type: "INTEGRITY_HINT", hints: { monitor_count: 2, remote_session: false, remote_tools: ["anydesk.exe"], hypervisor: false,
    virtual_cameras: ["OBS Virtual Camera"], capture_excluded_windows: [], errors: [] }, changed: ["monitor_count"] });
  assert.equal(hint.text, "Found 2 displays connected, remote-access apps running (anydesk.exe) and a virtual camera (OBS Virtual Camera).");
  assert.equal(describeIntegrity({ monitor_count: 1, remote_tools: [], virtual_cameras: [] }), "Nothing unusual: one display, no remote access, no virtual camera.");
  assert.equal(describeLaptopEvent({ event_type: "OBSERVATION_UNAVAILABLE", capability: "camera", reason: "camera_start_failed" }).text,
    "The laptop could not use the webcam: the camera could not start.");
  assert.equal(describeLaptopEvent({ event_type: "CONSENT_CHANGED", capability: "microphone", granted: false }).text, "The candidate withdrew permission for the microphone.");
  const unknown = describeLaptopEvent({ event_type: "SOMETHING_NEW", nested: { a: 1 }, list: [1, 2] });
  assert.equal(unknown.title, "Something new");
  for (const payload of [{ event_type: "SOMETHING_NEW", nested: { a: 1 } }, { event_type: "INTEGRITY_HINT", hints: { remote_tools: ["x"] } }, { type: "CAMERA_OBSERVATION", face_count: 2 }]) {
    const { title, text } = describeLaptopEvent(payload);
    assert.doesNotMatch(title + text, /[{}[\]"_]|: \w+ \w+:/, JSON.stringify(payload));
  }
});

test("#125 server event durations use the console's duration format", () => {
  const [lost] = buildTimeline([{ id: 1, at: 1, event_type: "PHONE_LOST", details: { silent_ms: 6_094_000 } }]);
  assert.equal(lost.text, "No contact from the phone for 1 h 42 min.");
  const [ended] = buildTimeline([{ id: 2, at: 1, event_type: "AI_FLAG", details: { type: "FACE_ABSENT", phase: "end", duration_ms: 45_000, source: "worker" } }]);
  assert.equal(ended.text, "Face not visible: ended after 45 s.");
});

test("#127 an automatic resume after a clean reconnect reads as a sentence with the interruption", () => {
  const [row] = buildTimeline([{ id: 1, at: 1, event_type: "LAPTOP_AUTO_RESUMED", details: { degraded_ms: 4_000, wal_through: 12 } }]);
  assert.equal(row.title, "Exam resumed automatically");
  assert.match(row.text, /without an invigilator/);
  assert.doesNotMatch(row.text, /wal|12|_ms|\{/);
});
