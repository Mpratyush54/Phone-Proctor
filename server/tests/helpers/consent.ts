import { notices, noticeHash, recordConsent } from "../../src/consent.js";
import type { Store } from "../../src/store.js";

/**
 * Record the candidate's answer to every current notice of one device (#123: the server refuses
 * media, snapshots, recorded checks and clips without a granted record). `only` limits it to the
 * notices covering those capabilities.
 */
export function grantConsent(store: Store, sessionId: string, deviceId: string, granted = true, only?: string[]) {
  const device = store.devices.get(deviceId);
  if (!device) throw new Error("unknown device");
  const consents = notices().notices
    .filter((n) => n.device === device.kind && (!only || n.capabilities.some((c) => only.includes(c))))
    .map((n) => ({ notice_id: n.id, notice_sha256: noticeHash(n.text.en), granted, locale: "en" }));
  return recordConsent(store, sessionId, deviceId, { consents });
}

/** The laptop device of a session (the newest unrevoked one). */
export function laptopOf(store: Store, sessionId: string) {
  const session = store.sessions.get(sessionId)!;
  return [...store.devices.values()].filter((d) => d.enrollmentId === session.enrollmentId && d.kind === "laptop" && !d.revoked).at(-1)!.id;
}

/** Grant every laptop notice for a session (finds its laptop credential). */
export const grantLaptop = (store: Store, sessionId: string, only?: string[]) => grantConsent(store, sessionId, laptopOf(store, sessionId), true, only);
