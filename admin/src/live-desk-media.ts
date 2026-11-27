/**
 * What the proctor desk tells the server about the media it actually shows (#111). Coverage of a
 * candidate counts only while the console is connected and receiving that candidate's video and
 * the server has seen it independently (LiveKit webhook join, or JPEG frames it produced).
 */
export type MediaReport = { connected: boolean; receiving: string[] };

/** Sessions the console shows: LiveKit's received tracks, or JPEG tiles with a live frame. */
export function receivingNow(livekit: boolean, media: MediaReport | undefined,
  items: { sessionId: string; screen: { state: string }; camera: { state: string } }[]): MediaReport {
  if (livekit) return { connected: !!media?.connected, receiving: media?.connected ? [...media.receiving].sort() : [] };
  return { connected: true, receiving: items.filter((item) => item.screen.state === "live" || item.camera.state === "live").map((item) => item.sessionId).sort() };
}

/** Header value for the lease heartbeat (bounded: the server refuses more than 8 KB). */
export function mediaHeader(report: MediaReport) {
  return JSON.stringify({ connected: report.connected, receiving: report.receiving.slice(0, 200) });
}

/**
 * Candidates that just became visible. Reporting them as a write lets the server open papers that
 * were waiting for live supervision; the heartbeat carries the rest of the time.
 */
export function newlyReceiving(reported: ReadonlySet<string>, report: MediaReport) {
  return report.connected ? report.receiving.filter((id) => !reported.has(id)) : [];
}

/** Covered candidates as the server observed them (never the console's own guess). */
export function coveredSessions(items: { sessionId: string; covered?: boolean }[]) {
  return items.filter((item) => item.covered === true).map((item) => item.sessionId);
}
