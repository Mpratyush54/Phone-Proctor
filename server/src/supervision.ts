import type { Store } from "./store.js";

/**
 * Live supervision after an attempt has started (#117).
 *
 * Coverage (a console lease on the live desk) gates the *start* of an attempt. Once the attempt
 * runs, losing coverage no longer locks the candidate out while their clock runs: they keep
 * answering for SUPERVISION_GRACE_MS. If coverage is still missing after that, answering pauses
 * and the exam clock stops with the hold reason `supervision_lost`; the time is credited back
 * when coverage returns (subject to the usual extension cap).
 *
 * Leases live in memory, so after a restart or a standby takeover nobody is covered until the
 * consoles reconnect. The grace period therefore also runs from the moment supervision was
 * installed in this process.
 */
export const SUPERVISION_GRACE_MS = 120_000;

type Probe = { covered: (sessionId: string) => boolean; since: number; graceMs: number; lastCovered: Map<string, number> };
const probes = new WeakMap<Store, Probe>();

/** Register the live coverage check for a store (re-installing restarts the grace for everyone). */
export function installSupervision(store: Store, covered: (sessionId: string) => boolean, options: { graceMs?: number; now?: number } = {}) {
  probes.set(store, { covered, since: options.now ?? Date.now(), graceMs: options.graceMs ?? SUPERVISION_GRACE_MS, lastCovered: new Map() });
}

/**
 * Record that the candidate is covered now, if they are. The clock calls this on every check, also
 * while another hold (a pause, an outage, a gate) decides it and supervisionLapsedAt is not asked
 * (#131): otherwise the last covered moment goes stale during the hold and the grace is skipped
 * when the hold ends.
 */
export function noteSupervision(store: Store, sessionId: string, now = Date.now()) {
  const probe = probes.get(store);
  if (probe?.covered(sessionId)) probe.lastCovered.set(sessionId, now);
}

/**
 * When the grace ran out for this candidate (ms), or undefined while they are covered or still
 * inside the grace. `startedAt` is the attempt start, which was itself covered. Without an
 * installed probe (unit tests, tools) supervision never lapses.
 */
export function supervisionLapsedAt(store: Store, sessionId: string, startedAt: number, now = Date.now()): number | undefined {
  const probe = probes.get(store);
  if (!probe) return undefined;
  if (probe.covered(sessionId)) {
    probe.lastCovered.set(sessionId, now);
    return undefined;
  }
  const since = Math.max(probe.lastCovered.get(sessionId) ?? 0, probe.since, startedAt);
  const lapse = since + probe.graceMs;
  return now >= lapse ? lapse : undefined;
}
