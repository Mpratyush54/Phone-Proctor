import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { describeFindingDetails, FINDING_LABELS } from "./queue";
import { describeServerEvent } from "./timeline";

/** Master-parity worker findings (ai_worker lips.py, headpose.py, objects.py) in the console. */

const TYPES = ["SPEECH_NOT_CANDIDATE", "GLANCE_TARGET_PATTERN", "EXTRA_SCREEN"];

test("the new worker findings have the server's labels", () => {
  const server = readFileSync(new URL("../../server/src/triage.ts", import.meta.url), "utf8");
  for (const type of TYPES) {
    assert.ok(FINDING_LABELS[type], type);
    assert.ok(server.includes(`${type}: ${JSON.stringify(FINDING_LABELS[type])}`), `${type} label matches the server`);
  }
});

test("their details read as plain words", () => {
  assert.equal(describeFindingDetails("SPEECH_NOT_CANDIDATE", { samples: 6, speech_ms: 4200 }), "4 s of speech in 10 s, lips still in 6 frames");
  assert.equal(describeFindingDetails("GLANCE_TARGET_PATTERN", { direction: "down", glances: 7, yaw_deg: -3, pitch_deg: 20, span_s: 300 }),
    "7 glances down at the same spot over 5 min");
  assert.equal(describeFindingDetails("GLANCE_TARGET_PATTERN", { direction: "left", glances: 6 }), "6 glances to their left at the same spot");
  assert.equal(describeFindingDetails("EXTRA_SCREEN", { samples: 3, screens: 1 }), "1 extra screen");
  assert.equal(describeFindingDetails("EXTRA_SCREEN", { samples: 3, screens: 2 }), "2 extra screens");
  assert.equal(describeFindingDetails("EXTRA_SCREEN", {}), "");
  // Looking away with the eyes only (the face mesh's gaze), and without the cue as before.
  assert.equal(describeFindingDetails("LOOKING_AWAY_PATTERN", { direction: "right", excursions: 4, cue: "eyes" }),
    "4 times to their right within 2 minutes, with the eyes only");
  assert.equal(describeFindingDetails("LOOKING_AWAY_PATTERN", { direction: "right", excursions: 4, cue: "head" }), "4 times to their right within 2 minutes");
});

test("the timeline words a glance-target pattern like a looking-away one", () => {
  const text = describeServerEvent({ id: 1, at: 1, event_type: "AI_FLAG",
    details: { type: "GLANCE_TARGET_PATTERN", phase: "instant", details: { direction: "down", glances: 6, span_s: 240 }, source: "worker" } });
  assert.equal(text, "Keeps glancing at the same spot off the screen: 6 glances down at the same spot over 4 min.");
  const voice = describeServerEvent({ id: 2, at: 1, event_type: "AI_FLAG", details: { type: "SPEECH_NOT_CANDIDATE", phase: "start", source: "worker" } });
  assert.ok(voice.startsWith("Voice heard while the candidate's lips were still"), voice);
});
