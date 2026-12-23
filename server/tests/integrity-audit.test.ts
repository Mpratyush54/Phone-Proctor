import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Store } from "../src/store.js";
import { findNotice, noticeHash, recordConsent, STILL_ACCEPTED } from "../src/consent.js";
import { integrityAuditAllowed } from "../src/consent-gate.js";
import { AUDIT_HINT_FIELDS, SIGNAL_TIMING, blockedAppsThatCount, prepareIntegrityHint } from "../src/signals.js";
import { FINDING_LABELS, RISK, listQueue, triageTick, type FindingType } from "../src/triage.js";
import { prepareNetworkStatus, noteNetworkStatus } from "../src/network.js";
import { policySchema } from "../src/validation.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * The laptop's running-app and device audit (desktop pp-sysaudit + pp-core audit.rs; master's
 * network/advanced_monitor.py process audit, screen/hardware_monitor.py and network/integrity_monitor.py):
 * consent laptop.integrity.v2, what the server keeps of it, the findings it raises and the review
 * queue items they open. Nothing here ever fails a candidate on its own.
 */

function fixture(opts: { integrity?: "v1" | "v2"; policy?: Record<string, unknown> } = {}) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "AUD", "Audit exam", opts.policy ?? { camera: true, prechecks: false });
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Candidate 1" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  if (opts.integrity === "v1") {
    // An older laptop app (the Python agent) still shows laptop.integrity.v1.
    grantConsent(store, session.id, laptop.device_credential_id, true, ["camera", "screen"]);
    const v1 = findNotice("laptop.integrity.v1")!.notice;
    recordConsent(store, session.id, laptop.device_credential_id, { consents: [{ notice_id: v1.id, notice_sha256: noticeHash(v1.text.en), granted: true }] });
  } else {
    grantConsent(store, session.id, laptop.device_credential_id);
  }
  session.desired = session.observed = "IN_EXAM";
  let seq = 0;
  const event = (payload: Record<string, unknown>) => {
    seq += 1;
    return store.ingestEvent(session.id, seq, `b-${seq}`, createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload);
  };
  const hint = (hints: Record<string, unknown>, changed: string[] = Object.keys(hints)) =>
    event({ event_type: "INTEGRITY_HINT", capability: "workspace", hints: { ...CLEAN, ...hints }, changed, observed_at: Date.now() / 1000 });
  const episodes = (type?: FindingType) => (session.ai?.episodes ?? []).filter((e) => !type || e.type === type);
  const open = (type: FindingType) => episodes(type).filter((e) => e.endedAt === undefined);
  return { store, ctx, exam, session, laptop, event, hint, episodes, open };
}

const CLEAN = {
  monitor_count: 1, remote_session: false, remote_tools: [], hypervisor: false, virtual_cameras: [], capture_excluded_windows: [],
  display_targets: 1, untrusted_processes: [], blocked_apps: [], script_engines: [], remote_connections: [], audio_devices: [], capture_devices: [], usb_storage: [],
};

// ---------------------------------------------------------------- consent

test("laptop.integrity.v2 names the audit; v1 stays accepted for older laptop apps, which keep only the original hints", () => {
  const v2 = findNotice("laptop.integrity.v2")!;
  assert.equal(v2.retired, false);
  assert.deepEqual(v2.notice.capabilities, ["integrity"]);
  const text = v2.notice.text.en;
  assert.match(text, /^I agree to integrity checks on this laptop while the exam is running\. /, "the desktop app splits the checkbox sentence off");
  for (const phrase of [/not signed by a publisher/, /its publisher/, /signature is missing or broken/, /kind of folder/, /never the folder's full path/,
    /AI assistants/, /remote-desktop port/, /mirrored/, /Bluetooth, virtual or loopback audio/, /capture cards/, /USB or removable drives/,
    /Window titles, what is inside windows and files, and the addresses apps connect to are not collected/, /never proof of cheating/]) {
    assert.match(text, phrase);
  }
  assert.ok(STILL_ACCEPTED.has("laptop.integrity.v1"));
  const f = fixture({ integrity: "v1" });
  assert.equal(integrityAuditAllowed(f.store, f.session.id), false);
  const g = fixture();
  assert.equal(integrityAuditAllowed(g.store, g.session.id), true);
});

test("without a v2 answer the audit fields are dropped on arrival; with it each row keeps only its known keys", () => {
  const payload = { event_type: "INTEGRITY_HINT", hints: { ...CLEAN,
    untrusted_processes: [{ name: "helper.exe", status: "unsigned", location: "user_profile", path: "C:\\Users\\asha\\Downloads\\helper.exe" }],
    process_summary: { total: 300, unsigned: 1, secret: "x" } }, changed: ["untrusted_processes", "monitor_count"] };
  const v1 = fixture({ integrity: "v1" });
  const dropped = prepareIntegrityHint(v1.store, v1.session.id, payload);
  const hints = dropped.payload.hints as Record<string, unknown>;
  for (const field of AUDIT_HINT_FIELDS) assert.equal(field in hints, false, field);
  assert.equal("process_summary" in hints, false);
  assert.deepEqual(dropped.payload.changed, ["monitor_count"]);
  assert.equal(hints.monitor_count, 1, "the original hints stay");

  const v2 = fixture();
  const kept = prepareIntegrityHint(v2.store, v2.session.id, payload).payload.hints as Record<string, unknown>;
  assert.deepEqual(kept.untrusted_processes, [{ name: "helper.exe", status: "unsigned", location: "user_profile" }], "a path is never kept");
  assert.deepEqual(kept.process_summary, { total: 300, unsigned: 1 });
});

// ---------------------------------------------------------------- findings and the queue

test("an unsigned app running in the exam opens a reviewable item in the staff queue at once, and nothing else happens to the exam", () => {
  const f = fixture();
  f.hint({});
  f.hint({ untrusted_processes: [
    { name: "pp-unsigned-probe.exe", status: "unsigned", location: "temp" },
    { name: "patched.exe", status: "invalid", signer: "Contoso", location: "user_profile" },
    { name: "zoom.exe", status: "untrusted_signer", signer: "Zoom Video Communications, Inc.", location: "program_files" },
  ] }, ["untrusted_processes"]);
  const [episode] = f.open("UNSIGNED_APP");
  assert.ok(episode, "UNSIGNED_APP is open");
  assert.equal(episode.source, "laptop");
  assert.deepEqual(episode.details?.unsigned, ["pp-unsigned-probe.exe"]);
  assert.deepEqual(episode.details?.invalid, ["patched.exe"]);
  assert.deepEqual(episode.details?.apps, ["pp-unsigned-probe.exe: unsigned, temp", "patched.exe: broken signature (Contoso), user_profile"],
    "app name, signature state, publisher and folder kind: what the reviewer needs, never a path");
  triageTick(f.store, Date.now() + 1_000);
  const items = listQueue(f.store, f.ctx, f.exam.id).items;
  const item = items.find((i) => i.types.includes("UNSIGNED_APP"));
  assert.ok(item, JSON.stringify(items));
  assert.equal(item.severity, "medium");
  assert.equal(item.session_id, f.session.id);
  assert.equal(f.session.desired, "IN_EXAM", "a review item, never an automatic result");
  assert.equal(f.session.observed, "IN_EXAM");

  // A signed app from an untrusted publisher alone is listed in the hint but raises nothing.
  const g = fixture();
  g.hint({ untrusted_processes: [{ name: "zoom.exe", status: "untrusted_signer", signer: "Zoom Video Communications, Inc." }] });
  assert.equal(g.open("UNSIGNED_APP").length, 0);
});

test("blocked apps: chat, AI and recorders always count, a browser only with a window, remote access is REMOTE_CONTROL, guest tools VM", () => {
  assert.deepEqual(blockedAppsThatCount([
    { name: "chrome.exe", category: "browser", has_window: false },
    { name: "msedge.exe", category: "browser", has_window: true },
    { name: "discord.exe", category: "chat", has_window: false },
    { name: "chatgpt.exe", category: "ai", has_window: false },
    { name: "obs64.exe", category: "recorder", has_window: false },
    { name: "anydesk.exe", category: "remote", has_window: true },
    { name: "vmtoolsd.exe", category: "vm", has_window: false },
  ]).map((a) => a.name), ["msedge.exe", "discord.exe", "chatgpt.exe", "obs64.exe"]);

  const f = fixture();
  f.hint({});
  f.hint({ blocked_apps: [{ name: "chrome.exe", category: "browser", has_window: false, connections: 3 }] }, ["blocked_apps"]);
  assert.equal(f.open("BLOCKED_APP").length, 0, "a window-less browser process is not counted");
  f.hint({ blocked_apps: [
    { name: "discord.exe", category: "chat", has_window: false, connections: 2 },
    { name: "barrierd.exe", category: "remote", has_window: false, connections: 0 },
    { name: "vmtoolsd.exe", category: "vm", has_window: false, connections: 0 },
  ], script_engines: ["wscript.exe"] }, ["blocked_apps", "script_engines"]);
  const [blocked] = f.open("BLOCKED_APP");
  assert.deepEqual(blocked.details, { apps: ["discord.exe"], categories: ["chat"], connected: ["discord.exe"] });
  assert.deepEqual(f.open("REMOTE_CONTROL")[0]?.details?.tools, ["barrierd.exe"]);
  assert.deepEqual(f.open("VM")[0]?.details, { guest_tools: ["vmtoolsd.exe"] });
  assert.deepEqual(f.open("SCRIPT_ENGINE")[0]?.details, { engines: ["wscript.exe"] });
  triageTick(f.store, Date.now() + 1_000);
  const types = listQueue(f.store, f.ctx, f.exam.id).items.flatMap((i) => i.types);
  for (const type of ["BLOCKED_APP", "SCRIPT_ENGINE"]) assert.ok(types.includes(type as FindingType), `${type} in ${types}`);

  // Closing the apps ends the findings after the usual hint close delay.
  f.hint({}, ["blocked_apps", "script_engines"]);
  triageTick(f.store, Date.now() + SIGNAL_TIMING.hintCloseAfterMs + 1_000);
  for (const type of ["BLOCKED_APP", "VM", "SCRIPT_ENGINE"] as FindingType[]) assert.equal(f.open(type).length, 0, type);
});

test("devices and displays from the audit raise their findings", () => {
  const f = fixture();
  f.hint({});
  f.hint({ display_targets: 2, audio_devices: [{ name: "CABLE Output (VB-Audio Virtual Cable)", kind: "virtual" }],
    capture_devices: ["Elgato HD60 S+"], usb_storage: ["SanDisk Cruzer"], remote_connections: [{ process: "mstsc.exe", port: 3389, protocol: "rdp", direction: "outbound" }] },
  ["display_targets", "audio_devices", "capture_devices", "usb_storage", "remote_connections"]);
  assert.deepEqual(f.open("MULTI_MONITOR")[0]?.details, { monitors: 1, display_targets: 2 }, "a mirrored display");
  assert.deepEqual(f.open("AUDIO_DEVICE")[0]?.details, { devices: ["CABLE Output (VB-Audio Virtual Cable)"], kinds: ["virtual"] });
  assert.equal(f.open("CAPTURE_DEVICE").length, 1);
  assert.equal(f.open("USB_STORAGE").length, 1);
  assert.deepEqual(f.open("REMOTE_CONTROL")[0]?.details?.connections, ["mstsc.exe rdp outbound"]);
});

test("audit findings are review signals with neutral labels; the three app findings queue at once, the device ones by score", () => {
  for (const type of ["UNSIGNED_APP", "BLOCKED_APP", "SCRIPT_ENGINE", "AUDIO_DEVICE", "CAPTURE_DEVICE", "USB_STORAGE"] as FindingType[]) {
    assert.equal(RISK.severity[type].immediate, false, type);
    assert.doesNotMatch(FINDING_LABELS[type], /cheat|suspicious|violation|fraud/i);
  }
  assert.equal(RISK.queueAfterMs.UNSIGNED_APP, 0);
  assert.equal(RISK.queueAfterMs.BLOCKED_APP, 0);
  assert.equal(RISK.queueAfterMs.SCRIPT_ENGINE, 0);
  assert.equal(RISK.queueAfterMs.USB_STORAGE, undefined);
});

test("an unreadable audit row makes the field inconsistent instead of being trusted", () => {
  const f = fixture();
  f.hint({});
  f.hint({ untrusted_processes: [{ name: "x.exe", status: "maybe" }] }, ["untrusted_processes"]);
  assert.equal(f.open("UNSIGNED_APP").length, 0);
  assert.ok(f.episodes("HINTS_INCONSISTENT").some((e) => (e.details?.fields as string[]).includes("untrusted_processes")));
});

// ---------------------------------------------------------------- hotspot rules (master network/integrity_monitor.py)

test("hotspot exams: the allowed network names, the device limit and the data-spike thresholds come from the policy", () => {
  const policy = { camera: true, prechecks: false, hotspot_required: true, hotspot_allowed_ssids: ["Asha's Phone"], hotspot_max_devices: 1,
    data_spike_tx_kbps: 2000, data_spike_rx_kbps: 5000 };
  assert.equal(policySchema.safeParse(policy).success, true);
  assert.equal(policySchema.safeParse({ ...policy, hotspot_allowed_ssids: ["a", "a"] }).success, false, "names must not repeat");
  assert.equal(policySchema.safeParse({ ...policy, hotspot_max_devices: 21 }).success, false);
  assert.equal(policySchema.safeParse({ ...policy, data_spike_tx_kbps: 10 }).success, false, "below the exam's own traffic");

  const f = fixture({ policy });
  let seq = 1000;
  const status = (wifi: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const prepared = prepareNetworkStatus(f.store, f.session.id, { event_type: "NETWORK_STATUS", wifi: { connected: true, ...wifi }, observed_at: Date.now() / 1000, ...extra });
    assert.equal(JSON.stringify(prepared.payload).includes("Asha"), false, "the network name itself is never kept");
    if (prepared.apply) noteNetworkStatus(f.store, f.session.id, ++seq, prepared.payload, Date.now());
    return prepared.payload;
  };
  assert.equal(status({ ssid: "Cafe WiFi" }).ssid_allowed, false);
  assert.equal(status({ ssid: "Asha's Phone" }).ssid_allowed, true);
  const g = fixture({ policy: { camera: true, prechecks: false, hotspot_required: true } });
  const plain = prepareNetworkStatus(g.store, g.session.id, { event_type: "NETWORK_STATUS", wifi: { connected: true, ssid: "Any" } });
  assert.equal("ssid_allowed" in plain.payload, false, "no list: any verified hotspot");
});
