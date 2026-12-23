import assert from "node:assert/strict";
import test from "node:test";
import { CLIP_STARTS_AT_FLAG, checkVideos, clipStatusText, clipTitle, duration, orderClips, playable, stillCaption, stillLabel, streamName, type EvidenceClip } from "./evidence";

const clip = (patch: Partial<EvidenceClip>): EvidenceClip => ({ id: "c", asset_id: null, reason: "flag", step: null, stream: "laptop:camera", status: "stored",
  started_at: 1_000, ended_at: 31_000, content_type: "video/mp4", bytes: 10, url: "/api/v1/media/a/clip", starts_at_trigger: true, error: null, ...patch });

test("flag clips say they start at the flag and how long they run", () => {
  assert.match(CLIP_STARTS_AT_FLAG, /start when the flag is raised/);
  assert.match(CLIP_STARTS_AT_FLAG, /Nothing before the flag/);
  assert.equal(clipTitle(clip({})), "Webcam, 0:30 from the flag");
  assert.equal(clipTitle(clip({ stream: "phone:camera", ended_at: null })), "Phone camera, from the flag");
  assert.equal(clipTitle(clip({ reason: "check", step: "room_scan", stream: "phone:camera", ended_at: 66_000 })), "Room scan, phone camera, 1:05");
  assert.equal(duration(125_400), "2:05");
  assert.equal(streamName(null), "Camera");
});

test("clip states read plainly; only stored clips play, audio in an audio player", () => {
  assert.equal(clipStatusText(clip({ status: "recording" })), "Recording…");
  assert.equal(clipStatusText(clip({ status: "ingesting" })), "Saving the recording…");
  assert.equal(clipStatusText(clip({ status: "failed", error: "not_started: 503" })), "Could not be recorded (recording service unavailable)");
  assert.equal(clipStatusText(clip({ status: "failed", error: "unknown_format" })), "Could not be recorded");
  assert.equal(playable(clip({})), "video");
  assert.equal(playable(clip({ content_type: "audio/ogg" })), "audio");
  assert.equal(playable(clip({ status: "recording" })), null);
  assert.equal(playable(clip({ url: null })), null);
});

test("clips order playable first; recorded checks group by step in check order", () => {
  const rows = [clip({ id: "f", status: "failed" }), clip({ id: "r", status: "recording" }), clip({ id: "s2", started_at: 5 }), clip({ id: "s1", started_at: 1 })];
  assert.deepEqual(orderClips(rows).map((c) => c.id), ["s1", "s2", "r", "f"]);
  const groups = checkVideos([clip({ id: "a", reason: "check", step: "placement" }), clip({ id: "b", reason: "check", step: "room_scan" }),
    clip({ id: "c", reason: "flag" }), clip({ id: "d", reason: "check", step: "room_scan", stream: "phone:camera" })]);
  assert.deepEqual(groups.map((g) => [g.step, g.title, g.clips.map((c) => c.id)]), [["room_scan", "Room scan", ["b", "d"]], ["placement", "Phone placement", ["a"]]]);
});

test("still alt text names the flag, the camera and the time", () => {
  assert.equal(stillLabel({ stream: "phone:camera", captured_at: 5 }, "Another person in view", () => "10:00:05"), "Another person in view: phone camera frame at 10:00:05");
  assert.equal(stillLabel({ stream: null, captured_at: null }, "Flag"), "Flag: camera frame");
  assert.equal(stillLabel({ stream: "phone:front", captured_at: 5 }, "Another person in view", () => "10:00:05"), "Another person in view: phone room view frame at 10:00:05", "#126");
});

test("#125 a flag still has a visible caption: camera and time", () => {
  assert.equal(stillCaption({ stream: "laptop:camera", captured_at: 5 }, () => "10:00:05"), "Webcam · 10:00:05");
  assert.equal(stillCaption({ stream: null, captured_at: null }), "Camera");
});
