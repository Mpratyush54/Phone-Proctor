import { applyWebhook, mediaPolicy, roomName } from "./media.js";
import type { ListedParticipant, RoomService } from "./media-revoke.js";
import type { Store } from "./store.js";

/**
 * Track-state reconciliation against the media server (#127).
 *
 * LiveKit delivers track_published / track_unpublished / participant_left as webhooks and drops
 * them when its queue is full, which happened when the control plane was saturated (capacity
 * report F7: 1 470 dropped in six minutes at 500 candidates). A missed event left a stream marked
 * live after it stopped (no STREAM_LOST, no queue item) or lost after it came back. Every pass lists
 * each open live-media exam's room (RoomService ListParticipants) and replays what differs as
 * webhook events dated at the listing, through applyWebhook, so the usual rules hold: a webhook
 * newer than the listing wins, a removed track SID never comes back, the timeline gets the same
 * STREAM_LOST / STREAM_RESTORED a delivered webhook would have recorded.
 */

/** How many rooms one pass lists at most (the next pass continues with the rest). */
export const RECONCILE_ROOMS_PER_PASS = 20;

const ended = (s: { desired: string; observed: string }) => s.desired === "ENDED" || s.observed === "ENDED";

/** Open exams on LiveKit with at least one session that has not ended. */
export function reconcileTargets(store: Store): string[] {
  const exams = new Set<string>();
  for (const session of store.sessions.values()) {
    if (ended(session) || exams.has(session.examId)) continue;
    if (store.exams.get(session.examId)?.status !== "OPEN" || mediaPolicy(store, session.examId).transport !== "livekit") continue;
    exams.add(session.examId);
  }
  return [...exams];
}

export type ReconcileResult = { published: number; unpublished: number; left: number };

/**
 * Apply one room listing taken at `listedAt` (ms). Listed device tracks the server does not hold as
 * live are published; live tracks the room no longer has are unpublished (participant_left when the
 * whole participant is gone and nothing about it is newer than the listing).
 */
export function reconcileRoom(store: Store, examId: string, participants: ListedParticipant[], listedAt: number): ReconcileResult {
  const room = { name: roomName(examId) };
  const createdAt = listedAt / 1000;
  const result: ReconcileResult = { published: 0, unpublished: 0, left: 0 };
  const listedTracks = new Set<string>();
  const listedParticipants = new Set<string>();
  for (const p of participants) {
    listedParticipants.add(p.sid);
    for (const track of p.tracks) {
      listedTracks.add(track.sid);
      const applied = applyWebhook(store, { event: "track_published", createdAt, room, participant: { identity: p.identity, sid: p.sid },
        track: { source: track.source, sid: track.sid, ...(track.name ? { name: track.name } : {}) } }, listedAt);
      if (applied.applied) result.published++;
    }
  }
  for (const session of store.sessions.values()) {
    if (session.examId !== examId || !session.media?.tracks) continue;
    const tracks = session.media.tracks;
    // Live tracks with a real SID that the room no longer has, grouped by participant.
    const missing = new Map<string, Array<[string, (typeof tracks)[string]]>>();
    for (const [sid, track] of Object.entries(tracks)) {
      if (!track.live || !track.real || listedTracks.has(sid) || track.at > listedAt) continue;
      const key = `${track.identity}|${track.participant ?? ""}`;
      missing.set(key, [...(missing.get(key) ?? []), [sid, track]]);
    }
    for (const rows of missing.values()) {
      const [, first] = rows[0];
      const participant = first.participant;
      // The whole participant is gone: one participant_left, if nothing recorded for it is newer.
      const gone = participant !== undefined && !listedParticipants.has(participant)
        && Object.values(tracks).every((t) => t.participant !== participant || t.at <= listedAt);
      if (gone) {
        const applied = applyWebhook(store, { event: "participant_left", createdAt, room, participant: { identity: first.identity, sid: participant } }, listedAt);
        if (applied.applied) result.left++;
        continue;
      }
      for (const [sid, track] of rows) {
        const applied = applyWebhook(store, { event: "track_unpublished", createdAt, room, participant: { identity: track.identity, sid: track.participant },
          track: { source: track.source.toUpperCase(), sid, ...(track.view === "front" ? { name: "phone-front" } : {}) } }, listedAt);
        if (applied.applied) result.unpublished++;
      }
    }
  }
  return result;
}

/** True when reconcileRoom would change something (a read: decides whether a pass needs a write). */
export function reconcileDue(store: Store, examId: string, participants: ListedParticipant[], listedAt: number) {
  const live = new Map<string, number>();
  for (const session of store.sessions.values()) {
    if (session.examId !== examId) continue;
    for (const [sid, track] of Object.entries(session.media?.tracks ?? {})) if (track.real) live.set(sid, track.live ? track.at : -1);
  }
  const listed = new Set<string>();
  for (const p of participants) {
    for (const track of p.tracks) {
      listed.add(track.sid);
      // Listed but not live here (and not a removed SID, which never comes back): a missed publish.
      if (!live.has(track.sid) && /^[^:]+:[^:]+:(laptop|phone)$/i.test(p.identity)) return true;
    }
  }
  for (const [sid, at] of live) if (at >= 0 && at <= listedAt && !listed.has(sid)) return true;
  return false;
}

/**
 * One reconciliation pass: list the rooms outside any transaction, then apply the listings that
 * differ in one durable mutation (none: no write). A room that could not be listed is skipped.
 */
export async function processMediaReconcile(store: Store, service: RoomService,
  mutate: <T>(work: () => T | Promise<T>) => Promise<T> = async (work) => work(), now = () => Date.now()) {
  if (!service.listParticipants) return { rooms: 0, repaired: 0, failed: 0 };
  const targets = reconcileTargets(store).slice(0, RECONCILE_ROOMS_PER_PASS);
  const listings = await Promise.all(targets.map(async (examId) => {
    const listedAt = now();
    const listed = await service.listParticipants!(roomName(examId));
    return { examId, listedAt, listed };
  }));
  const ok = listings.filter((row) => row.listed.ok);
  const due = ok.filter((row) => row.listed.ok && reconcileDue(store, row.examId, row.listed.participants, row.listedAt));
  let repaired = 0;
  if (due.length) {
    await mutate(() => {
      for (const { examId, listedAt, listed } of due) {
        if (!listed.ok) continue;
        const result = reconcileRoom(store, examId, listed.participants, listedAt);
        const total = result.published + result.unpublished + result.left;
        if (!total) continue;
        repaired += total;
        const exam = store.exams.get(examId);
        store.audit.push({ orgId: exam?.orgId ?? "", action: "media.reconciled", payload: { examId, ...result } });
      }
    });
  }
  return { rooms: targets.length, repaired, failed: listings.length - ok.length };
}
