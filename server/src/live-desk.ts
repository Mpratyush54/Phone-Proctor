import { randomUUID } from "node:crypto";
import type { Express, Request } from "express";
import sharp from "sharp";
import { startAssessmentForSession } from "./assessment.js";
import { ApiError, type StaffContext, type Store } from "./store.js";
import { mutationContext } from "./db/context.js";
import { staffIdentity } from "./media-revoke.js";

export const LIVE_DESK_SIZE = 12;
export const LIVE_ROOM_SIZE = 100;
const LEASE_MS = 7_000;
const FRAME_MS = 12_000;
const MAX_BYTES = 60_000;
const PHONE_CADENCE_S = 5;
const PHONE_STALE_S = 20;
type Kind = "screen" | "camera";
type Mode = "detail" | "room";
type Frame = { at: number; sequence: number; generation: number; data: string; mode: Mode };
/**
 * `frames: false`: the console watches over LiveKit and asks no JPEG previews. Such a lease proves
 * coverage of a candidate only while the console reports that it is connected and receiving
 * that candidate's video (`media`, renewed with every heartbeat) and the media server confirmed
 * (signed webhook) that this staff sign-in joined the exam room.
 */
type Lease = { id: string; examId: string; userId: string; staffSessionId?: string; ids: Set<string>; until: number; mode: Mode; focus?: string;
  afterSequence: number; frames: boolean; media?: { connected: boolean; receiving: Set<string>; at: number } };
/** How long a console media report counts. The console reports with every heartbeat (every few seconds). */
const MEDIA_REPORT_MS = LEASE_MS;
type PhoneFeed = {
  state: "disabled" | "unavailable" | "not_paired" | "waiting" | "snapshot" | "stale";
  cadence_s: number; stale_after_s: number; reason?: string;
  url?: string; at?: number; received_at?: string;
};

/** Watching uses the roles assigned on this exam (exam_admin keeps its organisation-wide access). */
function canWatchExam(store: Store, ctx: StaffContext, examId: string) {
  return store.hasExamScope(ctx, examId) && store.examContext(ctx, examId).permissions.has("session.live_view");
}

/** A console media report: `{ connected, receiving: [session ids] }` (header or body). */
export function parseMediaReport(raw: unknown): { connected: boolean; receiving: string[] } | undefined {
  let value = raw;
  if (typeof raw === "string") {
    if (raw.length > 8192) return;
    try { value = JSON.parse(raw); } catch { return; }
  }
  const report = value as { connected?: unknown; receiving?: unknown } | undefined;
  if (!report || typeof report !== "object" || typeof report.connected !== "boolean" || !Array.isArray(report.receiving) ||
      report.receiving.length > 200 || report.receiving.some((id) => typeof id !== "string" || id.length > 64)) return;
  return { connected: report.connected, receiving: report.receiving as string[] };
}

/** A metadata change for console push (push.ts): never frame bytes, which stay on the live desk read path or LiveKit. */
export type LiveDeskChange = { examId: string; sessionIds: string[]; reason: "frame" | "coverage"; kind?: Kind; at: number };

export class LiveDesk {
  private leases = new Map<string, Lease>();
  private frames = new Map<string, Frame>();
  private lastInput = new Map<string, number>();
  private frameSequence = 0;
  /** Staff LiveKit participants the media server reported in an exam room: `${examId}|${identity}`. */
  private joined = new Set<string>();
  private cleanup = setInterval(() => this.sweep(), 1000).unref();
  private listeners = new Set<(change: LiveDeskChange) => void>();
  constructor(private store: Store) {}

  /** Seat metadata and coverage changes, as hints: consumers re-read through the authorized read path. */
  onChange(listener: (change: LiveDeskChange) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(change: Omit<LiveDeskChange, "at">) {
    for (const listener of this.listeners) {
      try { listener({ ...change, at: Date.now() }); } catch { /* hints never fail live viewing */ }
    }
  }

  close() { clearInterval(this.cleanup); this.leases.clear(); this.frames.clear(); this.joined.clear(); }

  /** Signed LiveKit webhook: a staff participant joined or left an exam room. */
  staffMedia(identity: string, examId: string, joined: boolean) {
    const key = `${examId}|${identity.toLowerCase()}`;
    if (joined) this.joined.add(key); else this.joined.delete(key);
    this.emit({ examId, sessionIds: [], reason: "coverage" });
  }

  /** Is a participant of this staff sign-in in the room? Each token has its own identity, `<sign-in>:<suffix>` (#129). */
  private signedInJoined(examId: string, signIn: string) {
    const base = `${examId}|${signIn.toLowerCase()}`;
    if (this.joined.has(base)) return true;
    for (const key of this.joined) if (key.startsWith(base + ":")) return true;
    return false;
  }

  /**
   * Does this lease actually show the candidate? LiveKit: the console's fresh report that it is
   * connected and receiving the candidate, and the server-observed join of this staff sign-in.
   * JPEG previews: before the exam starts nothing can flow yet, so the lease alone counts (it
   * gates the start command); in the exam, a fresh preview frame of this candidate must have
   * been produced for this lease.
   */
  private covers(lease: Lease, sessionId: string, now: number) {
    if (!lease.frames) {
      const media = lease.media;
      return !!media && media.connected && now - media.at <= MEDIA_REPORT_MS && media.receiving.has(sessionId) &&
        this.signedInJoined(lease.examId, staffIdentity(lease.userId, lease.staffSessionId));
    }
    const session = this.store.sessions.get(sessionId);
    if (session?.desired !== "IN_EXAM" || session.observed !== "IN_EXAM") return true;
    return (["screen", "camera"] as const).some((kind) => {
      const frame = this.frames.get(`${sessionId}:${kind}`);
      return !!frame && frame.sequence > lease.afterSequence && frame.at + FRAME_MS > now && frame.generation === session.controlGen;
    });
  }

  private authorized(lease: Lease) {
    if (!lease.staffSessionId) return true;
    const ctx = this.store.lookupStaffSession(lease.staffSessionId);
    return !!ctx && canWatchExam(this.store, ctx, lease.examId);
  }

  hasCoverage(sessionId: string) {
    const now = Date.now();
    for (const lease of this.leases.values()) {
      if (lease.until > now && lease.ids.has(sessionId) && this.authorized(lease) && this.covers(lease, sessionId, now)) return true;
    }
    return false;
  }

  private sweep(now = Date.now()) {
    for (const [id, row] of this.leases) {
      if (row.until > now && this.authorized(row)) continue;
      this.leases.delete(id);
      this.emit({ examId: row.examId, sessionIds: [...row.ids], reason: "coverage" });
    }
    for (const [key, row] of this.frames) if (row.at + FRAME_MS <= now) this.frames.delete(key);
    for (const [key, at] of this.lastInput) if (at + FRAME_MS <= now) this.lastInput.delete(key);
  }

  allowed(sessionId: string, kind: Kind) {
    const session = this.store.sessions.get(sessionId);
    if (!session || session.connectivity !== "online" || session.desired !== "IN_EXAM" || session.observed !== "IN_EXAM") return false;
    const policy = this.store.capturePolicy(session.examId);
    return policy.open && policy[kind] && !!this.store.agentCapabilities.get(sessionId)?.allowed.includes(kind);
  }

  demand(sessionId: string): { mode: Mode; kinds: Kind[] } {
    const now = Date.now();
    let room = false;
    for (const row of this.leases.values()) {
      if (row.until <= now || !row.ids.has(sessionId) || !row.frames || !this.authorized(row)) continue;
      if (row.mode === "detail" || row.focus === sessionId) {
        return { mode: "detail", kinds: (["screen", "camera"] as const).filter((kind) => this.allowed(sessionId, kind)) };
      }
      room = true;
    }
    return { mode: "room", kinds: room ? (["screen", "camera"] as const).filter((kind) => this.allowed(sessionId, kind)) : [] };
  }

  async ingest(sessionId: string, kind: unknown, data: unknown, inspect: <T>(work: () => T) => Promise<T>) {
    if (kind !== "screen" && kind !== "camera" || typeof data !== "string" || data.length > MAX_BYTES * 4 / 3 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
    const key = `${sessionId}:${kind}`;
    const now = Date.now();
    const sequence = ++this.frameSequence;
    if (now - (this.lastInput.get(key) || 0) < 900) return;
    const { mode, generation } = await inspect(() => {
      const demand = this.demand(sessionId);
      return { mode: demand.mode, generation: demand.kinds.includes(kind) ? this.store.sessions.get(sessionId)?.controlGen : undefined };
    });
    if (generation === undefined || mode === "room" && now - (this.lastInput.get(key) || 0) < 5000) return;
    this.lastInput.set(key, now);
    const bytes = Buffer.from(data, "base64");
    try {
      const image = sharp(bytes, { limitInputPixels: 900_000, failOn: "warning" });
      if ((await image.metadata()).format !== "jpeg") return;
      const normalized = await image.resize({ width: mode === "detail" ? 768 : 360, height: mode === "detail" ? 432 : 210,
        fit: "inside", withoutEnlargement: true }).jpeg({ quality: mode === "detail" ? 65 : 45 }).toBuffer();
      if (normalized.length > MAX_BYTES || !await inspect(() => this.demand(sessionId).kinds.includes(kind) && this.store.sessions.get(sessionId)?.controlGen === generation)) return;
      if ((this.frames.get(key)?.sequence ?? 0) >= sequence) return;
      this.frames.set(key, { at: now, sequence, generation, mode, data: normalized.toString("base64") });
      const examId = this.store.sessions.get(sessionId)?.examId;
      if (examId) this.emit({ examId, sessionIds: [sessionId], reason: "frame", kind });
    } catch { /* Invalid or truncated preview frames can be dropped. */ }
  }

  forget(sessionId: string) {
    for (const kind of ["screen", "camera"]) this.frames.delete(`${sessionId}:${kind}`);
  }

  start(ctx: StaffContext, examId: string, ids: unknown, mode: unknown = "detail", focus?: unknown, frames: unknown = true) {
    this.sweep();
    const limit = mode === "room" ? LIVE_ROOM_SIZE : LIVE_DESK_SIZE;
    if (mode !== "room" && mode !== "detail" || !Array.isArray(ids) || ids.length < 1 || ids.length > limit || new Set(ids).size !== ids.length ||
        ids.some((id) => typeof id !== "string" || this.store.sessions.get(id)?.examId !== examId) ||
        focus !== undefined && (typeof focus !== "string" || !ids.includes(focus)) || typeof frames !== "boolean") {
      throw new ApiError("VALIDATION", `Select up to ${limit} distinct sessions from this exam.`, 400);
    }
    const key = `${ctx.userId}:${examId}`;
    if (!this.leases.has(key) && this.leases.size >= 64) throw new ApiError("QUOTA", "The live desk is at capacity.", 429);
    const lease: Lease = { id: randomUUID(), examId, userId: ctx.userId, staffSessionId: ctx.staffSessionId, ids: new Set<string>(ids), mode,
      focus: typeof focus === "string" ? focus : undefined, until: Date.now() + LEASE_MS, afterSequence: this.frameSequence, frames };
    const previous = this.leases.get(key);
    mutationContext.getStore()?.rollback.push(async () => {
      if (previous) this.leases.set(key, previous);
      else this.leases.delete(key);
    });
    this.leases.set(key, lease);
    this.emit({ examId, sessionIds: [...lease.ids], reason: "coverage" });
    this.store.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "live_desk.opened", payload: { examId, sessions: ids, ...(frames ? {} : { transport: "livekit" }) } });
    return lease;
  }

  private own(ctx: StaffContext, examId: string, id: unknown) {
    const lease = this.leases.get(`${ctx.userId}:${examId}`);
    if (!lease || lease.id !== id || lease.staffSessionId !== ctx.staffSessionId) throw new ApiError("CONFLICT", "Live viewing stopped. Start viewing again to continue.", 409);
    return lease;
  }

  /** The console's media state for its lease (LiveKit: connected, and whose video it receives). */
  report(ctx: StaffContext, examId: string, id: unknown, media: { connected: boolean; receiving: string[] }) {
    const lease = this.own(ctx, examId, id);
    const before = lease.media && lease.media.connected === media.connected ? [...lease.media.receiving].sort().join(",") : undefined;
    lease.media = { connected: media.connected, receiving: new Set(media.receiving.filter((sessionId) => lease.ids.has(sessionId))), at: Date.now() };
    if (before !== [...lease.media.receiving].sort().join(",")) this.emit({ examId, sessionIds: [...lease.ids], reason: "coverage" });
    return lease;
  }

  read(ctx: StaffContext, examId: string, id: unknown, after: number, media?: { connected: boolean; receiving: string[] }) {
    this.sweep();
    const lease = this.own(ctx, examId, id);
    if (media) this.report(ctx, examId, id, media);
    lease.until = Date.now() + LEASE_MS;
    const scoped = this.store.examContext(ctx, examId);
    const now = Date.now();
    const pairedEnrollments = new Set([...this.store.devices.values()]
      .filter((device) => device.kind === "phone" && !device.revoked).map((device) => device.enrollmentId));
    const latestSnapshots = new Map<string, { id: string; at: number; received_at: string }>();
    for (const asset of this.store.media.values()) {
      // receivedAt is attached only after the phone upload is decoded, checked and stored.
      // Pairing alone is not proof of phone camera consent or a successful upload.
      const received_at = (asset as typeof asset & { receivedAt?: string }).receivedAt;
      const at = typeof received_at === "string" ? Date.parse(received_at) : NaN;
      if (asset.status !== "verified" || asset.type !== "image/jpeg" || asset.orgId !== ctx.orgId ||
          !lease.ids.has(asset.sessionId) || !Number.isFinite(at) || at <= 0 || at > now) continue;
      if (at > (latestSnapshots.get(asset.sessionId)?.at ?? 0)) {
        latestSnapshots.set(asset.sessionId, { id: asset.id, at, received_at: received_at! });
      }
    }
    const phone = (sessionId: string): PhoneFeed => {
      const base = { cadence_s: PHONE_CADENCE_S, stale_after_s: PHONE_STALE_S };
      const session = this.store.sessions.get(sessionId);
      if (!session || session.examId !== examId || session.orgId !== ctx.orgId || !scoped.permissions.has("session.read")) {
        return { ...base, state: "unavailable", reason: "access_restricted" };
      }
      const policy = this.store.capturePolicy(examId);
      if (!policy.open || !policy.camera || !policy.phoneEvidence) {
        return { ...base, state: "disabled", reason: "phone_evidence_disabled" };
      }
      if (!pairedEnrollments.has(session.enrollmentId)) return { ...base, state: "not_paired" };
      if (!this.allowed(sessionId, "camera")) return { ...base, state: "unavailable", reason: "session_not_capturing" };
      const snapshot = latestSnapshots.get(sessionId);
      if (!snapshot) return { ...base, state: "waiting", reason: "awaiting_phone_consent_or_snapshot" };
      return { ...base, state: now - snapshot.at > PHONE_STALE_S * 1000 ? "stale" : "snapshot",
        at: snapshot.at, received_at: snapshot.received_at,
        url: `/api/v1/media/${encodeURIComponent(snapshot.id)}/thumbnail` };
    };
    return { serverTime: now, items: [...lease.ids].map((sessionId) => {
      const covered = lease.until > now && this.covers(lease, sessionId, now);
      const result = (kind: Kind) => {
        if (!this.allowed(sessionId, kind)) return { state: "unavailable" };
        const frame = this.frames.get(`${sessionId}:${kind}`);
        if (!frame || frame.sequence <= lease.afterSequence || frame.at + (frame.mode === "detail" ? 4200 : FRAME_MS) <= Date.now() ||
            frame.generation !== this.store.sessions.get(sessionId)?.controlGen) return { state: "waiting" };
        return { state: "live", at: frame.at, data: frame.at > after ? frame.data : undefined };
      };
      return { sessionId, covered, screen: result("screen"), camera: result("camera"), phone: phone(sessionId) };
    }) };
  }

  stop(ctx: StaffContext, examId: string, id: unknown) {
    const key = `${ctx.userId}:${examId}`;
    const lease = this.leases.get(key);
    if (!lease || lease.id !== id || lease.staffSessionId !== ctx.staffSessionId) return;
    this.leases.delete(key);
    this.emit({ examId, sessionIds: [...lease.ids], reason: "coverage" });
    this.store.audit.push({ orgId: ctx.orgId, actorId: ctx.userId, action: "live_desk.closed", payload: { examId } });
  }
}

export function installLiveDesk(app: Express, store: Store, live: LiveDesk, staff: (req: Request) => StaffContext) {
  const authorize = (req: Request) => {
    const ctx = staff(req);
    store.require(ctx, "session.live_view");
    const examId = String(req.params.id);
    const exam = store.exams.get(examId);
    if (!exam) throw new ApiError("NOT_FOUND", "Exam unavailable.", 404);
    store.assertOrg(ctx, exam.orgId);
    if (!canWatchExam(store, ctx, examId)) {
      throw new ApiError("AUTH_DENIED", "You need an invigilation assignment for this exam.", 403);
    }
    return { ctx: store.examContext(ctx, examId), examId };
  };
  const path = "/api/v1/exams/:id/live-desk";
  app.post(path, (req, res) => {
    const { ctx, examId } = authorize(req);
    const lease = live.start(ctx, examId, req.body?.sessionIds, req.body?.mode, req.body?.focus, req.body?.frames ?? true);
    // An acknowledgment received after the coverage expired leaves the paper unopened.
    // Renewed coverage completes that first start without sending another device command.
    for (const sessionId of lease.ids) startAssessmentForSession(store, sessionId, live.hasCoverage(sessionId));
    res.status(201).json({ lease: lease.id });
  });
  app.get(path, (req, res) => {
    const { ctx, examId } = authorize(req);
    const after = Number(req.query.after || 0);
    const header = req.get("X-Live-Desk-Media");
    const media = header === undefined ? undefined : parseMediaReport(header);
    if (header !== undefined && !media) throw new ApiError("VALIDATION", "Invalid live desk media report.", 400);
    res.json(live.read(ctx, examId, req.get("X-Live-Desk"), Number.isSafeInteger(after) ? after : 0, media));
  });
  // The console now receives media for more candidates: record it, and open any paper that was
  // waiting for live supervision (a write, unlike the heartbeat above).
  app.post(path + "/media", (req, res) => {
    const { ctx, examId } = authorize(req);
    const media = parseMediaReport(req.body);
    if (!media) throw new ApiError("VALIDATION", "Invalid live desk media report.", 400);
    const lease = live.report(ctx, examId, req.get("X-Live-Desk"), media);
    for (const sessionId of lease.ids) startAssessmentForSession(store, sessionId, live.hasCoverage(sessionId));
    res.status(204).end();
  });
  app.delete(path, (req, res) => {
    const { ctx, examId } = authorize(req);
    live.stop(ctx, examId, req.get("X-Live-Desk"));
    res.status(204).end();
  });
}
