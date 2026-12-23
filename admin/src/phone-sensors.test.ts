import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { FINDING_LABELS, describeFinding, describeFindingDetails } from "./queue.ts";
import { phoneSensorObservations } from "./desk-status.ts";
import { describeServerEvent } from "./timeline.ts";

/** Phone lockdown mode: the phone's sensor state on the live tile, in the queue and in the timeline. */

test("the live tile shows the phone's sensor state the server reports, in plain words, most telling first", () => {
  assert.deepEqual(phoneSensorObservations(undefined), []);
  assert.deepEqual(phoneSensorObservations({ flags: [] }), []);
  assert.deepEqual(phoneSensorObservations({ flags: ["magnetic", "moved"], at: 5 }).map((o) => o.label),
    ["Phone moved from its place", "Phone senses a magnet or device nearby"]);
  assert.deepEqual(phoneSensorObservations({ flags: ["to_ear", "covered", "unavailable"] }).map((o) => o.label),
    ["Phone held to the ear", "Phone covered or put away", "Phone sensors not reporting"]);
  assert.equal(phoneSensorObservations({ flags: ["moved"], at: 1234 })[0].at, 1234);
  assert.deepEqual(phoneSensorObservations({ flags: ["levitating"] }), [], "an unknown word is never shown raw");
  const desk = readFileSync(new URL("./components/ProctorDesk.tsx", import.meta.url), "utf8");
  assert.match(desk, /phoneSensorObservations\(row\.phone_sensors\)/, "wired into the wall tile");
});

test("sensor flags read as sentences with their facts, credited to the phone's sensors", () => {
  const now = 1_000_000;
  for (const type of ["PHONE_MOVED", "PHONE_TO_EAR", "PHONE_COVERED", "MAGNETIC_ANOMALY", "PHONE_SENSORS_UNAVAILABLE"]) assert.ok(FINDING_LABELS[type], type);
  assert.equal(describeFindingDetails("PHONE_MOVED", { reason: "turned", tilt_deg: 45, motion: 0.5 }), "turned 45° from where it lay at the start");
  assert.equal(describeFindingDetails("PHONE_MOVED", { reason: "motion", tilt_deg: 5, motion: 3 }), "carried or shaken (3 m/s²)");
  assert.equal(describeFindingDetails("PHONE_TO_EAR", { tilt_deg: 80 }), "something close to the screen with the phone raised 80°");
  assert.equal(describeFindingDetails("PHONE_COVERED", { camera_dark: true, light: "dark" }), "dark and covered, and its camera shows nothing");
  assert.equal(describeFindingDetails("MAGNETIC_ANOMALY", { change_ut: 120 }), "magnetic field changed by 120 µT");
  assert.equal(describeFindingDetails("PHONE_SENSORS_UNAVAILABLE", { reason: "stopped" }), "stopped arriving while the phone was still connected");
  assert.match(describeFindingDetails("PHONE_SENSORS_UNAVAILABLE", { reason: "not_consented" }), /did not show the sensor notice/);
  const line = describeFinding({ type: "PHONE_TO_EAR", source: "phone", started_at: now - 30_000, ended_at: null, details: { tilt_deg: 80 } }, now);
  assert.match(line, /^Phone held to the ear: something close to the screen/);
  assert.match(line, /from the phone's sensors$/);
  const event = describeServerEvent({ id: 1, at: now, event_type: "AI_FLAG", details: { type: "PHONE_MOVED", phase: "start", source: "phone", details: { reason: "turned", tilt_deg: 30 } } });
  assert.match(JSON.stringify(event), /Phone moved from its place/);
  assert.match(JSON.stringify(event), /From the phone's sensors/);
});
