import { createHash } from "node:crypto";
import type { Express, Request } from "express";
import { z } from "zod";
import { integrityAllowed } from "./consent-gate.js";
import { ApiError, type Store } from "./store.js";
import { hold, NETWORK_TIMING, release, signalInExam, signalLive, signalState } from "./signals.js";
import { parseBody } from "./validation.js";
import type { FindingDetails } from "./triage.js";

export { NETWORK_TIMING } from "./signals.js";

/**
 * Laptop network lock and phone hotspot (VISION.md §5, docs/detection-limits.md#network-lock-and-hotspot).
 *
 * The laptop app reports two journal events through the gateway (agent journal, like INTEGRITY_HINT):
 *
 * - `NETWORK_LOCK`: the state of the Windows network lock (a service that blocks every other app's
 *   traffic while the exam runs): `ready` (service reachable, lock not applied), `engaged`, `released`,
 *   `failed`, `tampered` (service stopped, filters removed, heartbeat lost) or `unavailable` (no service:
 *   a source or development run, a laptop without the installer, macOS). `available` says whether the
 *   lock could be applied now. No personal data: it is accepted without the integrity consent.
 * - `NETWORK_STATUS`: only when the exam requires the phone's hotspot. Whether the laptop is on Wi-Fi,
 *   the network's name (SSID) and access point (BSSID), whether its gateway is in a subnet phone hotspots
 *   use, the number of other devices in the laptop's ARP table on that subnet, and the interface byte
 *   rates (operating-system counters; no traffic is captured or inspected). Needs the laptop.integrity
 *   consent. Before anything is stored the SSID and BSSID are replaced by per-session keyed hashes and the
 *   gateway address by a subnet class (prepareNetworkStatus).
 *
 * The phone reports its own hotspot (tethering on, and its SSID/BSSID when Android lets it read them) to
 * POST /api/v1/sessions/{id}/phone-network, hashed the same way. The server decides (hotspotVerdict):
 * the BSSIDs match, else the SSIDs match, else a known hotspot subnet with the phone's tethering on.
 *
 * Review items (signals.ts conditions, held while the facts hold and the candidate is taking the exam):
 * NETWORK_LOCK_OFF (should be on and is not; queues medium at once), NETWORK_LOCK_TAMPERED (queues high),
 * NETWORK_LOCK_UNAVAILABLE (not required, could not apply: timeline and score only), NOT_ON_HOTSPOT,
 * HOTSPOT_EXTRA_DEVICES and NETWORK_DATA_SPIKE.
 *
 * Starting (and resuming outside recovery) is refused when the policy requires the hotspot and the
 * laptop is not verifiably on it (NOT_ON_HOTSPOT), or requires the lock and the laptop reported that it
 * cannot apply it (NETWORK_LOCK_UNAVAILABLE). See assertNetworkReady.
 */

export const LOCK_STATES = ["ready", "engaged", "released", "failed", "tampered", "unavailable"] as const;
export type LockState = typeof LOCK_STATES[number];

/** Thresholds the server applies to the laptop's reported facts. */
export const NETWORK_LIMITS = {
  /**
   * Other devices on the phone's hotspot (ARP entries on the Wi-Fi subnet, gateway and the laptop
   * itself excluded). The phone is the gateway, so any other entry is a device the candidate did not
   * declare (a second laptop, a tablet).
   */
  maxPeers: 0,
  /**
   * Sustained interface rates (kbit/s, averaged over the laptop's report window) that count as a spike.
   * The exam's own live media publishes up to about 4 Mbit/s (webcam and screen); the margin keeps it
   * from tripping. Downloads above 20 Mbit/s for a minute are not an exam page.
   */
  txKbps: 8_000,
  rxKbps: 20_000,
} as const;

/** Gateway subnets phone hotspots use by default (docs/Software_Design_Document.md §3). */
const HOTSPOT_SUBNETS: { cls: string; base: number; bits: number }[] = [
  { cls: "android_default", base: ip4("192.168.43.0")!, bits: 24 },
  { cls: "iphone_default", base: ip4("172.20.10.0")!, bits: 28 },
];

function ip4(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value.trim());
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return undefined;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

/** The hotspot subnet class of a gateway address ("other" when it is none of them), or undefined. */
export function subnetClass(gateway: unknown): string | undefined {
  const value = ip4(gateway);
  if (value === undefined) return undefined;
  for (const s of HOTSPOT_SUBNETS) {
    const mask = s.bits === 0 ? 0 : (~0 << (32 - s.bits)) >>> 0;
    if (((value & mask) >>> 0) === s.base) return s.cls;
  }
  return "other";
}

/** A network name or access point, keyed per session: comparable within the session, unreadable and unlinkable outside it. */
export function networkHash(store: Store, sessionId: string, kind: "ssid" | "bssid", value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let v = value.trim();
  if (!v) return undefined;
  if (kind === "bssid") {
    v = v.toLowerCase().replace(/-/g, ":");
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(v) || v === "00:00:00:00:00:00" || v === "02:00:00:00:00:00") return undefined;
  } else if (v.length > 64) return undefined;
  return createHash("sha256").update(`network:${store.pepper}:${sessionId}:${kind}:${v}`).digest("hex").slice(0, 24);
}

type LaptopNet = { at: number; seq: number; wifi: boolean; ssid?: string; bssid?: string; subnet?: string; peers?: number; txKbps?: number; rxKbps?: number;
  /** Set only when the policy lists allowed network names: whether the laptop's is one of them. */
  ssidAllowed?: boolean };
type PhoneNet = { at: number; tethering?: boolean; ssid?: string; bssid?: string };
export type NetworkState = {
  lock?: { state: LockState; available: boolean; reason?: string; at: number; seq: number };
  laptop?: LaptopNet;
  phone?: PhoneNet;
  /** When the server first saw the candidate taking the exam, for a lock that never reports. */
  watchFrom?: number;
};

type SessionRow = Store["sessions"] extends Map<string, infer S> ? S : never;

/**
 * The exam's network rules (validation.ts): the lock and the hotspot, the Wi-Fi names allowed (empty:
 * any network verified as the phone's hotspot), the other devices allowed on the hotspot, and the
 * traffic that counts as a data spike (NETWORK_LIMITS when the policy sets none).
 */
function policyOf(store: Store, examId: string) {
  const p = store.capturePolicy(examId);
  return { lockRequired: p.networkLockRequired, hotspotRequired: p.hotspotRequired, allowedSsids: p.hotspotAllowedSsids,
    maxPeers: p.hotspotMaxDevices ?? NETWORK_LIMITS.maxPeers, txKbps: p.dataSpikeTxKbps ?? NETWORK_LIMITS.txKbps, rxKbps: p.dataSpikeRxKbps ?? NETWORK_LIMITS.rxKbps };
}

const net = (s: SessionRow) => signalState(s).network ??= {};
const finiteNumber = (v: unknown, max: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined;
const reasonText = (v: unknown) => typeof v === "string" ? v.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 60) || undefined : undefined;
/** A report's own time, never ahead of now, never before the previous one or ten minutes ago. */
const reportTime = (observed: unknown, floor: number, now: number) => {
  const at = typeof observed === "number" && Number.isFinite(observed) ? observed * 1000 : now;
  return Math.min(now, Math.max(floor, now - 10 * 60_000, at));
};

// ---------------------------------------------------------------- ingest

/**
 * What the server keeps of a NETWORK_STATUS event, before it is stored anywhere. Refused (a stub keeps
 * the sequence) without the laptop.integrity consent or when the exam does not require the hotspot.
 * Kept: on Wi-Fi or not, the hashed SSID and BSSID, the gateway's subnet class, the peer count and the
 * byte rates. Never the names, addresses or anything else the laptop sent.
 */
export function prepareNetworkStatus(store: Store, sessionId: string, payload: Record<string, unknown>): { payload: Record<string, unknown>; apply: boolean } {
  const session = store.sessions.get(sessionId);
  const policy = session ? policyOf(store, session.examId) : undefined;
  if (!session || !policy?.hotspotRequired) return { payload: { event_type: "NETWORK_STATUS", withheld: "not_required" }, apply: false };
  if (!integrityAllowed(store, sessionId)) return { payload: { event_type: "NETWORK_STATUS", withheld: "no_consent" }, apply: false };
  const wifi = (payload.wifi && typeof payload.wifi === "object" && !Array.isArray(payload.wifi) ? payload.wifi : {}) as Record<string, unknown>;
  const kept: Record<string, unknown> = { event_type: "NETWORK_STATUS", wifi_connected: wifi.connected === true };
  const ssid = networkHash(store, sessionId, "ssid", wifi.ssid);
  const bssid = networkHash(store, sessionId, "bssid", wifi.bssid);
  const subnet = subnetClass(wifi.gateway);
  if (ssid) kept.ssid_hash = ssid;
  if (bssid) kept.bssid_hash = bssid;
  if (subnet) kept.gateway_subnet = subnet;
  // The policy's allowed network names are compared here, on arrival; the name itself is never kept.
  if (policy.allowedSsids.length) kept.ssid_allowed = typeof wifi.ssid === "string" && policy.allowedSsids.includes(wifi.ssid.trim());
  const peers = finiteNumber(payload.hotspot_peers, 255);
  if (peers !== undefined && Number.isInteger(peers)) kept.hotspot_peers = peers;
  const traffic = (payload.traffic && typeof payload.traffic === "object" && !Array.isArray(payload.traffic) ? payload.traffic : {}) as Record<string, unknown>;
  const tx = finiteNumber(traffic.tx_kbps, 10_000_000);
  const rx = finiteNumber(traffic.rx_kbps, 10_000_000);
  if (tx !== undefined) kept.tx_kbps = Math.round(tx);
  if (rx !== undefined) kept.rx_kbps = Math.round(rx);
  if (typeof payload.observed_at === "number" && Number.isFinite(payload.observed_at)) kept.observed_at = payload.observed_at;
  return { payload: kept, apply: true };
}

/** One NETWORK_LOCK event (store.ingestEvent), in sequence order. */
export function noteNetworkLock(store: Store, sessionId: string, seq: number, payload: unknown, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s) return;
  const body = (payload ?? {}) as { state?: unknown; available?: unknown; reason?: unknown; observed_at?: unknown };
  if (!(LOCK_STATES as readonly unknown[]).includes(body.state)) return;
  const n = net(s);
  if (n.lock && seq <= n.lock.seq) return;
  const state = body.state as LockState;
  const at = reportTime(body.observed_at, n.lock?.at ?? 0, now);
  n.lock = { state, available: state === "engaged" || (body.available === true && (state === "ready" || state === "released")),
    ...(reasonText(body.reason) ? { reason: reasonText(body.reason) } : {}), at, seq };
  evaluate(store, s, at, now, true);
}

/** One NETWORK_STATUS event as prepareNetworkStatus kept it. */
export function noteNetworkStatus(store: Store, sessionId: string, seq: number, payload: unknown, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s) return;
  const n = net(s);
  if (n.laptop && seq <= n.laptop.seq) return;
  const body = (payload ?? {}) as Record<string, unknown>;
  const at = reportTime(body.observed_at, n.laptop?.at ?? 0, now);
  n.laptop = { at, seq, wifi: body.wifi_connected === true,
    ...(typeof body.ssid_hash === "string" ? { ssid: body.ssid_hash } : {}), ...(typeof body.bssid_hash === "string" ? { bssid: body.bssid_hash } : {}),
    ...(typeof body.gateway_subnet === "string" ? { subnet: body.gateway_subnet } : {}),
    ...(typeof body.hotspot_peers === "number" ? { peers: body.hotspot_peers } : {}),
    ...(typeof body.tx_kbps === "number" ? { txKbps: body.tx_kbps } : {}), ...(typeof body.rx_kbps === "number" ? { rxKbps: body.rx_kbps } : {}),
    ...(typeof body.ssid_allowed === "boolean" ? { ssidAllowed: body.ssid_allowed } : {}) };
  evaluate(store, s, at, now, true);
}

/** The phone's own hotspot (POST /api/v1/sessions/{id}/phone-network), hashed like the laptop's. */
export function notePhoneNetwork(store: Store, sessionId: string, body: { tethering?: boolean | null; ssid?: string | null; bssid?: string | null }, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s) return;
  const ssid = networkHash(store, sessionId, "ssid", body.ssid);
  const bssid = networkHash(store, sessionId, "bssid", body.bssid);
  net(s).phone = { at: now, ...(typeof body.tethering === "boolean" ? { tethering: body.tethering } : {}), ...(ssid ? { ssid } : {}), ...(bssid ? { bssid } : {}) };
  evaluate(store, s, now, now, true);
}

// ---------------------------------------------------------------- decisions

export type HotspotVerdict = { verdict: "on" | "likely" | "off" | "unknown"; reason: string };

/**
 * Whether the laptop is on the paired phone's hotspot, from the facts both reported:
 * matching BSSIDs (the strongest), else matching SSIDs, else the phone's tethering on and the laptop's
 * gateway in a default hotspot subnet ("likely"). The laptop's report must be fresh.
 */
export function hotspotVerdict(n: NetworkState | undefined, now: number): HotspotVerdict {
  const laptop = n?.laptop;
  if (!laptop) return { verdict: "unknown", reason: "not_reported" };
  if (now - laptop.at > NETWORK_TIMING.statusStaleMs) return { verdict: "unknown", reason: "stale" };
  if (!laptop.wifi) return { verdict: "off", reason: "not_wifi" };
  if (laptop.ssidAllowed === false) return { verdict: "off", reason: "ssid_not_allowed" };
  const phone = n?.phone;
  if (phone?.bssid && laptop.bssid) return phone.bssid === laptop.bssid ? { verdict: "on", reason: "bssid" } : { verdict: "off", reason: "bssid_mismatch" };
  if (phone?.ssid && laptop.ssid) return phone.ssid === laptop.ssid ? { verdict: "on", reason: "ssid" } : { verdict: "off", reason: "ssid_mismatch" };
  if (phone?.tethering === false) return { verdict: "off", reason: "phone_hotspot_off" };
  const known = laptop.subnet !== undefined && laptop.subnet !== "other";
  if (known && phone?.tethering === true) return { verdict: "likely", reason: "hotspot_subnet" };
  return { verdict: "unknown", reason: phone ? "unverifiable" : "phone_not_reported" };
}

/** The review conditions the current facts call for, with their details. */
function wanted(store: Store, s: SessionRow, now: number): Map<string, FindingDetails> {
  const out = new Map<string, FindingDetails>();
  const policy = policyOf(store, s.examId);
  const n = s.signals?.network;
  const lock = n?.lock;
  const why = (extra: FindingDetails = {}) => ({ ...(lock?.reason ? { reason: lock.reason } : {}), ...extra });
  if (lock) {
    switch (lock.state) {
      case "engaged": break;
      case "tampered": out.set("NETWORK_LOCK_TAMPERED", why()); break;
      case "failed": out.set("NETWORK_LOCK_OFF", why({ state: "failed" })); break;
      case "unavailable":
        if (policy.lockRequired && !developmentBypass(store, lock)) out.set("NETWORK_LOCK_OFF", why({ state: "unavailable" }));
        else out.set("NETWORK_LOCK_UNAVAILABLE", why());
        break;
      // The exam is running (the caller holds only while it is): the lock should be on.
      case "released": case "ready":
        if (signalInExam(store, s) && (policy.lockRequired || lock.available)) out.set("NETWORK_LOCK_OFF", why({ state: lock.state }));
        break;
    }
  } else if (policy.lockRequired && n?.watchFrom !== undefined && now - n.watchFrom >= NETWORK_TIMING.lockFirstReportMs) {
    out.set("NETWORK_LOCK_UNREPORTED", { reason: "not_reported" });
  }
  if (policy.hotspotRequired) {
    const v = hotspotVerdict(n, now);
    // A stale or missing report says nothing new (a disconnect is its own finding); a fresh one that cannot be verified does.
    if (v.verdict === "off" || (v.verdict === "unknown" && v.reason !== "stale" && v.reason !== "not_reported")) out.set("NOT_ON_HOTSPOT", { reason: v.reason });
    const peers = n?.laptop?.peers;
    if ((v.verdict === "on" || v.verdict === "likely") && typeof peers === "number" && peers > policy.maxPeers) out.set("HOTSPOT_EXTRA_DEVICES", { devices: peers });
  }
  const laptop = n?.laptop;
  if (laptop && now - laptop.at <= NETWORK_TIMING.statusStaleMs
      && ((laptop.txKbps ?? 0) > policy.txKbps || (laptop.rxKbps ?? 0) > policy.rxKbps)) {
    out.set("NETWORK_DATA_SPIKE", { tx_kbps: laptop.txKbps ?? 0, rx_kbps: laptop.rxKbps ?? 0 });
  }
  return out;
}

const NETWORK_KEYS = ["NETWORK_LOCK_UNAVAILABLE", "NETWORK_LOCK_OFF", "NETWORK_LOCK_UNREPORTED", "NETWORK_LOCK_TAMPERED", "NOT_ON_HOTSPOT",
  "HOTSPOT_EXTRA_DEVICES", "NETWORK_DATA_SPIKE"] as const;

/** Development installers and source runs (loopback only) may say so; a production server never accepts it. */
function developmentBypass(store: Store, lock: NonNullable<NetworkState["lock"]>) {
  return store.networkDevelopment === true && lock.reason === "development";
}

/** Hold or release each network condition to match the facts. Returns whether anything would change. */
function evaluate(store: Store, s: SessionRow, at: number, now: number, apply: boolean) {
  let due = false;
  const live = signalLive(store, s);
  const want = live ? wanted(store, s, now) : new Map<string, FindingDetails>();
  for (const key of NETWORK_KEYS) {
    const open = s.signals?.conditions[key];
    const details = want.get(key);
    if (details && (!open || open.clearedAt !== undefined || JSON.stringify(open.details) !== JSON.stringify(details))) {
      due = true;
      if (apply) hold(store, s, key, key === "NETWORK_LOCK_UNREPORTED" ? s.signals!.network!.watchFrom! + NETWORK_TIMING.lockFirstReportMs : at, details, now);
    } else if (!details && open && open.clearedAt === undefined) {
      due = true;
      if (apply) release(store, s, key, at);
    }
  }
  return due;
}

/** Periodic work (signals.ts sessionWork): the first-report clock, and conditions that follow the exam's state. */
export function networkWork(store: Store, s: SessionRow, now: number, apply: boolean) {
  let due = false;
  const live = signalLive(store, s) && signalInExam(store, s);
  const n = s.signals?.network;
  if (live && n?.watchFrom === undefined && !n?.lock && policyOf(store, s.examId).lockRequired) {
    due = true;
    if (apply) net(s).watchFrom = now;
  }
  if (!s.signals?.network && !NETWORK_KEYS.some((k) => s.signals?.conditions[k])) return due;
  if (evaluate(store, s, now, now, apply)) due = true;
  return due;
}

// ---------------------------------------------------------------- readiness

/**
 * Before EXAM_START (and EXAM_RESUME outside recovery): the hotspot the policy requires, and a lock the
 * policy requires that the laptop has said it cannot apply. A laptop app that never reports the lock
 * (one older than the lock) is allowed to start; once live, NETWORK_LOCK_OFF (`not_reported`) reaches staff.
 */
export function assertNetworkReady(store: Store, sessionId: string, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s) return;
  const policy = policyOf(store, s.examId);
  const n = s.signals?.network;
  if (policy.hotspotRequired) {
    const v = hotspotVerdict(n, now);
    if (v.verdict !== "on" && v.verdict !== "likely") {
      throw Object.assign(new ApiError("NOT_ON_HOTSPOT", `${HOTSPOT_REFUSAL[v.reason] ?? "The laptop is not verifiably on the candidate's phone hotspot."} `
        + "Ask the candidate to turn on their phone's hotspot and connect the laptop to it over Wi-Fi, then start again.", 409), { reason: v.reason });
    }
  }
  const lock = n?.lock;
  if (policy.lockRequired && lock && !lock.available && !developmentBypass(store, lock)) {
    throw Object.assign(new ApiError("NETWORK_LOCK_UNAVAILABLE", "This laptop cannot block other internet access for the exam"
      + `${lock.reason ? ` (${lock.reason.replaceAll("_", " ")})` : ""}. Use a laptop with the institution's Windows installer, or turn off `
      + "\"Block other internet access\" for this exam.", 409), { reason: lock.reason ?? lock.state });
  }
}

const HOTSPOT_REFUSAL: Record<string, string> = {
  not_reported: "The laptop has not reported its network yet.",
  stale: "The laptop's network report is out of date.",
  not_wifi: "The laptop is not on Wi-Fi.",
  ssid_not_allowed: "The laptop's Wi-Fi network is not one this exam allows.",
  bssid_mismatch: "The laptop is on a different Wi-Fi network from the phone's hotspot.",
  ssid_mismatch: "The laptop is on a different Wi-Fi network from the phone's hotspot.",
  phone_hotspot_off: "The phone reports its hotspot is off.",
  unverifiable: "The server cannot confirm the laptop's Wi-Fi is the phone's hotspot.",
  phone_not_reported: "The phone has not reported its hotspot.",
};

/** What staff see about a session's network (session detail). No names or addresses: hashes stay on the server. */
export function networkSummary(store: Store, sessionId: string, now = Date.now()) {
  const s = store.sessions.get(sessionId);
  if (!s) return undefined;
  const policy = policyOf(store, s.examId);
  const n = s.signals?.network;
  return {
    lock_required: policy.lockRequired, hotspot_required: policy.hotspotRequired,
    lock: n?.lock ? { state: n.lock.state, available: n.lock.available, reason: n.lock.reason ?? null, at: n.lock.at } : null,
    hotspot: policy.hotspotRequired ? { ...hotspotVerdict(n, now), devices: n?.laptop?.peers ?? null, reported_at: n?.laptop?.at ?? null,
      phone_reported_at: n?.phone?.at ?? null } : null,
  };
}

// ---------------------------------------------------------------- phone endpoint

const phoneNetworkSchema = z.object({
  tethering: z.boolean().nullable().optional(),
  ssid: z.string().max(64).nullable().optional(),
  bssid: z.string().max(32).nullable().optional(),
}).strict();

/**
 * POST /api/v1/sessions/{id}/phone-network: the paired phone reports its hotspot. Authenticated like the
 * phone's other calls (Authorization: Bearer <refresh_token>, X-Device-Credential-Id). Only for exams
 * that require the hotspot, with the integrity consent. 204.
 */
export function installNetwork(app: Express, store: Store) {
  app.post("/api/v1/sessions/:id/phone-network", (req: Request, res, next) => {
    try {
      const secret = /^Bearer (\S+)$/.exec(String(req.headers.authorization))?.[1];
      const id = req.headers["x-device-credential-id"];
      if (!secret || typeof id !== "string") throw new ApiError("AUTH_DENIED", "phone authentication required", 401);
      const sessionId = String(req.params.id);
      if (!store.authenticateDevice(sessionId, id, secret, "phone")) throw new ApiError("AUTH_DENIED", "invalid phone credential", 401);
      const session = store.sessions.get(sessionId)!;
      if (!policyOf(store, session.examId).hotspotRequired) throw new ApiError("CONFLICT", "This exam does not use the phone's hotspot.", 409);
      if (!integrityAllowed(store, sessionId)) throw new ApiError("CONFLICT", "The candidate has not agreed to the network checks.", 409);
      const body = parseBody(phoneNetworkSchema, req.body ?? {}, "phone network report");
      notePhoneNetwork(store, sessionId, body);
      res.status(204).end();
    } catch (error) { next(error); }
  });
}
