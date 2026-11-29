import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { describeFindingDetails, FINDING_LABELS } from "./queue";
import { describeLaptopEvent } from "./timeline";
import { describeOutcome } from "./bulk";
import { SECURE_DEFAULT_POLICY } from "./exam-defaults";

/** Laptop network lock and phone hotspot (server/src/network.ts) in the console. */

const NETWORK_TYPES = ["NETWORK_LOCK_OFF", "NETWORK_LOCK_TAMPERED", "NETWORK_LOCK_UNAVAILABLE", "NOT_ON_HOTSPOT", "HOTSPOT_EXTRA_DEVICES", "NETWORK_DATA_SPIKE"];

test("network findings have the server's labels and plain details", () => {
  const server = readFileSync(new URL("../../server/src/triage.ts", import.meta.url), "utf8");
  for (const type of NETWORK_TYPES) {
    assert.ok(FINDING_LABELS[type], type);
    assert.ok(server.includes(`${type}: ${JSON.stringify(FINDING_LABELS[type])}`), `${type} label matches the server`);
  }
  assert.equal(describeFindingDetails("NETWORK_LOCK_TAMPERED", { reason: "service_stopped" }), "the blocking service was stopped");
  assert.equal(describeFindingDetails("NETWORK_LOCK_OFF", { reason: "not_reported" }), "the laptop app never reported it");
  assert.equal(describeFindingDetails("NETWORK_LOCK_OFF", { state: "unavailable", reason: "service_missing" }), "not available on this laptop: the blocking service is not installed");
  assert.equal(describeFindingDetails("NETWORK_LOCK_OFF", { state: "failed", reason: "wfp_error_5" }), "could not be applied");
  assert.equal(describeFindingDetails("NOT_ON_HOTSPOT", { reason: "bssid_mismatch" }), "on a different Wi-Fi network");
  assert.equal(describeFindingDetails("HOTSPOT_EXTRA_DEVICES", { devices: 2 }), "2 other devices seen on the hotspot");
  assert.equal(describeFindingDetails("HOTSPOT_EXTRA_DEVICES", { devices: 1 }), "1 other device seen on the hotspot");
  assert.equal(describeFindingDetails("NETWORK_DATA_SPIKE", { tx_kbps: 9_000, rx_kbps: 500 }), "sending 9 Mbit/s, receiving 0.5 Mbit/s");
});

test("network reports read as sentences in the timeline", () => {
  assert.equal(describeLaptopEvent({ event_type: "NETWORK_LOCK", state: "engaged" }).text, "Other internet access on the laptop is blocked.");
  assert.equal(describeLaptopEvent({ event_type: "NETWORK_LOCK", state: "released", reason: "pause" }).text, "The laptop's internet block was lifted: the exam was paused.");
  assert.equal(describeLaptopEvent({ event_type: "NETWORK_LOCK", state: "tampered", reason: "filters_removed" }).text,
    "The laptop's internet block was removed: the block was removed from Windows.");
  assert.equal(describeLaptopEvent({ event_type: "NETWORK_STATUS", wifi_connected: true, hotspot_peers: 0, ssid_hash: "abc" }).text, "The laptop is on Wi-Fi, no other devices on its network.");
  assert.equal(describeLaptopEvent({ event_type: "NETWORK_STATUS", wifi_connected: false }).text, "The laptop is not on Wi-Fi.");
  assert.equal(describeLaptopEvent({ event_type: "NETWORK_STATUS", withheld: "no_consent" }).text, "The laptop's network report was not kept.");
  for (const payload of [{ event_type: "NETWORK_LOCK", state: "weird", reason: "x_y" }, { event_type: "NETWORK_STATUS", wifi_connected: true, ssid_hash: "abcdef" }]) {
    const { title, text } = describeLaptopEvent(payload);
    assert.doesNotMatch(title + text, /[{}[\]"_]|abcdef/, JSON.stringify(payload));
  }
});

test("exam setup offers both network options; new exams block other internet access; bulk refusals are worded", () => {
  assert.equal(SECURE_DEFAULT_POLICY.network_lock_required, true);
  assert.equal((SECURE_DEFAULT_POLICY as Record<string, unknown>).hotspot_required, undefined);
  const page = readFileSync(new URL("./pages/ExamSetup.tsx", import.meta.url), "utf8");
  assert.match(page, /network_lock_required: \{ title: "Block other internet access on the laptop during the exam \(Windows\)"/);
  assert.match(page, /hotspot_required: \{ title: "Require the laptop to use the phone's hotspot"/);
  const outcome = describeOutcome("Start", { accepted: 0, total: 2, rejected: [{ session_id: "a", ok: false, error: "NOT_ON_HOTSPOT" },
    { session_id: "b", ok: false, error: "NETWORK_LOCK_UNAVAILABLE" }] }, new Map([["a", "Asha"], ["b", "Ben"]]));
  assert.match(outcome.failures, /Asha: laptop not on the phone's hotspot; Ben: laptop cannot block other internet access/);
});
