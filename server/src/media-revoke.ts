import { randomBytes, randomUUID } from "node:crypto";
import type { AppConfig } from "./config.js";
import type { MediaGrantRow, MediaRevocation, Store } from "./store.js";
import { signJwt } from "./media.js";
import { streamConsented } from "./consent-gate.js";

/**
 * Revoking LiveKit access when control-plane access ends (#111).
 *
 * A LiveKit token is only checked when a participant joins; a participant stays in the room
 * after its token expires. So every grant the control plane issues is recorded
 * (`store.mediaGrants`), and whenever the holder loses access — staff unassigned, logged out or
 * expired, a device revoked or replaced, a session ended or blocked, the exam closed, the
 * candidate withdrew consent for a source the device's token publishes (#123) — the
 * grant becomes a pending revocation (`store.mediaRevocations`, checkpointed). The worker
 * removes those participants through LiveKit's RoomService API, retrying with backoff until
 * the media server confirms. The control-plane action itself never waits for LiveKit.
 */

export const REVOKE_MAX_BACKOFF_MS = 60_000;
const REVOKE_TIMEOUT_MS = 3_000;
const REVOKE_BATCH = 50;
/** An audit row says the revocation is still failing after this many attempts. */
const REVOKE_ALERT_AFTER = 5;

const grantKey = (room: string, identity: string) => `${room}|${identity}`;
const closedSession = (s: { desired: string; observed: string }) => ["ENDED", "BLOCKED"].includes(s.desired) || ["ENDED", "BLOCKED"].includes(s.observed);

/**
 * A revoked identity stays tombstoned until its token's `exp` plus this leeway (#129): LiveKit
 * accepts a token until `exp`, give or take the clocks of the two servers.
 */
export const TOMBSTONE_LEEWAY_MS = 5 * 60_000;
/** Token lifetime assumed for grants recorded before their `exp` was (the longest any token had). */
const LEGACY_TOKEN_MS = 600_000;
const tokenEnd = (grant: MediaGrantRow) => grant.expiresAt ?? grant.issuedAt + LEGACY_TOKEN_MS;

/** Deterministic LiveKit identity of one staff sign-in, so it can be found and removed. */
export const staffIdentity = (userId: string, staffSessionId: string | undefined) => `staff:${userId}:${staffSessionId ?? "local"}`;

/**
 * Every token gets its own identity (#129): the holder's identity plus a random suffix bound to its
 * grant. A join with an older token is then a different participant, recognisable by its identity:
 * once that grant is revoked, its token cannot come back by taking a newer grant's identity.
 * Device identities stay `session:device:kind` followed by `:suffix` (the AI worker and the console
 * parse the first three parts).
 */
export const tokenIdentity = (holder: string) => `${holder}:${randomBytes(6).toString("hex")}`;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SUFFIX = "(?::[0-9a-f]{8,32})?";
/** The identities this control plane issues: devices, staff and the AI worker. */
const ISSUED = [
  new RegExp(`^${UUID}:${UUID}:(?:laptop|phone)${SUFFIX}$`, "i"),
  new RegExp(`^staff:${UUID}:(?:${UUID}|local)${SUFFIX}$`, "i"),
  /^ai-worker:[0-9a-f]{8,32}$/i,
];
const EXAM_ROOM = new RegExp(`^exam-(${UUID})$`, "i");

/** Record a grant just issued. Re-authorizing an identity cancels its pending removal. */
export function recordGrant(store: Store, grant: Omit<MediaGrantRow, "issuedAt">, now = Date.now()) {
  const key = grantKey(grant.room, grant.identity);
  store.mediaGrants.set(key, { ...grant, issuedAt: now });
  store.mediaTombstones.delete(key);
  for (const [id, row] of store.mediaRevocations) if (row.room === grant.room && row.identity === grant.identity) store.mediaRevocations.delete(id);
}

/**
 * A worker grant holds while its credential is unrevoked and its refresh chain still has a live,
 * unrevoked credential (#122). The worker refreshes its credential while staying connected, so an
 * expired first credential alone does not end the grant; a revoked chain, or one that ran out
 * (expired records are pruned), does. Grants recorded before credentials were bound to them
 * hold while any live credential of the exam exists.
 */
function workerGrantHolds(store: Store, grant: MediaGrantRow, now: number) {
  if (grant.credentialId && store.workerCredentials.get(grant.credentialId)?.revokedAt !== undefined) return false;
  for (const row of store.workerCredentials.values()) {
    if (row.examId !== grant.examId || row.revokedAt !== undefined || row.exp * 1000 <= now) continue;
    if (grant.chain === undefined || row.chain === grant.chain) return true;
  }
  return false;
}

/** Why a grant no longer holds, or undefined while it still does. Pure: never mutates. */
export function grantRevoked(store: Store, grant: MediaGrantRow, now = Date.now()): string | undefined {
  const exam = store.exams.get(grant.examId);
  if (!exam || exam.status === "CLOSED") return "exam_closed";
  if (grant.kind === "worker") {
    if (exam.status !== "OPEN") return "exam_closed";
    return workerGrantHolds(store, grant, now) ? undefined : "worker_credential_revoked";
  }
  if (grant.kind === "staff") {
    const ctx = grant.staffSessionId ? store.lookupStaffSession(grant.staffSessionId) : null;
    if (!ctx || ctx.userId !== grant.userId) return "staff_session_ended";
    if (!store.hasExamScope(ctx, exam.id) || !store.examContext(ctx, exam.id).permissions.has("session.live_view")) return "staff_access_removed";
    return undefined;
  }
  const device = grant.deviceId ? store.devices.get(grant.deviceId) : undefined;
  const session = grant.sessionId ? store.sessions.get(grant.sessionId) : undefined;
  if (!device || device.revoked || !session || device.enrollmentId !== session.enrollmentId) return "device_revoked";
  if (closedSession(session)) return "session_ended";
  // A withdrawn notice removes the participant; the device asks again and gets a token without that source.
  if (grant.sources?.some((source) => !streamConsented(store, session.id, `${device.kind}:${source}`))) return "consent_withdrawn";
  return undefined;
}

/**
 * LiveKit hands every connected participant a refreshed token (same identity and grants, valid this
 * long, renewed every few minutes; livekit-server `tokenDefaultTTL`). A participant that leaves can
 * reconnect with the last one it received, which may outlive the token we issued by far (#132).
 */
export const LIVEKIT_REFRESH_TOKEN_MS = 10 * 60_000;

/**
 * A grant that can be forgotten: no token of it can join any more (neither ours, `exp`, nor the
 * last one LiveKit refreshed before the participant left, each plus leeway) and the participant
 * was seen leaving after its last join. A participant still in the room keeps its grant, so a later
 * loss of access still removes it (a room listing notes it as present, media-reconcile.ts).
 */
const departed = (grant: MediaGrantRow, now: number) =>
  grant.leftAt !== undefined && grant.leftAt >= (grant.joinedAt ?? 0)
  && Math.max(tokenEnd(grant), grant.leftAt + LIVEKIT_REFRESH_TOKEN_MS) + TOMBSTONE_LEEWAY_MS <= now;

/** True when reconcileGrants would queue a revocation or forget something. Must not mutate anything. */
export function grantsDue(store: Store, now = Date.now()) {
  for (const grant of store.mediaGrants.values()) if (grantRevoked(store, grant, now) || departed(grant, now)) return true;
  for (const tombstone of store.mediaTombstones.values()) if (tombstone.until <= now) return true;
  return false;
}

function queueRevocation(store: Store, target: { room: string; identity: string; examId: string; orgId: string }, reason: string, now: number) {
  for (const row of store.mediaRevocations.values()) if (row.room === target.room && row.identity === target.identity) return undefined;
  const row: MediaRevocation = { id: randomUUID(), room: target.room, identity: target.identity, examId: target.examId, orgId: target.orgId,
    reason, queuedAt: now, attempts: 0, nextAt: now };
  store.mediaRevocations.set(row.id, row);
  return row;
}

/**
 * Move every grant whose access ended to the pending revocations, leaving a tombstone that lasts as
 * long as its token could still join (within the caller's mutation). Forgets expired tombstones and
 * grants whose participant left for good.
 */
export function reconcileGrants(store: Store, now = Date.now()) {
  const queued: MediaRevocation[] = [];
  for (const [key, grant] of store.mediaGrants) {
    const reason = grantRevoked(store, grant, now);
    if (!reason) {
      if (departed(grant, now)) store.mediaGrants.delete(key);
      continue;
    }
    store.mediaGrants.delete(key);
    store.mediaTombstones.set(key, { room: grant.room, identity: grant.identity, examId: grant.examId, orgId: grant.orgId, kind: grant.kind,
      reason, at: now, until: tokenEnd(grant) + TOMBSTONE_LEEWAY_MS });
    const row = queueRevocation(store, grant, reason, now);
    store.audit.push({ orgId: grant.orgId, action: "media.revocation_queued", payload: { examId: grant.examId, identity: grant.identity, kind: grant.kind, reason } });
    if (row) queued.push(row);
  }
  for (const [key, tombstone] of store.mediaTombstones) if (tombstone.until <= now) store.mediaTombstones.delete(key);
  return queued;
}

/**
 * A signed LiveKit webhook about a participant (#129): `participant_joined`, `participant_left` or
 * `track_published`. A participant with one of the identities this control plane issues (device,
 * staff, AI worker) that joins or publishes without a live grant, or under a revoked identity whose
 * token is still valid, is queued for removal again: an evicted participant cannot simply rejoin
 * with the token it still holds. Joins and departures are noted on the grant (see `departed`).
 * Runs inside the webhook's durable write. Returns the queued revocation, if any.
 */
export function noteParticipant(store: Store, event: { event?: string; createdAt?: string | number; room?: { name?: string }; participant?: { identity?: string } },
  now = Date.now()): MediaRevocation | undefined {
  const type = String(event.event || "");
  if (type !== "participant_joined" && type !== "participant_left" && type !== "track_published") return;
  const identity = String(event.participant?.identity || "");
  const room = String(event.room?.name || "");
  const examId = EXAM_ROOM.exec(room)?.[1]?.toLowerCase();
  if (!examId || !issuedIdentity(identity)) return;
  const key = grantKey(room, identity);
  const created = Number(event.createdAt);
  const at = Number.isFinite(created) && created > 0 ? Math.min(created * 1000, now) : now;
  const grant = store.mediaGrants.get(key);
  if (type === "participant_left") {
    if (grant) grant.leftAt = Math.max(grant.leftAt ?? 0, at);
    return;
  }
  if (grant && type === "participant_joined") grant.joinedAt = Math.max(grant.joinedAt ?? 0, at);
  // A grant whose access just ended becomes a revocation and a tombstone now, not at the next tick.
  if (grant && grantRevoked(store, grant, now)) reconcileGrants(store, now);
  const tombstone = store.mediaTombstones.get(key);
  if (store.mediaGrants.has(key) && !tombstone) return;
  const exam = store.exams.get(examId);
  const orgId = tombstone?.orgId ?? grant?.orgId ?? exam?.orgId;
  if (!orgId) return;
  const reason = tombstone ? "rejoined_after_revocation" : "no_grant";
  const row = queueRevocation(store, { room, identity, examId, orgId }, reason, now);
  if (row) store.audit.push({ orgId, action: "media.unauthorized_participant", payload: { examId, identity, event: type, reason } });
  return row;
}

/** Whether the identity is one this control plane issues (device, staff, AI worker). */
export const issuedIdentity = (identity: string) => ISSUED.some((pattern) => pattern.test(identity));

/**
 * What a room listing (media-reconcile.ts) must do about one listed participant (#132): the test
 * `noteParticipant` runs on a join, for when that webhook was dropped. `revoke`: its grant's access
 * ended (reconcileGrants turns it into a revocation); `evict`: no live grant, or a tombstoned
 * identity, and no removal pending yet; `present`: a live grant that last saw the participant leave
 * before the listing (so `departed` never forgets a participant that is in the room). Pure.
 */
export function listedParticipantDue(store: Store, room: string, identity: string, listedAt: number, now = Date.now()):
  "revoke" | "evict" | "present" | undefined {
  if (!EXAM_ROOM.test(room) || !issuedIdentity(identity)) return undefined;
  const key = grantKey(room, identity);
  const grant = store.mediaGrants.get(key);
  if (grant && grantRevoked(store, grant, now)) return "revoke";
  if (grant && !store.mediaTombstones.has(key)) {
    return grant.leftAt !== undefined && grant.leftAt >= (grant.joinedAt ?? 0) && listedAt > grant.leftAt ? "present" : undefined;
  }
  for (const row of store.mediaRevocations.values()) if (row.room === room && row.identity === identity) return undefined;
  return "evict";
}

/** Apply `listedParticipantDue` inside the caller's write. Returns the revocation queued, if any. */
export function noteListedParticipant(store: Store, room: string, identity: string, listedAt: number, now = Date.now()) {
  const due = listedParticipantDue(store, room, identity, listedAt, now);
  if (!due) return undefined;
  const key = grantKey(room, identity);
  if (due === "present") {
    const grant = store.mediaGrants.get(key)!;
    grant.joinedAt = Math.max(grant.joinedAt ?? 0, listedAt);
    return undefined;
  }
  if (due === "revoke") reconcileGrants(store, now);
  const tombstone = store.mediaTombstones.get(key);
  if (store.mediaGrants.has(key) && !tombstone) return undefined;
  const examId = EXAM_ROOM.exec(room)![1].toLowerCase();
  const orgId = tombstone?.orgId ?? store.exams.get(examId)?.orgId;
  if (!orgId) return undefined;
  const reason = tombstone ? "rejoined_after_revocation" : "no_grant";
  const row = queueRevocation(store, { room, identity, examId, orgId }, reason, now);
  if (row) store.audit.push({ orgId, action: "media.unauthorized_participant", payload: { examId, identity, event: "room_listing", reason } });
  return row;
}

export function revocationsDue(store: Store, now = Date.now()) {
  for (const row of store.mediaRevocations.values()) if (row.nextAt <= now) return true;
  return false;
}

// ---------------------------------------------------------------- LiveKit RoomService (Twirp over HTTP)

export type RoomServiceResult = { ok: true; gone?: boolean } | { ok: false; error: string };
/** One participant of a room listing (ListParticipants), reduced to what reconciliation needs (#127). */
export type ListedParticipant = { identity: string; sid: string; tracks: Array<{ sid: string; source: string | number; name?: string }> };
export type ListResult = { ok: true; participants: ListedParticipant[] } | { ok: false; error: string };

export interface RoomService {
  removeParticipant(room: string, identity: string): Promise<RoomServiceResult>;
  updateParticipant(room: string, identity: string, permission: { canPublish: boolean; canSubscribe: boolean; canPublishData: boolean }): Promise<RoomServiceResult>;
  /** The room's participants and their published tracks (media-reconcile.ts). */
  listParticipants?(room: string): Promise<ListResult>;
}

/** HTTP base of the LiveKit server API: LIVEKIT_API_URL, or LIVEKIT_URL with ws→http. */
export function roomServiceUrl(cfg: Pick<AppConfig, "LIVEKIT_URL" | "LIVEKIT_API_URL">) {
  const raw = (cfg.LIVEKIT_API_URL || cfg.LIVEKIT_URL || "").trim();
  if (!raw) return undefined;
  const url = new URL(raw);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  return url.toString().replace(/\/$/, "");
}

export function liveKitRoomService(cfg: Pick<AppConfig, "LIVEKIT_URL" | "LIVEKIT_API_URL" | "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET">,
  fetcher: typeof fetch = fetch): RoomService {
  const base = roomServiceUrl(cfg);
  const call = async (method: string, room: string, body: Record<string, unknown>, read?: (json: unknown) => void): Promise<RoomServiceResult> => {
    if (!base || !cfg.LIVEKIT_API_KEY || !cfg.LIVEKIT_API_SECRET) return { ok: false, error: "unconfigured" };
    const iat = Math.floor(Date.now() / 1000);
    // A short-lived admin token for this one room (LiveKit server API authentication).
    const token = signJwt(cfg.LIVEKIT_API_SECRET, { iss: cfg.LIVEKIT_API_KEY, sub: "phone-proctor-control", nbf: iat - 5, iat, exp: iat + 60,
      video: { room, roomAdmin: true } });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REVOKE_TIMEOUT_MS);
    try {
      const response = await fetcher(`${base}/twirp/livekit.RoomService/${method}`, { method: "POST", signal: controller.signal,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      const text = await response.text();
      if (response.ok) {
        if (read) {
          try { read(JSON.parse(text)); } catch { return { ok: false, error: "bad response" }; }
        }
        return { ok: true };
      }
      let code = "";
      try { code = String(JSON.parse(text)?.code ?? ""); } catch { /* not JSON */ }
      // Twirp not_found: the participant (or room) is already gone — the goal is met.
      if (response.status === 404 || code === "not_found") return { ok: true, gone: true };
      return { ok: false, error: `${response.status}${code ? " " + code : ""}` };
    } catch (error) {
      return { ok: false, error: (error as Error).name === "AbortError" ? "timeout" : "unreachable" };
    } finally { clearTimeout(timer); }
  };
  return {
    removeParticipant: (room, identity) => call("RemoveParticipant", room, { room, identity }),
    updateParticipant: (room, identity, permission) => call("UpdateParticipant", room, { room, identity,
      permission: { ...permission, hidden: false, canUpdateMetadata: false } }),
    listParticipants: async (room) => {
      let participants: ListedParticipant[] = [];
      const result = await call("ListParticipants", room, { room }, (json) => {
        const rows = (json as { participants?: unknown })?.participants;
        participants = (Array.isArray(rows) ? rows : []).flatMap((row: Record<string, unknown>) => {
          if (typeof row?.identity !== "string" || typeof row?.sid !== "string") return [];
          const tracks = (Array.isArray(row.tracks) ? row.tracks : []).flatMap((t: Record<string, unknown>) =>
            typeof t?.sid === "string" && (typeof t.source === "string" || typeof t.source === "number")
              ? [{ sid: t.sid, source: t.source, ...(typeof t.name === "string" ? { name: t.name } : {}) }] : []);
          return [{ identity: row.identity, sid: row.sid, tracks }];
        });
      });
      // A room that does not exist (yet, or any more) has nobody in it.
      if (result.ok) return { ok: true, participants: result.gone ? [] : participants };
      return result;
    },
  };
}

/**
 * Remove due participants. LiveKit calls run outside any transaction; results are written back
 * with `mutate` (the durable checkpoint). Each participant first loses every permission, then
 * is removed; a participant already gone counts as removed.
 */
export async function processRevocations(store: Store, service: RoomService,
  mutate: <T>(work: () => T | Promise<T>) => Promise<T> = async (work) => work(), now = () => Date.now()) {
  const due = [...store.mediaRevocations.values()].filter((row) => row.nextAt <= now()).slice(0, REVOKE_BATCH).map((row) => ({ ...row }));
  if (!due.length) return { removed: 0, failed: 0 };
  const outcomes = await Promise.all(due.map(async (row) => {
    const update = await service.updateParticipant(row.room, row.identity, { canPublish: false, canSubscribe: false, canPublishData: false });
    const removal = await service.removeParticipant(row.room, row.identity);
    // Removal is what counts; a stripped-permission participant that could not be removed is retried.
    return { row, result: removal.ok ? removal : update.ok && update.gone ? update : removal };
  }));
  let removed = 0, failed = 0;
  await mutate(() => {
    const at = now();
    for (const { row, result } of outcomes) {
      const current = store.mediaRevocations.get(row.id);
      if (!current) continue;
      if (result.ok) {
        store.mediaRevocations.delete(row.id);
        removed++;
        store.audit.push({ orgId: row.orgId, action: "media.participant_removed", payload: { examId: row.examId, identity: row.identity,
          reason: row.reason, attempts: current.attempts + 1, ...(result.gone ? { already_gone: true } : {}) } });
        continue;
      }
      failed++;
      current.attempts += 1;
      current.lastError = result.error;
      current.nextAt = at + Math.min(REVOKE_MAX_BACKOFF_MS, 1000 * 2 ** Math.min(current.attempts - 1, 6));
      if (current.attempts === REVOKE_ALERT_AFTER) {
        store.audit.push({ orgId: row.orgId, action: "media.revocation_failing", payload: { examId: row.examId, identity: row.identity,
          reason: row.reason, attempts: current.attempts, error: result.error } });
      }
    }
  });
  return { removed, failed };
}
