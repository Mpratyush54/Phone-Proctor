import { ApiError, type Store } from "./store.js";

/**
 * Server-side consent enforcement (#123). The devices show the notices and post the answers
 * (consent.ts stores them, append-only); this module derives what a device may do from those
 * records, so a client that skips or ignores the notice gets nothing.
 *
 * For each (session, device kind, capability) the latest record decides: granted:true allows,
 * granted:false refuses. A later granted:false is a withdrawal (consent.ts then evicts live media
 * and stops clips). Any notice version counts: a session that answered under v1 or v2 keeps its
 * answer, because the server accepts a retired notice only from a session that already answered it,
 * and every new answer must be to the current text (consent.ts, NOTICE_RETIRED).
 *
 * Capabilities: laptop `camera`, `screen`, `microphone`, `integrity`; phone `snapshot`, `live_video`, `sensors`
 * (phone lockdown telemetry, phone.sensors.v1).
 */

export type ConsentDevice = "laptop" | "phone";
export type ConsentCapability = "camera" | "screen" | "microphone" | "integrity" | "snapshot" | "live_video" | "sensors";

type Row = { id: string; sessionId: string; deviceKind: ConsentDevice; capabilities: string[]; granted: boolean; recordedAt: number; noticeVersion: string; noticeId?: string };
type Index = { ref: Map<string, unknown>; size: number; bySession: Map<string, Row[]> };

const indexes = new WeakMap<Store, Index>();

/** Per-session records in recording order. Rebuilt when the collection is replaced (restore) or changes size. */
function sessionRows(store: Store, sessionId: string): Row[] {
  let index = indexes.get(store);
  if (!index || index.ref !== store.consents || index.size !== store.consents.size) {
    const bySession = new Map<string, Row[]>();
    for (const value of store.consents.values()) {
      const row = value as Row;
      if (!row || typeof row !== "object" || typeof row.sessionId !== "string") continue;
      let rows = bySession.get(row.sessionId);
      if (!rows) bySession.set(row.sessionId, rows = []);
      rows.push(row);
    }
    // Stable: records with the same time keep their insertion (recording) order.
    for (const rows of bySession.values()) rows.sort((a, b) => a.recordedAt - b.recordedAt);
    index = { ref: store.consents, size: store.consents.size, bySession };
    indexes.set(store, index);
  }
  return index.bySession.get(sessionId) ?? [];
}

/** Forget the cached index (consent.ts calls this after recording, erasure after deleting). */
export function consentChanged(store: Store) {
  indexes.delete(store);
}

/** The latest record per capability of one device kind in one session. */
export function latestConsents(store: Store, sessionId: string, kind: ConsentDevice): Map<string, Row> {
  const latest = new Map<string, Row>();
  for (const row of sessionRows(store, sessionId)) {
    if (row.deviceKind !== kind || !store.consents.has(row.id)) continue;
    for (const capability of row.capabilities ?? []) latest.set(capability, row);
  }
  return latest;
}

/** True when the latest answer for this capability is a yes. */
export function consentGranted(store: Store, sessionId: string, kind: ConsentDevice, capability: ConsentCapability): boolean {
  return latestConsents(store, sessionId, kind).get(capability)?.granted === true;
}

const NAMES: Record<ConsentCapability, string> = {
  camera: "camera", screen: "screen sharing", microphone: "microphone", integrity: "integrity checks",
  snapshot: "phone photos", live_video: "phone video", sensors: "phone sensor",
};

/**
 * True when the latest answer for this capability is a no and an earlier answer in the same session
 * was a yes: the candidate withdrew it (#128), as opposed to never having agreed.
 */
export function consentWithdrawn(store: Store, sessionId: string, kind: ConsentDevice, capability: ConsentCapability): boolean {
  let granted = false;
  let latest: boolean | undefined;
  for (const row of sessionRows(store, sessionId)) {
    if (row.deviceKind !== kind || !(row.capabilities ?? []).includes(capability) || !store.consents.has(row.id)) continue;
    if (row.granted) granted = true;
    latest = row.granted;
  }
  return granted && latest === false;
}

/** Throws CONSENT_REQUIRED (403) unless the candidate's latest answer for this capability is a yes. */
export function requireConsent(store: Store, sessionId: string, kind: ConsentDevice, capability: ConsentCapability) {
  if (consentGranted(store, sessionId, kind, capability)) return;
  throw new ApiError("CONSENT_REQUIRED", `The candidate has not agreed to the ${NAMES[capability]} notice on this ${kind}. `
    + "Show the notice again and record the answer before continuing.", 403);
}

/**
 * Integrity hints (laptop.integrity.v1, #123) need a granted integrity record. A session whose laptop
 * answered only notices from files v1 and v2 (before the integrity notice existed) and never answered
 * the integrity notice keeps sending hints, as it did when it consented.
 */
export function integrityAllowed(store: Store, sessionId: string): boolean {
  const latest = latestConsents(store, sessionId, "laptop");
  const integrity = latest.get("integrity");
  if (integrity) return integrity.granted === true;
  const laptop = sessionRows(store, sessionId).filter((row) => row.deviceKind === "laptop" && store.consents.has(row.id));
  return laptop.length > 0 && laptop.every((row) => row.noticeVersion === "v1" || row.noticeVersion === "v2");
}

/**
 * Whether the candidate agreed to the notice that names the running-app and device audit
 * (laptop.integrity.v2 or later, docs/desktop-app/integrity-audit-spec.md). A session that agreed
 * only to laptop.integrity.v1 (or to no integrity notice, see integrityAllowed) keeps its original
 * hints; the audit fields are dropped on arrival.
 */
export function integrityAuditAllowed(store: Store, sessionId: string): boolean {
  const row = latestConsents(store, sessionId, "laptop").get("integrity");
  if (!row?.granted || typeof row.noticeId !== "string") return false;
  const version = /^laptop\.integrity\.v(\d+)$/.exec(row.noticeId)?.[1];
  return version !== undefined && Number(version) >= 2;
}

/** The capability a live media source publishes under (LiveKit track source names). */
export function sourceCapability(kind: ConsentDevice, source: string): ConsentCapability | undefined {
  // The phone's room view (`phone:front`, #115) is the same live video notice as its desk view.
  if (kind === "phone") return source === "camera" || source === "front" ? "live_video" : undefined;
  if (source === "camera") return "camera";
  if (source === "screen_share" || source === "screen") return "screen";
  if (source === "microphone") return "microphone";
  return undefined;
}

/** True when the device may publish this source (`stream` = `${kind}:${source}`). */
export function streamConsented(store: Store, sessionId: string, stream: string): boolean {
  const [kind, source] = stream.split(":");
  if (kind !== "laptop" && kind !== "phone") return false;
  const capability = sourceCapability(kind, source);
  return !!capability && consentGranted(store, sessionId, kind, capability);
}

/**
 * True when the stream is consented now and was not withdrawn at `at` (#129): the latest answer
 * recorded at or before `at` was not a no. Something captured after a withdrawal stays refused even
 * once the candidate agrees again. (Nothing is published before the first yes, so a capture time a
 * little before it, by the worker's clock, is not a reason to refuse.)
 */
export function streamConsentedAt(store: Store, sessionId: string, stream: string, at: number): boolean {
  if (!streamConsented(store, sessionId, stream)) return false;
  const [kind, source] = stream.split(":");
  const capability = sourceCapability(kind as ConsentDevice, source);
  let granted: boolean | undefined;
  for (const row of sessionRows(store, sessionId)) {
    if (row.recordedAt > at) break;
    if (row.deviceKind === kind && store.consents.has(row.id) && row.capabilities?.includes(capability!)) granted = row.granted === true;
  }
  return granted !== false;
}
