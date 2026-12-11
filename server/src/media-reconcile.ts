import { applyWebhook, IDENTITY, mediaPolicy, PHONE_ROOM_TRACK, roomName } from "./media.js";
import { listedParticipantDue, noteListedParticipant, type ListedParticipant, type RoomService } from "./media-revoke.js";
import { sessionErased, type Store } from "./store.js";
import { noteMediaFault } from "./signals.js";

/**
 * Track-state reconciliation against the media server (#127).
 *
 * LiveKit delivers track_published / track_unpublished / participant_left as webhooks and drops
 * them when its queue is full, which happened when the control plane was saturated (capacity
 * report F7: 1 470 dropped in six minutes at 500 candidates). A missed event left a stream marked
 * live after it stopped (no STREAM_LOST, no queue item) or lost after it came back. Every pass lists
 * each open live-media exam's room (RoomService ListParticipants) and replays what differs as
 * webhook events through applyWebhook, so the usual rules hold: a webhook newer than the listing
 * wins, the timeline gets the same STREAM_LOST / STREAM_RESTORED a delivered webhook would have
 * recorded.
 *
 * Clocks (#133): `listedAt` is this server's time just before the request; LiveKit answers some
 * time later and dates its webhooks in whole seconds by its own clock. So a listing only speaks for
 * what is at least one second older than the start of its second (`settledBefore`): a track
 * published in the same second, just after the listing, is not unpublished by it. Synthetic
 * publishes are dated there too, so a real webhook from the same second still wins over them, and
 * synthetic unpublishes never tombstone a SID: a later listing that shows it again restores it.
 *
 * Listed participants are also checked against their grants (#132): a server-issued identity in
 * the room without a live grant, or under a revoked one, is queued for removal, as on a
 * participant_joined webhook (which LiveKit may have dropped too).
 */

/**
 * How many rooms one pass lists at most. Rooms listed least recently go first (#135), so with N open
 * exams every room is listed within ceil(N / RECONCILE_ROOMS_PER_PASS) passes.
 */
export const RECONCILE_ROOMS_PER_PASS = 20;
/** Clock allowance between this server and LiveKit, both directions (whole-second webhook dates). */
export const RECONCILE_SKEW_MS = 1000;

/** Events dated before this are settled at a listing taken at `listedAt`; synthetic publishes are dated here. */
export const settledBefore = (listedAt: number) => Math.floor(listedAt / 1000) * 1000 - RECONCILE_SKEW_MS;

const ended = (s: { desired: string; observed: string }) => s.desired === "ENDED" || s.observed === "ENDED";

/** Open exams on LiveKit with at least one session that has not ended. */
export function reconcileTargets(store: Store): string[] {
  const exams = new Set<string>();
  for (const session of store.sessions.values()) {
    if (ended(session) || exams.has(session.examId) || sessionErased(store, session)) continue;
    if (store.exams.get(session.examId)?.status !== "OPEN" || mediaPolicy(store, session.examId).transport !== "livekit") continue;
    exams.add(session.examId);
  }
  return [...exams];
}

/**
 * When each exam's room was last picked for a listing, as a pass number (#135). Scheduling only:
 * kept in this process, outside the durable state (a restart starts the rotation again).
 */
const rotation = new WeakMap<Store, { pass: number; listed: Map<string, number> }>();

/** This pass's rooms: least recently listed first (never listed before all others), at most `limit`. */
export function nextReconcileTargets(store: Store, limit = RECONCILE_ROOMS_PER_PASS): string[] {
  let state = rotation.get(store);
  if (!state) rotation.set(store, state = { pass: 0, listed: new Map() });
  const targets = reconcileTargets(store);
  const open = new Set(targets);
  for (const examId of state.listed.keys()) if (!open.has(examId)) state.listed.delete(examId);
  const chosen = targets.map((examId, index) => ({ examId, index, last: state!.listed.get(examId) ?? -1 }))
    .sort((a, b) => a.last - b.last || a.index - b.index).slice(0, limit).map((row) => row.examId);
  state.pass += 1;
  for (const examId of chosen) state.listed.set(examId, state.pass);
  return chosen;
}

export type ReconcileResult = { published: number; unpublished: number; left: number };

/**
 * Apply one room listing taken at `listedAt` (ms). Listed device tracks the server does not hold as
 * live are published; live tracks older than the listing (`settledBefore`) that the room no longer
 * has are unpublished (participant_left when the whole participant is gone and nothing about it is
 * newer than the listing). Erased or purged sessions are left alone (#150 item 4).
 */
export function reconcileRoom(store: Store, examId: string, participants: ListedParticipant[], listedAt: number): ReconcileResult {
  const room = { name: roomName(examId) };
  const settled = settledBefore(listedAt);
  const result: ReconcileResult = { published: 0, unpublished: 0, left: 0 };
  const listedTracks = new Set<string>();
  const listedParticipants = new Set<string>();
  for (const p of participants) {
    listedParticipants.add(p.sid);
    for (const track of p.tracks) {
      listedTracks.add(track.sid);
      const applied = applyWebhook(store, { event: "track_published", createdAt: settled / 1000, room, participant: { identity: p.identity, sid: p.sid },
        track: { source: track.source, sid: track.sid, ...(track.name ? { name: track.name } : {}) } }, listedAt, { synthetic: true });
      if (applied.applied) result.published++;
    }
  }
  const createdAt = listedAt / 1000;
  for (const session of store.sessions.values()) {
    if (session.examId !== examId || !session.media?.tracks || sessionErased(store, session)) continue;
    const tracks = session.media.tracks;
    // Live tracks with a real SID that the room no longer has, grouped by participant.
    const missing = new Map<string, Array<[string, (typeof tracks)[string]]>>();
    for (const [sid, track] of Object.entries(tracks)) {
      if (!track.live || !track.real || listedTracks.has(sid) || track.at >= settled) continue;
      const key = `${track.identity}|${track.participant ?? ""}`;
      missing.set(key, [...(missing.get(key) ?? []), [sid, track]]);
    }
    for (const rows of missing.values()) {
      const [, first] = rows[0];
      const participant = first.participant;
      // The whole participant is gone: one participant_left, if nothing recorded for it is newer.
      const gone = participant !== undefined && !listedParticipants.has(participant)
        && Object.values(tracks).every((t) => t.participant !== participant || t.at < settled);
      if (gone) {
        const applied = applyWebhook(store, { event: "participant_left", createdAt, room, participant: { identity: first.identity, sid: participant } }, listedAt,
          { synthetic: true });
        if (applied.applied) result.left++;
        continue;
      }
      for (const [sid, track] of rows) {
        const applied = applyWebhook(store, { event: "track_unpublished", createdAt, room, participant: { identity: track.identity, sid: track.participant },
          track: { source: track.source.toUpperCase(), sid, ...(track.view === "front" ? { name: PHONE_ROOM_TRACK } : {}) } }, listedAt, { synthetic: true });
        if (applied.applied) result.unpublished++;
      }
    }
  }
  return result;
}

/** A listed device identity whose session was erased or purged (#150 item 4): its tracks are never replayed. */
function erasedIdentity(store: Store, identity: string) {
  const session = store.sessions.get(IDENTITY.exec(identity)?.[1]?.toLowerCase() ?? "");
  return !!session && sessionErased(store, session);
}

/** True when reconcileRoom would change something (a read: decides whether a pass needs a write). */
export function reconcileDue(store: Store, examId: string, participants: ListedParticipant[], listedAt: number) {
  const settled = settledBefore(listedAt);
  const live = new Map<string, number>();
  for (const session of store.sessions.values()) {
    if (session.examId !== examId || sessionErased(store, session)) continue;
    for (const [sid, track] of Object.entries(session.media?.tracks ?? {})) {
      if (track.real) live.set(sid, track.live ? track.at : track.removedAt !== undefined ? -1 : -2);
    }
  }
  const listed = new Set<string>();
  for (const p of participants) {
    for (const track of p.tracks) {
      listed.add(track.sid);
      // Listed but not live here: a missed publish, unless the SID was removed (never comes back).
      const at = live.get(track.sid);
      if ((at === undefined || at === -2) && IDENTITY.test(p.identity) && !erasedIdentity(store, p.identity)) return true;
    }
  }
  for (const [sid, at] of live) if (at >= 0 && at < settled && !listed.has(sid)) return true;
  return false;
}

/** True when some listed participant must be evicted, revoked or noted present (#132). A read. */
export function participantsDue(store: Store, examId: string, participants: ListedParticipant[], listedAt: number, now = Date.now()) {
  const room = roomName(examId);
  return participants.some((p) => listedParticipantDue(store, room, p.identity, listedAt, now) !== undefined);
}

/**
 * One reconciliation pass: list the rooms outside any transaction, then apply the listings that
 * differ in one durable mutation (none: no write). A room that could not be listed is skipped.
 */
export async function processMediaReconcile(store: Store, service: RoomService,
  mutate: <T>(work: () => T | Promise<T>) => Promise<T> = async (work) => work(), now = () => Date.now()) {
  if (!service.listParticipants) return { rooms: 0, repaired: 0, failed: 0, evicted: 0 };
  const targets = nextReconcileTargets(store);
  const listings = await Promise.all(targets.map(async (examId) => {
    const listedAt = now();
    const listed = await service.listParticipants!(roomName(examId));
    return { examId, listedAt, listed };
  }));
  const ok = listings.filter((row) => row.listed.ok);
  // A listing LiveKit failed to answer is server-side evidence of a media outage (#146 item 1).
  for (const row of listings) if (!row.listed.ok && row.listed.error !== "unconfigured") noteMediaFault(store, row.examId, row.listedAt);
  // Grants are checked first: a needed eviction is a write even when every track matches.
  const due = ok.filter((row) => row.listed.ok && (participantsDue(store, row.examId, row.listed.participants, row.listedAt, now())
    || reconcileDue(store, row.examId, row.listed.participants, row.listedAt)));
  let repaired = 0, evicted = 0;
  if (due.length) {
    await mutate(() => {
      const at = now();
      for (const { examId, listedAt, listed } of due) {
        if (!listed.ok) continue;
        const room = roomName(examId);
        for (const p of listed.participants) if (noteListedParticipant(store, room, p.identity, listedAt, at)) evicted++;
        const result = reconcileRoom(store, examId, listed.participants, listedAt);
        const total = result.published + result.unpublished + result.left;
        if (!total) continue;
        repaired += total;
        const exam = store.exams.get(examId);
        store.audit.push({ orgId: exam?.orgId ?? "", action: "media.reconciled", payload: { examId, ...result } });
      }
    });
  }
  return { rooms: targets.length, repaired, failed: listings.length - ok.length, evicted };
}
