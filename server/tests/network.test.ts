import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { FINDING_LABELS, FINDING_TYPES, RISK, WORKER_FINDING_TYPES, findingSchema, listQueue, triageTick, type FindingType } from "../src/triage.js";
import { NETWORK_TIMING } from "../src/signals.js";
import { NETWORK_LIMITS, assertNetworkReady, hotspotVerdict, networkHash, networkSummary, noteNetworkLock, noteNetworkStatus, notePhoneNetwork,
  prepareNetworkStatus, subnetClass, type NetworkState } from "../src/network.js";

const NETWORK_TYPES: FindingType[] = ["NETWORK_LOCK_OFF", "NETWORK_LOCK_TAMPERED", "NETWORK_LOCK_UNAVAILABLE", "NOT_ON_HOTSPOT", "HOTSPOT_EXTRA_DEVICES", "NETWORK_DATA_SPIKE"];
import { policySchema, SECURE_DEFAULT_POLICY } from "../src/validation.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * Laptop network lock and phone hotspot (network.ts): lock and hotspot reports from the laptop's
 * journal become review items; a required hotspot or lock gates the start.
 */

function fixture(policy: Record<string, unknown> = { camera: true, prechecks: false }, opts: { consent?: boolean; state?: string } = {}) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "NET", "Network exam", policy);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Candidate 1" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  if (opts.consent !== false) grantConsent(store, session.id, laptop.device_credential_id);
  session.desired = session.observed = opts.state ?? "IN_EXAM";
  let seq = 0;
  const event = (payload: Record<string, unknown>, at = Date.now()) => {
    seq += 1;
    const body = { observed_at: at / 1000, ...payload };
    return store.ingestEvent(session.id, seq, `b-${session.id}-${seq}`, createHash("sha256").update(JSON.stringify(body)).digest("hex"), body);
  };
  // The journal events as store.ingestEvent applies them, on the test's clock (ingest uses the wall clock).
  const lock = (state: string, extra: Record<string, unknown> = {}, at = Date.now()) =>
    noteNetworkLock(store, session.id, ++seq, { event_type: "NETWORK_LOCK", state, available: !["unavailable", "tampered", "failed"].includes(state),
      observed_at: at / 1000, ...extra }, at);
  const status = (wifi: Record<string, unknown>, extra: Record<string, unknown> = {}, at = Date.now()) => {
    const prepared = prepareNetworkStatus(store, session.id, { event_type: "NETWORK_STATUS", wifi: { connected: true, ...wifi }, observed_at: at / 1000, ...extra });
    if (prepared.apply) noteNetworkStatus(store, session.id, ++seq, prepared.payload, at);
    return prepared;
  };
  const episodes = (type?: FindingType) => (session.ai?.episodes ?? []).filter((e) => type ? e.type === type : NETWORK_TYPES.includes(e.type));
  const open = (type: FindingType) => episodes(type).filter((e) => e.endedAt === undefined);
  const start = () => store.acceptCommand(ctx, session.id, "EXAM_START", randomUUID(), {});
  return { store, ctx, exam, session, laptop, event, lock, status, episodes, open, start };
}

const HOTSPOT = { camera: true, prechecks: false, hotspot_required: true };
const LOCKED = { camera: true, prechecks: false, network_lock_required: true };
const BSSID = "AA-BB-CC-DD-EE-01";

// ---------------------------------------------------------------- contract

test("network finding types are server signals with a weight and a neutral label; tampering queues at once", () => {
  for (const type of ["NETWORK_LOCK_OFF", "NETWORK_LOCK_TAMPERED", "NETWORK_LOCK_UNAVAILABLE", "NOT_ON_HOTSPOT", "HOTSPOT_EXTRA_DEVICES", "NETWORK_DATA_SPIKE"] as FindingType[]) {
    assert.ok(FINDING_TYPES.includes(type), type);
    assert.ok(!(WORKER_FINDING_TYPES as readonly string[]).includes(type));
    assert.ok(RISK.severity[type].weight > 0);
    assert.doesNotMatch(FINDING_LABELS[type], /cheat|suspicious|violation|fraud/i);
  }
  const now = Date.now();
  assert.equal(findingSchema.safeParse({ finding_id: "finding-001", episode_id: "episode-001", session_id: "00000000-0000-4000-8000-000000000000",
    type: "NETWORK_LOCK_TAMPERED", phase: "instant", confidence: 1, started_at: now, detector: { name: "x", version: "1" } }).success, false,
  "the AI worker cannot report a network finding");
  assert.equal(RISK.severity.NETWORK_LOCK_TAMPERED.immediate, true);
  assert.equal(RISK.queueAfterMs.NETWORK_LOCK_OFF, 0);
  assert.equal(RISK.queueAfterMs.NOT_ON_HOTSPOT, 0);
});

test("policy: network_lock_required and hotspot_required are booleans; new exams require the lock, not the hotspot", () => {
  assert.equal(policySchema.safeParse({ network_lock_required: true, hotspot_required: false }).success, true);
  assert.equal(policySchema.safeParse({ capabilities: { network_lock_required: true, hotspot_required: true } }).success, true);
  assert.equal(policySchema.safeParse({ hotspot_required: "yes" }).success, false);
  assert.equal(SECURE_DEFAULT_POLICY.network_lock_required, true);
  assert.equal((SECURE_DEFAULT_POLICY as Record<string, unknown>).hotspot_required, undefined, "the hotspot rule is off by default");
  const f = fixture({ capabilities: { network_lock_required: true, hotspot_required: true } });
  const policy = f.store.capturePolicy(f.exam.id);
  assert.equal(policy.networkLockRequired, true);
  assert.equal(policy.hotspotRequired, true);
  const g = fixture({ camera: true });
  assert.equal(g.store.capturePolicy(g.exam.id).networkLockRequired, false);
  for (const file of ["../../contracts/v1/policy.schema.json", "../../contracts/v1/schemas/policy.schema.json"]) {
    const schema = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
    assert.deepEqual(schema.properties.capabilities.properties.network_lock_required, { type: "boolean" }, file);
    assert.deepEqual(schema.properties.capabilities.properties.hotspot_required, { type: "boolean" }, file);
  }
  const yaml = readFileSync(new URL("../../contracts/v1/openapi.yaml", import.meta.url), "utf8");
  assert.ok(yaml.includes("/api/v1/sessions/{id}/phone-network:"));
  assert.match(yaml, /NOT_ON_HOTSPOT/);
});

// ---------------------------------------------------------------- lock

test("an engaged lock raises nothing; tampering mid-exam opens a high item at once and closes when the lock is back", () => {
  const f = fixture(LOCKED);
  const t = Date.now();
  f.lock("ready", {}, t - 5_000);
  f.lock("engaged", { filters: 7 }, t);
  triageTick(f.store, t + 60_000);
  assert.equal(f.episodes().length, 0);
  f.lock("tampered", { reason: "service_stopped" }, t + 61_000);
  const [tampered] = f.open("NETWORK_LOCK_TAMPERED");
  assert.ok(tampered, "open at once");
  assert.deepEqual(tampered.details, { reason: "service_stopped" });
  triageTick(f.store, t + 62_000);
  const items = listQueue(f.store, f.ctx, f.exam.id).items.filter((i) => i.session_id === f.session.id);
  assert.ok(items.some((i) => i.severity === "high"), JSON.stringify(items.map((i) => i.severity)));
  f.lock("engaged", {}, t + 90_000);
  assert.equal(f.open("NETWORK_LOCK_TAMPERED").length, 0, "the lock is back");
  assert.equal(f.episodes("NETWORK_LOCK_TAMPERED")[0].endedAt, t + 90_000);
});

test("a failed lock counts after its grace and queues a medium item; a release that a pause follows leaves no trace", () => {
  const f = fixture(LOCKED);
  const t = Date.now();
  f.lock("failed", { reason: "wfp_error_0x80320009" }, t);
  triageTick(f.store, t + NETWORK_TIMING.lockOffGraceMs - 1);
  assert.equal(f.episodes().length, 0, "within the grace");
  triageTick(f.store, t + NETWORK_TIMING.lockOffGraceMs);
  const [off] = f.open("NETWORK_LOCK_OFF");
  assert.deepEqual(off.details, { reason: "wfp_error_0x80320009", state: "failed" });
  triageTick(f.store, t + NETWORK_TIMING.lockOffGraceMs + 1);
  assert.ok(listQueue(f.store, f.ctx, f.exam.id).items.some((i) => i.session_id === f.session.id && i.severity === "medium"));

  const g = fixture(LOCKED);
  g.lock("engaged", {}, t);
  g.lock("released", { reason: "pause" }, t + 1_000);
  g.session.desired = g.session.observed = "PAUSED";
  triageTick(g.store, t + 120_000);
  assert.equal(g.episodes().length, 0, "the release raced the staff pause");

  const h = fixture({ camera: true, prechecks: false });
  h.lock("engaged", {}, t);
  h.lock("released", { reason: "heartbeat_lost" }, t + 1_000);
  triageTick(h.store, t + 1_000 + NETWORK_TIMING.lockOffGraceMs);
  assert.deepEqual(h.open("NETWORK_LOCK_OFF")[0]?.details, { reason: "heartbeat_lost", state: "released" }, "released mid-exam, even when not required");
});

test("a lock that cannot apply: a review item when required, a low timeline note when not; a required lock never reported is noted", () => {
  const t = Date.now();
  const f = fixture({ camera: true, prechecks: false });
  f.lock("unavailable", { reason: "service_missing" }, t);
  assert.deepEqual(f.open("NETWORK_LOCK_UNAVAILABLE")[0]?.details, { reason: "service_missing" });
  assert.equal(f.open("NETWORK_LOCK_OFF").length, 0);
  triageTick(f.store, t + 1);
  assert.equal(listQueue(f.store, f.ctx, f.exam.id).items.filter((i) => i.session_id === f.session.id).length, 0, "not queued on its own");

  const g = fixture(LOCKED);
  g.lock("unavailable", { reason: "service_missing" }, t);
  triageTick(g.store, t + NETWORK_TIMING.lockOffGraceMs);
  assert.deepEqual(g.open("NETWORK_LOCK_OFF")[0]?.details, { reason: "service_missing", state: "unavailable" });

  const h = fixture(LOCKED);
  triageTick(h.store, t);
  triageTick(h.store, t + NETWORK_TIMING.lockFirstReportMs - 1);
  assert.equal(h.episodes().length, 0);
  triageTick(h.store, t + NETWORK_TIMING.lockFirstReportMs);
  const [unreported] = h.open("NETWORK_LOCK_OFF");
  assert.deepEqual(unreported?.details, { reason: "not_reported" });
  assert.equal(unreported.source, "server");
  h.lock("engaged", {}, t + NETWORK_TIMING.lockFirstReportMs + 5_000);
  assert.equal(h.open("NETWORK_LOCK_OFF").length, 0, "a report ends it");

  const k = fixture({ camera: true, prechecks: false });
  triageTick(k.store, t);
  triageTick(k.store, t + 10 * NETWORK_TIMING.lockFirstReportMs);
  assert.equal(k.episodes().length, 0, "an app without the lock is not noted when the lock is not required");
});

test("start: a required lock the laptop says it cannot apply refuses the start; development servers accept a development laptop", () => {
  const f = fixture(LOCKED, { state: "READY" });
  f.lock("unavailable", { reason: "service_missing" });
  assert.throws(f.start, (e: { code?: string; message?: string }) => e.code === "NETWORK_LOCK_UNAVAILABLE" && /service missing/.test(e.message ?? ""));
  f.lock("ready");
  assert.doesNotThrow(f.start);

  const g = fixture(LOCKED, { state: "READY" });
  g.lock("unavailable", { reason: "development" });
  assert.throws(g.start, /cannot block other internet access/, "a store without createApp is strict");
  g.store.networkDevelopment = true;
  assert.doesNotThrow(g.start);

  const h = fixture(LOCKED, { state: "READY" });
  assert.doesNotThrow(h.start, "an app that never reports the lock may start; staff see NETWORK_LOCK_OFF once live");

  const k = fixture({ camera: true, prechecks: false }, { state: "READY" });
  k.lock("unavailable", { reason: "unsupported_os" });
  assert.doesNotThrow(k.start, "not required");
});

// ---------------------------------------------------------------- hotspot

test("hotspot verdict: BSSID, then SSID, then the phone's tethering with a default hotspot subnet", () => {
  const now = Date.now();
  const laptop = { at: now, seq: 1, wifi: true, ssid: "s1", bssid: "b1", subnet: "android_default" };
  const v = (n: NetworkState) => hotspotVerdict(n, now);
  assert.deepEqual(v({}), { verdict: "unknown", reason: "not_reported" });
  assert.deepEqual(v({ laptop: { ...laptop, at: now - NETWORK_TIMING.statusStaleMs - 1 } }), { verdict: "unknown", reason: "stale" });
  assert.deepEqual(v({ laptop: { ...laptop, wifi: false }, phone: { at: now, bssid: "b1" } }), { verdict: "off", reason: "not_wifi" });
  assert.deepEqual(v({ laptop, phone: { at: now, bssid: "b1", ssid: "other" } }), { verdict: "on", reason: "bssid" });
  assert.deepEqual(v({ laptop, phone: { at: now, bssid: "b2", ssid: "s1" } }), { verdict: "off", reason: "bssid_mismatch" });
  assert.deepEqual(v({ laptop, phone: { at: now, ssid: "s1" } }), { verdict: "on", reason: "ssid" });
  assert.deepEqual(v({ laptop, phone: { at: now, ssid: "s2" } }), { verdict: "off", reason: "ssid_mismatch" });
  assert.deepEqual(v({ laptop, phone: { at: now, tethering: false } }), { verdict: "off", reason: "phone_hotspot_off" });
  assert.deepEqual(v({ laptop, phone: { at: now, tethering: true } }), { verdict: "likely", reason: "hotspot_subnet" });
  assert.deepEqual(v({ laptop: { ...laptop, subnet: "other" }, phone: { at: now, tethering: true } }), { verdict: "unknown", reason: "unverifiable" });
  assert.deepEqual(v({ laptop }), { verdict: "unknown", reason: "phone_not_reported" });
  assert.equal(subnetClass("192.168.43.1"), "android_default");
  assert.equal(subnetClass("172.20.10.1"), "iphone_default");
  assert.equal(subnetClass("172.20.10.17"), "other", "the iPhone hotspot is a /28");
  assert.equal(subnetClass("192.168.1.1"), "other");
  assert.equal(subnetClass("300.1.1.1"), undefined);
});

test("network status: kept only for hotspot exams with consent, names hashed per session, the gateway reduced to a subnet class", () => {
  const raw = { wifi: { ssid: "Asha's Phone", bssid: BSSID, gateway: "192.168.43.1", interface: "Wi-Fi" }, hotspot_peers: 0, traffic: { tx_kbps: 900.4, rx_kbps: 300 } };
  const f = fixture(HOTSPOT);
  f.event({ event_type: "NETWORK_STATUS", wifi: { connected: true, ...raw.wifi }, hotspot_peers: 0, traffic: raw.traffic });
  assert.equal(f.session.signals?.network?.laptop?.subnet, "android_default", "ingest applies the kept report");
  const stored = f.store.events.filter((e) => e.sessionId === f.session.id).at(-1)!.payload as Record<string, unknown>;
  const text = JSON.stringify(stored);
  assert.doesNotMatch(text, /Asha|aa:bb|AA-BB|192\.168|Wi-Fi/, text);
  assert.equal(stored.ssid_hash, networkHash(f.store, f.session.id, "ssid", "Asha's Phone"));
  assert.equal(stored.bssid_hash, networkHash(f.store, f.session.id, "bssid", "aa:bb:cc:dd:ee:01"), "BSSID spelling is normalised");
  assert.equal(stored.gateway_subnet, "android_default");
  assert.equal(stored.tx_kbps, 900);
  assert.notEqual(networkHash(f.store, "another-session", "ssid", "Asha's Phone"), stored.ssid_hash, "unlinkable across sessions");
  assert.equal(networkHash(f.store, f.session.id, "bssid", "02:00:00:00:00:00"), undefined, "Android's placeholder MAC is no BSSID");

  const g = fixture({ camera: true, prechecks: false });
  g.event({ event_type: "NETWORK_STATUS", wifi: raw.wifi });
  assert.deepEqual(g.store.events.at(-1)!.payload, { event_type: "NETWORK_STATUS", withheld: "not_required" });
  assert.equal(g.session.signals?.network?.laptop, undefined);
  const h = fixture(HOTSPOT, { consent: false });
  h.event({ event_type: "NETWORK_STATUS", wifi: raw.wifi });
  assert.deepEqual(h.store.events.at(-1)!.payload, { event_type: "NETWORK_STATUS", withheld: "no_consent" });
  assert.equal(h.session.signals?.network?.laptop, undefined);
});

test("NETWORK_LOCK events reach triage through event ingest, in sequence order, without needing the integrity consent", () => {
  const f = fixture(LOCKED, { consent: false });
  f.event({ event_type: "NETWORK_LOCK", state: "engaged", available: true });
  f.event({ event_type: "NETWORK_LOCK", state: "tampered", available: false, reason: "filters_removed" });
  assert.equal(f.open("NETWORK_LOCK_TAMPERED").length, 1);
  assert.equal(f.session.signals!.network!.lock!.state, "tampered");
  // An older report arriving late changes nothing; an unknown state is ignored.
  noteNetworkLock(f.store, f.session.id, 1, { event_type: "NETWORK_LOCK", state: "engaged" });
  f.event({ event_type: "NETWORK_LOCK", state: "off" });
  assert.equal(f.session.signals!.network!.lock!.state, "tampered");
  assert.equal(f.session.signals!.network!.lock!.reason, "filters_removed");
  // Only a state the laptop can be in, and a plain reason.
  f.event({ event_type: "NETWORK_LOCK", state: "failed", available: true, reason: "<script>x</script>" });
  assert.equal(f.session.signals!.network!.lock!.available, false, "a failed lock is never available");
  assert.match(f.session.signals!.network!.lock!.reason!, /^[A-Za-z0-9_:.-]+$/);
});

test("start: a required hotspot refuses until the laptop is verifiably on the phone's hotspot", () => {
  const f = fixture(HOTSPOT, { state: "READY" });
  assert.throws(f.start, (e: { code?: string; message?: string }) => e.code === "NOT_ON_HOTSPOT" && /not reported its network/.test(e.message ?? ""));
  f.status({ ssid: "Home", bssid: "11:22:33:44:55:66", gateway: "192.168.1.1" });
  assert.throws(f.start, /phone has not reported its hotspot/);
  notePhoneNetwork(f.store, f.session.id, { tethering: true, ssid: null, bssid: BSSID });
  assert.throws(f.start, (e: { message?: string }) => /different Wi-Fi network/.test(e.message ?? ""));
  f.status({ connected: false });
  assert.throws(f.start, /not on Wi-Fi/);
  f.status({ ssid: "Asha's Phone", bssid: "aa:bb:cc:dd:ee:01", gateway: "192.168.43.1" });
  assert.doesNotThrow(f.start);
  assert.equal(networkSummary(f.store, f.session.id)?.hotspot?.verdict, "on");

  // Android without the BSSID: the phone's tethering and the default subnet are enough.
  const g = fixture(HOTSPOT, { state: "READY" });
  notePhoneNetwork(g.store, g.session.id, { tethering: true });
  g.status({ ssid: "AndroidAP", gateway: "192.168.43.1" });
  assert.doesNotThrow(g.start);
  const h = fixture(HOTSPOT, { state: "READY" });
  notePhoneNetwork(h.store, h.session.id, { tethering: true });
  h.status({ ssid: "AndroidAP", gateway: "10.27.4.1" });
  assert.throws(h.start, /cannot confirm/, "a random hotspot subnet cannot be verified without the phone's SSID or BSSID");
  // Recovery of a running session is not a new start: not gated.
  assert.doesNotThrow(() => assertNetworkReady(fixture({ camera: true }).store, randomUUID()));
});

test("mid-exam: leaving the hotspot, extra devices on it and a sustained data spike become review items", () => {
  const t = Date.now();
  const f = fixture(HOTSPOT);
  notePhoneNetwork(f.store, f.session.id, { tethering: true, bssid: BSSID }, t);
  f.status({ bssid: BSSID, gateway: "192.168.43.1" }, { hotspot_peers: 0, traffic: { tx_kbps: 3_000, rx_kbps: 500 } }, t);
  triageTick(f.store, t + 120_000);
  assert.equal(f.episodes().length, 0, "on the hotspot, alone, the exam's own traffic");

  f.status({ bssid: BSSID, gateway: "192.168.43.1" }, { hotspot_peers: 2, traffic: { tx_kbps: NETWORK_LIMITS.txKbps + 1, rx_kbps: 500 } }, t + 130_000);
  triageTick(f.store, t + 130_000 + NETWORK_TIMING.extraDevicesAfterMs);
  assert.deepEqual(f.open("HOTSPOT_EXTRA_DEVICES")[0]?.details, { devices: 2 });
  assert.deepEqual(f.open("NETWORK_DATA_SPIKE")[0]?.details, { tx_kbps: NETWORK_LIMITS.txKbps + 1, rx_kbps: 500 });

  const at = t + 300_000;
  f.status({ bssid: "11:22:33:44:55:66", gateway: "192.168.1.1" }, { hotspot_peers: 9 }, at);
  triageTick(f.store, at + NETWORK_TIMING.hotspotGraceMs);
  assert.deepEqual(f.open("NOT_ON_HOTSPOT")[0]?.details, { reason: "bssid_mismatch" });
  assert.equal(f.open("HOTSPOT_EXTRA_DEVICES").length, 1, "still open: a cleared condition ends after its debounce");
  triageTick(f.store, at + NETWORK_TIMING.networkCloseAfterMs + 1);
  assert.equal(f.open("HOTSPOT_EXTRA_DEVICES").length, 0, "devices on another network say nothing about the hotspot");
  assert.equal(f.open("NETWORK_DATA_SPIKE").length, 0, "the spike ended");
  assert.ok(listQueue(f.store, f.ctx, f.exam.id).items.some((i) => i.session_id === f.session.id), "not on the hotspot queues");

  f.status({ bssid: BSSID, gateway: "192.168.43.1" }, { hotspot_peers: 0 }, at + 200_000);
  triageTick(f.store, at + 200_000 + NETWORK_TIMING.networkCloseAfterMs);
  assert.equal(f.open("NOT_ON_HOTSPOT").length, 0, "back on the hotspot");
});

test("network episodes close when the exam ends; nothing opens before the exam", () => {
  const t = Date.now();
  const f = fixture(LOCKED, { state: "READY" });
  f.lock("tampered", { reason: "filters_removed" }, t);
  assert.equal(f.episodes().length, 0, "not taking the exam");
  f.session.desired = f.session.observed = "IN_EXAM";
  triageTick(f.store, t + 1_000);
  assert.equal(f.open("NETWORK_LOCK_TAMPERED").length, 1, "the standing state counts once the exam runs");
  // A staff pause lifts the lock on purpose: what was open ends, and comes back if it still holds on resume.
  f.session.desired = f.session.observed = "PAUSED";
  triageTick(f.store, t + 1_500);
  assert.equal(f.open("NETWORK_LOCK_TAMPERED").length, 0, "ended by the pause");
  f.session.desired = f.session.observed = "IN_EXAM";
  triageTick(f.store, t + 1_800);
  assert.equal(f.open("NETWORK_LOCK_TAMPERED").length, 1, "still removed after the resume");
  f.session.desired = f.session.observed = "ENDED";
  triageTick(f.store, t + 2_000);
  assert.equal(f.open("NETWORK_LOCK_TAMPERED").length, 0);
});

// ---------------------------------------------------------------- HTTP

test("phone-network: phone credential only, hotspot exams only, the report is stored hashed; the laptop learns the policy on resume", async () => {
  const f = fixture({ ...HOTSPOT, phone_evidence: true });
  const phone = f.store.redeemPhonePairing(f.session.id, f.store.issuePairingToken(f.ctx, f.session.id).token);
  const live = new LiveDesk(f.store);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), f.store, live));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const post = (headers: Record<string, string>, body: unknown) => fetch(`${base}/sessions/${f.session.id}/phone-network`,
    { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const auth = { authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id };
  try {
    assert.equal((await post({}, { tethering: true })).status, 401);
    assert.equal((await post({ authorization: `Bearer ${f.laptop.refresh_token}`, "x-device-credential-id": f.laptop.device_credential_id }, { tethering: true })).status, 401,
      "the laptop cannot speak for the phone");
    assert.equal((await post(auth, { tethering: true, extra: 1 })).status, 400);
    assert.equal((await post(auth, { tethering: true, ssid: "Asha's Phone", bssid: BSSID })).status, 204);
    const phoneNet = f.session.signals!.network!.phone!;
    assert.equal(phoneNet.tethering, true);
    assert.equal(phoneNet.bssid, networkHash(f.store, f.session.id, "bssid", BSSID));
    assert.doesNotMatch(JSON.stringify(f.session.signals), /Asha/);
    const policy = f.store.policies.get(f.store.exams.get(f.exam.id)!.policyId!)!;
    policy.body = { ...(policy.body as object), hotspot_required: false };
    const refused = await post(auth, { tethering: true });
    assert.equal(refused.status, 409, "only for exams that use the hotspot");
    assert.equal(f.store.networkDevelopment, true, "a test server is not production");
  } finally {
    live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const gateway = readFileSync(new URL("../src/gateway.ts", import.meta.url), "utf8");
  assert.match(gateway, /network_lock_required: policy\.open && policy\.networkLockRequired/);
  assert.match(gateway, /hotspot_required: policy\.open && policy\.hotspotRequired/);
});
