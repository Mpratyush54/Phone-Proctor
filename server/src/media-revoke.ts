import { randomUUID } from "node:crypto";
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

/** Deterministic LiveKit identity of one staff sign-in, so it can be found and removed. */
export const staffIdentity = (userId: string, staffSessionId: string | undefined) => `staff:${userId}:${staffSessionId ?? "local"}`;

/** Record a grant just issued. Re-authorizing an identity cancels its pending removal. */
export function recordGrant(store: Store, grant: Omit<MediaGrantRow, "issuedAt">, now = Date.now()) {
  const key = grantKey(grant.room, grant.identity);
  store.mediaGrants.set(key, { ...grant, issuedAt: now });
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

/** True when reconcileGrants would queue a revocation. Must not mutate anything. */
export function grantsDue(store: Store, now = Date.now()) {
  for (const grant of store.mediaGrants.values()) if (grantRevoked(store, grant, now)) return true;
  return false;
}

/** Move every grant whose access ended to the pending revocations (within the caller's mutation). */
export function reconcileGrants(store: Store, now = Date.now()) {
  const queued: MediaRevocation[] = [];
  for (const [key, grant] of store.mediaGrants) {
    const reason = grantRevoked(store, grant, now);
    if (!reason) continue;
    store.mediaGrants.delete(key);
    const row: MediaRevocation = { id: randomUUID(), room: grant.room, identity: grant.identity, examId: grant.examId, orgId: grant.orgId,
      reason, queuedAt: now, attempts: 0, nextAt: now };
    store.mediaRevocations.set(row.id, row);
    store.audit.push({ orgId: grant.orgId, action: "media.revocation_queued", payload: { examId: grant.examId, identity: grant.identity, kind: grant.kind, reason } });
    queued.push(row);
  }
  return queued;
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
