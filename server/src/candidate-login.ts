import { createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import type { AppConfig } from "./config.js";
import { ApiError, enrollmentErasedError, type StaffContext, type Store } from "./store.js";
import { managedFingerprint } from "./desktop.js";
import { readCookie } from "./admission.js";

/**
 * Candidate sign-in with a User ID and a password issued by the institution.
 *
 * - User ID: the candidate's roster ID (`student_external_id`), matched without regard to case and
 *   surrounding spaces. One credential per candidate per organisation, shared by all of their exams.
 * - Password: 8 random Crockford base32 characters (40 bits), shown as `K7QM-3XHP`. Only a salted
 *   scrypt hash is stored; staff see the password once, when it is generated or reset.
 * - Hashing is slow on purpose, so it never runs inside the serialized write queue: the sign-in
 *   password is verified before admission (signInGuard) and the route re-checks, inside its write,
 *   that the credential it verified is still the current one. Passwords for staff generation and
 *   reset are hashed before admission the same way (credentialPrework).
 * - Failed sign-ins are limited per User ID only (SignInThrottle): a whole room signs in from one
 *   address, so there is no per-address limit on this route.
 */

export const PASSWORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PASSWORD_LENGTH = 8;
export const SIGN_IN_FAILED = "The User ID or password is incorrect. Check them on your sign-in slip and try again.";
export const SIGN_IN_PATH = "/api/v1/candidate/sign-in";
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
/** Requests staff may generate in one go (the roster import limit). */
const MAX_BATCH = 1000;
/** A one-time exam-page handoff lives this long. */
export const HANDOFF_TTL_MS = 60_000;

export type CandidateCredential = {
  orgId: string;
  /** Normalized User ID (lower case). */
  userKey: string;
  /** The User ID as it was on the roster when the credential was issued (shown on slips). */
  userId: string;
  /** `scrypt$N$r$p$<salt>$<hash>` (base64url). */
  hash: string;
  createdAt: number; createdBy: string;
  resetAt?: number; resetBy?: string;
};

export const credentialKey = (orgId: string, userKey: string) => `${orgId}|${userKey}`;

export function generatePassword(): string {
  let out = "";
  for (let i = 0; i < PASSWORD_LENGTH; i++) out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

export const formatPassword = (password: string) => password.slice(0, 4) + "-" + password.slice(4);

/** The canonical password from what was typed: case-insensitive, spaces and dashes ignored, O→0, I/L→1. */
export function normalizePassword(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length > 64) return undefined;
  const value = input.replace(/[\s-]+/g, "").toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
  if (value.length !== PASSWORD_LENGTH) return undefined;
  for (const char of value) if (!PASSWORD_ALPHABET.includes(char)) return undefined;
  return value;
}

export function normalizeUserId(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const value = input.trim().replace(/\s+/g, " ").toLowerCase();
  if (!value || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

// --- hashing ---------------------------------------------------------------------------------

/** At most this many scrypt computations at once (libuv pool), so a burst cannot starve the server. */
const HASH_CONCURRENCY = 4;
/** Waiting hash jobs beyond which a sign-in is refused as busy (503) instead of queued. */
const HASH_QUEUE_LIMIT = 2000;
let hashing = 0;
const waiting: { urgent: (() => void)[]; bulk: (() => void)[] } = { urgent: [], bulk: [] };

function slot(urgent: boolean): Promise<void> {
  if (hashing < HASH_CONCURRENCY) { hashing++; return Promise.resolve(); }
  if (waiting.urgent.length + waiting.bulk.length >= HASH_QUEUE_LIMIT) {
    return Promise.reject(Object.assign(new ApiError("OVERLOADED", "The service is busy. Try again in a moment.", 503), { retryAfterS: 2 }));
  }
  // Sign-ins go ahead of staff batches, so printing slips never slows a room signing in.
  return new Promise((resolve) => (urgent ? waiting.urgent : waiting.bulk).push(resolve));
}
function release() {
  const next = waiting.urgent.shift() ?? waiting.bulk.shift();
  if (next) next(); else hashing--;
}
async function derive(password: string, salt: Buffer, params = SCRYPT, urgent = true): Promise<Buffer> {
  await slot(urgent);
  try {
    return await new Promise<Buffer>((resolve, reject) => scrypt(password, salt, params.keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key)));
  } finally { release(); }
}

export async function hashPassword(password: string, urgent = false): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, SCRYPT, urgent);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** Constant-time check of a canonical password against a stored hash; a malformed record never verifies. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  const [kind, n, r, p, saltText, hashText] = parts;
  const params = { N: Number(n), r: Number(r), p: Number(p), keylen: SCRYPT.keylen };
  const salt = Buffer.from(saltText ?? "", "base64url");
  const expected = Buffer.from(hashText ?? "", "base64url");
  const wellFormed = parts.length === 6 && kind === "scrypt" && params.N === SCRYPT.N && params.r === SCRYPT.r && params.p === SCRYPT.p
    && salt.length === 16 && expected.length === SCRYPT.keylen;
  // Always derive (a dummy salt for a bad record), so a malformed or missing record costs the same time.
  const actual = await derive(password || "-", wellFormed ? salt : DUMMY_SALT);
  return wellFormed && !!password && timingSafeEqual(actual, expected);
}
const DUMMY_SALT = Buffer.alloc(16, 7);
/** Verified against when the User ID has no credential, so an unknown ID takes as long as a wrong password. */
const DUMMY_HASH = ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, DUMMY_SALT.toString("base64url"), Buffer.alloc(32).toString("base64url")].join("$");

// --- per-User-ID throttle --------------------------------------------------------------------

/**
 * Failed sign-ins per User ID (never per address). The first FREE failures cost nothing; each
 * later one locks the ID for BASE_MS, doubling up to MAX_MS. While locked, every attempt is
 * refused with 429, the right password too; once the wait is over the right password works. A
 * success forgets the failures. Unknown IDs are throttled the same way, so a lockout says nothing
 * about whether an ID exists. Staff resetting the password clear the lockout. In memory: a
 * restart forgets lockouts, which only ever helps a candidate.
 */
export class SignInThrottle {
  static readonly FREE = 5;
  static readonly BASE_MS = 30_000;
  static readonly MAX_MS = 5 * 60_000;
  /** Failures older than this (with no lock pending) are forgotten. */
  static readonly FORGET_MS = 30 * 60_000;
  private readonly entries = new Map<string, { failures: number; lockedUntil: number; last: number }>();
  constructor(private readonly maxKeys = 50_000) {}

  entry(key: string) { return this.entries.get(key); }

  /** Milliseconds until `key` may try again (0: now). */
  wait(key: string, now = Date.now()) {
    const entry = this.live(key, now);
    return entry ? Math.max(0, entry.lockedUntil - now) : 0;
  }

  lockedUntil(key: string, now = Date.now()): number | undefined {
    const wait = this.wait(key, now);
    return wait > 0 ? now + wait : undefined;
  }

  fail(key: string, now = Date.now()) {
    const entry = this.live(key, now) ?? { failures: 0, lockedUntil: 0, last: now };
    entry.failures++;
    entry.last = now;
    if (entry.failures >= SignInThrottle.FREE) {
      const step = entry.failures - SignInThrottle.FREE;
      entry.lockedUntil = now + Math.min(SignInThrottle.MAX_MS, SignInThrottle.BASE_MS * 2 ** Math.min(step, 16));
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(key: string) { return this.entries.delete(key); }

  private live(key: string, now: number) {
    const entry = this.entries.get(key);
    if (entry && entry.lockedUntil <= now && now - entry.last > SignInThrottle.FORGET_MS) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}

const throttles = new WeakMap<Store, SignInThrottle>();
export function signInThrottle(store: Store) {
  let throttle = throttles.get(store);
  if (!throttle) throttles.set(store, throttle = new SignInThrottle());
  return throttle;
}

// --- before the write queue ------------------------------------------------------------------

export type VerifiedSignIn = { userKey: string; verified: { key: string; hash: string }[] };
declare global {
  namespace Express {
    interface Request {
      /** Set by signInGuard once the password matched (before queue admission). */
      candidateSignIn?: VerifiedSignIn;
      /** Passwords hashed before queue admission for a staff generate or reset request. */
      preparedCredentials?: { password: string; hash: string }[];
    }
  }
}

function answer(res: import("express").Response, status: number, code: string, error: string, retryAfterS?: number) {
  if (retryAfterS !== undefined) res.setHeader("Retry-After", String(retryAfterS));
  res.status(status).json({ code, error });
}

/** Verify a sign-in's password outside the write queue, with the per-User-ID throttle. */
export function signInGuard(store: Store): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      const body = (req.body ?? {}) as { user_id?: unknown; password?: unknown };
      const userKey = normalizeUserId(body.user_id);
      if (!userKey) return answer(res, 400, "VALIDATION", "Enter your User ID.");
      const throttle = signInThrottle(store);
      const wait = throttle.wait(userKey);
      if (wait > 0) {
        const seconds = Math.ceil(wait / 1000);
        return answer(res, 429, "QUOTA", `Too many attempts for this User ID. Wait ${seconds < 60 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`}, then try again.`, seconds);
      }
      const password = normalizePassword(body.password);
      const candidates = [...store.candidateCredentials.entries()].filter(([, row]) => row.userKey === userKey);
      const verified: VerifiedSignIn["verified"] = [];
      if (!candidates.length) await verifyPassword(password ?? "", DUMMY_HASH);
      for (const [key, row] of candidates) {
        if (await verifyPassword(password ?? "", row.hash) && password) verified.push({ key, hash: row.hash });
      }
      if (!verified.length) {
        throttle.fail(userKey);
        return answer(res, 401, "AUTH_DENIED", SIGN_IN_FAILED);
      }
      throttle.clear(userKey);
      req.candidateSignIn = { userKey, verified };
      next();
    })().catch((error) => {
      const retry = (error as { retryAfterS?: number }).retryAfterS;
      if (error instanceof ApiError) answer(res, error.status, error.code, error.message, retry);
      else next(error);
    });
  };
}

const GENERATE = /^\/api\/v1\/exams\/([^/]+)\/candidate-credentials$/;
const RESET = /^\/api\/v1\/exams\/([^/]+)\/candidate-credentials\/([^/]+)\/reset$/;

/** How many passwords a generate or reset request will need, from the current roster (an upper bound). */
function wanted(store: Store, path: string, body: unknown): number {
  if (RESET.test(path)) return 1;
  const examId = GENERATE.exec(path)?.[1];
  const ids = (body as { enrollment_ids?: unknown } | undefined)?.enrollment_ids;
  if (Array.isArray(ids)) return Math.min(ids.length, MAX_BATCH);
  let count = 0;
  for (const enrollment of store.enrollments.values()) {
    if (enrollment.examId !== examId || enrollment.erasedAt !== undefined) continue;
    const key = normalizeUserId(enrollment.studentExternalId);
    if (key && !store.candidateCredentials.has(credentialKey(enrollment.orgId, key))) count++;
  }
  return Math.min(count, MAX_BATCH);
}

/**
 * Hash new passwords for a staff generate or reset request before it enters the write queue. Only
 * a signed-in staff member with a valid CSRF token gets this work done; the route still checks
 * permissions and takes the passwords it needs inside its write.
 */
export function credentialPrework(store: Store): RequestHandler {
  return (req, res, next) => {
    if (req.method !== "POST" || (!GENERATE.test(req.path) && !RESET.test(req.path))) return next();
    const raw = readCookie(req, "pp_session");
    const ctx = raw ? store.lookupStaff(raw) : null;
    if (!ctx || req.headers["x-csrf-token"] !== ctx.csrf || !ctx.permissions.has("roster.import")) return next();
    const count = wanted(store, req.path, req.body);
    void Promise.all(Array.from({ length: count }, async () => {
      const password = generatePassword();
      return { password, hash: await hashPassword(password) };
    })).then((prepared) => { req.preparedCredentials = prepared; next(); }).catch((error) => {
      if (error instanceof ApiError) answer(res, error.status, error.code, error.message, (error as { retryAfterS?: number }).retryAfterS);
      else next(error);
    });
  };
}

// --- routes ----------------------------------------------------------------------------------

const UUID = /^[a-f0-9-]{36}$/;
const CLOSED = new Set(["ENDED", "BLOCKED"]);
const handoffDigest = (store: Store, raw: string) => createHmac("sha256", store.pepper).update("candidate-handoff:" + raw).digest("hex");

type Enrollment = Store["enrollments"] extends Map<string, infer T> ? T : never;

/** The enrollments a verified sign-in may open: same organisation and User ID, exam open, not ended or erased. */
function openEnrollments(store: Store, signIn: VerifiedSignIn): Enrollment[] {
  const orgs = new Set(signIn.verified.map((v) => store.candidateCredentials.get(v.key)?.orgId));
  return [...store.enrollments.values()].filter((e) => {
    if (!orgs.has(e.orgId) || e.erasedAt !== undefined || normalizeUserId(e.studentExternalId) !== signIn.userKey) return false;
    if (store.exams.get(e.examId)?.status !== "OPEN") return false;
    const session = [...store.sessions.values()].find((s) => s.enrollmentId === e.id);
    return !(session && (session.desired === "ENDED" || session.observed === "ENDED"));
  });
}

export function installCandidateLogin(app: Express, store: Store, cfg: AppConfig, staffFrom: (req: Request) => StaffContext) {
  app.post(SIGN_IN_PATH, (req, res) => {
    const signIn = req.candidateSignIn;
    // The verified credential must still be the current one (a reset in between wins).
    if (!signIn || !signIn.verified.some((v) => store.candidateCredentials.get(v.key)?.hash === v.hash)) {
      throw new ApiError("AUTH_DENIED", SIGN_IN_FAILED, 401);
    }
    signIn.verified = signIn.verified.filter((v) => store.candidateCredentials.get(v.key)?.hash === v.hash);
    const open = openEnrollments(store, signIn);
    const examId = req.body?.exam_id;
    if (examId !== undefined && typeof examId !== "string") throw new ApiError("VALIDATION", "exam_id must be a string", 400);
    const chosen = examId ? open.filter((e) => e.examId === examId) : open;
    if (!chosen.length) {
      throw new ApiError("NO_OPEN_EXAM", examId ? "That exam isn't open for you. Choose another exam or ask your invigilator."
        : "There is no exam open for you right now. Check the time of your exam, or ask your invigilator.", 409);
    }
    const examView = (e: Enrollment) => { const exam = store.exams.get(e.examId)!; return { exam_id: exam.id, title: exam.title, code: exam.code }; };
    if (chosen.length > 1) {
      res.json({ choose_exam: chosen.map(examView).sort((a, b) => a.title.localeCompare(b.title)) });
      return;
    }
    const enrollment = chosen[0];
    const fingerprint = managedFingerprint(cfg, req);
    // The laptop's saved credential for this exam, if it still works: keep it, so the exam stays bound to it.
    const saved = Array.isArray(req.body?.devices) ? (req.body.devices as unknown[]).slice(0, 5) : [];
    const session = [...store.sessions.values()].find((s) => s.enrollmentId === enrollment.id);
    const exam = { id: enrollment.examId, title: store.exams.get(enrollment.examId)!.title, code: store.exams.get(enrollment.examId)!.code };
    for (const item of saved) {
      const c = item as { session_id?: unknown; device_credential_id?: unknown; refresh_token?: unknown };
      if (!session || c.session_id !== session.id || typeof c.device_credential_id !== "string" || typeof c.refresh_token !== "string") continue;
      if (!store.authenticateDevice(session.id, c.device_credential_id, c.refresh_token, "laptop")) continue;
      const device = store.devices.get(c.device_credential_id)!;
      if (fingerprint && device.managedFingerprint !== fingerprint) continue;
      device.signIn = true;
      res.json({ exam, session_id: session.id, device_credential_id: device.id, reused: true });
      return;
    }
    const credentials = store.enrollLaptop(enrollment.id);
    const device = store.devices.get(credentials.device_credential_id)!;
    device.signIn = true;
    if (fingerprint) device.managedFingerprint = fingerprint;
    res.json({ exam, ...credentials, reused: false });
  });

  app.post("/api/v1/desktop/:id/candidate-handoff", (req, res) => {
    const sessionId = String(req.params.id);
    const credential = req.get("X-Device-Credential-Id");
    const secret = /^Bearer ([^\s]{1,256})$/.exec(req.get("Authorization") || "")?.[1];
    if (!credential || !secret || !store.authenticateDevice(sessionId, credential, secret, "laptop")) {
      throw new ApiError("AUTH_DENIED", "This desktop enrollment could not be verified.", 401);
    }
    const device = store.devices.get(credential)!;
    const fingerprint = managedFingerprint(cfg, req);
    if (fingerprint && device.managedFingerprint !== fingerprint) {
      throw new ApiError("DESKTOP_REQUIRED", "This enrollment belongs to a different managed computer.", 403);
    }
    if (device.signIn !== true) {
      throw new ApiError("SIGN_IN_REQUIRED", "This laptop was connected with a laptop token. Enter your candidate code on the exam page, or sign in with your User ID and password.", 403);
    }
    const session = store.sessions.get(sessionId)!;
    if (store.enrollments.get(session.enrollmentId)?.erasedAt !== undefined) throw enrollmentErasedError();
    if (CLOSED.has(session.desired) || CLOSED.has(session.observed)) {
      throw new ApiError("DESKTOP_REQUIRED", "This exam session is closed. Contact your invigilator.", 403);
    }
    if (store.exams.get(session.examId)?.status !== "OPEN" || !store.assessments.has(session.examId)) {
      throw new ApiError("CONFLICT", "This exam has no exam page open right now.", 409);
    }
    const raw = randomBytes(32).toString("hex");
    const now = Date.now();
    const row = store.candidateAccess.get(session.enrollmentId) ?? { codeHash: "", codeExpires: 0 };
    row.handoffHash = handoffDigest(store, raw);
    row.handoffExpires = now + HANDOFF_TTL_MS;
    row.handoffDevice = device.id;
    store.candidateAccess.set(session.enrollmentId, row);
    res.status(201).json({ handoff: raw, expires_at: new Date(row.handoffExpires).toISOString() });
  });

  function rosterExam(req: Request) {
    const ctx = staffFrom(req);
    store.require(ctx, "roster.import");
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "Exam not found", 404);
    store.assertOrg(ctx, exam.orgId);
    store.requireOnExam(ctx, "roster.import", exam.id);
    if (exam.status === "CLOSED") throw new ApiError("CONFLICT", "This exam is closed.", 409);
    return { ctx, exam };
  }
  const take = (req: Request) => {
    const next = req.preparedCredentials?.shift();
    if (!next) throw new ApiError("CONFLICT", "The roster changed while the passwords were prepared. Try again.", 409);
    return next;
  };

  app.post("/api/v1/exams/:id/candidate-credentials", (req, res) => {
    const { ctx, exam } = rosterExam(req);
    const requested = req.body?.enrollment_ids;
    if (requested !== undefined && (!Array.isArray(requested) || requested.length > MAX_BATCH || requested.some((id) => typeof id !== "string" || !UUID.test(id)))) {
      throw new ApiError("VALIDATION", `enrollment_ids must list up to ${MAX_BATCH} candidates`, 400);
    }
    const wantedIds = requested ? new Set(requested as string[]) : undefined;
    const roster = [...store.enrollments.values()].filter((e) => e.examId === exam.id && (!wantedIds || wantedIds.has(e.id)));
    if (wantedIds && roster.length !== wantedIds.size) throw new ApiError("NOT_FOUND", "Candidate not found for this exam", 404);
    const items: { enrollment_id: string; user_id: string; display_name: string; password: string }[] = [];
    const skipped: { enrollment_id: string; reason: "has_credential" | "erased" | "invalid_user_id" }[] = [];
    const now = Date.now();
    for (const enrollment of roster) {
      if (enrollment.erasedAt !== undefined) { skipped.push({ enrollment_id: enrollment.id, reason: "erased" }); continue; }
      const userKey = normalizeUserId(enrollment.studentExternalId);
      if (!userKey) { skipped.push({ enrollment_id: enrollment.id, reason: "invalid_user_id" }); continue; }
      const key = credentialKey(exam.orgId, userKey);
      if (store.candidateCredentials.has(key)) { skipped.push({ enrollment_id: enrollment.id, reason: "has_credential" }); continue; }
      if (items.length >= MAX_BATCH) break;
      const { password, hash } = take(req);
      store.candidateCredentials.set(key, { orgId: exam.orgId, userKey, userId: enrollment.studentExternalId, hash, createdAt: now, createdBy: ctx.userId });
      items.push({ enrollment_id: enrollment.id, user_id: enrollment.studentExternalId, display_name: enrollment.displayName, password: formatPassword(password) });
    }
    if (items.length) {
      store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "candidate_credential.generated",
        payload: { exam_id: exam.id, count: items.length, enrollment_ids: items.map((item) => item.enrollment_id) } });
    }
    res.status(201).json({ exam: { id: exam.id, title: exam.title, code: exam.code }, items, skipped });
  });

  app.post("/api/v1/exams/:id/candidate-credentials/:enrollmentId/reset", (req, res) => {
    const { ctx, exam } = rosterExam(req);
    const enrollment = store.enrollments.get(String(req.params.enrollmentId));
    if (!enrollment || enrollment.examId !== exam.id) throw new ApiError("NOT_FOUND", "Candidate not found for this exam", 404);
    if (enrollment.erasedAt !== undefined) throw enrollmentErasedError();
    const userKey = normalizeUserId(enrollment.studentExternalId);
    if (!userKey) throw new ApiError("VALIDATION", "This candidate's ID can't be used as a User ID.", 400);
    const key = credentialKey(exam.orgId, userKey);
    const { password, hash } = take(req);
    const now = Date.now();
    const existing = store.candidateCredentials.get(key);
    store.candidateCredentials.set(key, existing
      ? { ...existing, hash, resetAt: now, resetBy: ctx.userId }
      : { orgId: exam.orgId, userKey, userId: enrollment.studentExternalId, hash, createdAt: now, createdBy: ctx.userId });
    // In memory, outside the rollback: clearing a lockout early is harmless even if this write fails.
    const lockoutCleared = signInThrottle(store).clear(userKey);
    store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: existing ? "candidate_credential.reset" : "candidate_credential.generated",
      payload: { exam_id: exam.id, enrollment_id: enrollment.id, ...(existing ? { lockout_cleared: lockoutCleared } : { count: 1, enrollment_ids: [enrollment.id] }) } });
    res.status(201).json({ exam: { id: exam.id, title: exam.title, code: exam.code }, enrollment_id: enrollment.id,
      user_id: existing?.userId ?? enrollment.studentExternalId, display_name: enrollment.displayName, password: formatPassword(password) });
  });
}

/** Roster view of a candidate's sign-in: whether a credential exists and any current lockout. Never the hash. */
export function signInStatus(store: Store, enrollment: { orgId: string; studentExternalId: string; erasedAt?: number }) {
  const userKey = normalizeUserId(enrollment.studentExternalId);
  const row = userKey && enrollment.erasedAt === undefined ? store.candidateCredentials.get(credentialKey(enrollment.orgId, userKey)) : undefined;
  const locked = userKey && row ? signInThrottle(store).lockedUntil(userKey) : undefined;
  return { issued: !!row, issued_at: row ? new Date(row.resetAt ?? row.createdAt).toISOString() : null,
    locked_until: locked ? new Date(locked).toISOString() : null };
}

/** Redeem a one-time handoff on the exam page (candidate/join): true when it was valid for this laptop, and consumes it. */
export function redeemHandoff(store: Store, row: { handoffHash?: string; handoffExpires?: number; handoffDevice?: string } | undefined, raw: string, deviceId: string) {
  if (!row?.handoffHash || !/^[a-f0-9]{64}$/.test(raw)) return false;
  const supplied = Buffer.from(handoffDigest(store, raw));
  const expected = Buffer.from(row.handoffHash);
  const valid = supplied.length === expected.length && timingSafeEqual(supplied, expected)
    && (row.handoffExpires ?? 0) > Date.now() && row.handoffDevice === deviceId;
  if (!valid) return false;
  delete row.handoffHash; delete row.handoffExpires; delete row.handoffDevice;
  return true;
}

/** Erasure (privacy.ts): drop the candidate's organisation credential and any failure record. Returns how many rows went. */
export function eraseCredential(store: Store, orgId: string, studentExternalId: string) {
  const userKey = normalizeUserId(studentExternalId);
  if (!userKey) return 0;
  signInThrottle(store).clear(userKey);
  return store.candidateCredentials.delete(credentialKey(orgId, userKey)) ? 1 : 0;
}
