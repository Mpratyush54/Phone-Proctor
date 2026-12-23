import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { asKeyring, KEY_ID, type Keyring } from "./keyring.js";
import { mkdir, readdir, readFile, rename, writeFile, stat, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { Request, Express } from "express";
import { ApiError, type Store } from "./store.js";
import type { AppConfig } from "./config.js";
import { mutationContext } from "./db/context.js";
import { createLogger } from "./log.js";
import { consentGranted, requireConsent } from "./consent-gate.js";
import { phoneSensorsEnabled } from "./signals.js";

const MAX_BYTES = 300_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Keyed evidence file: magic, key-id length, key id, then iv | tag | ciphertext. */
const MAGIC = Buffer.from("PPE2");
const MAX_HEADER = MAGIC.length + 1 + 32;

export class EvidenceStorage {
  private keys: Keyring;
  constructor(private directory: string, secret: Keyring | string) {
    if (!path.isAbsolute(directory)) throw new Error("EVIDENCE_DIR must be an absolute private directory");
    this.keys = asKeyring(secret);
  }
  private file(id: string): string {
    if (!UUID.test(id)) throw new ApiError("VALIDATION", "invalid asset identifier", 400);
    return path.join(this.directory, id + ".bin");
  }
  private seal(id: string, blob: Buffer): Buffer {
    const { id: keyId, key } = this.keys.current("evidence");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(id + ":" + keyId));
    const encrypted = Buffer.concat([cipher.update(blob), cipher.final()]);
    return Buffer.concat([MAGIC, Buffer.from([keyId.length]), Buffer.from(keyId), iv, cipher.getAuthTag(), encrypted]);
  }
  private async write(id: string, body: Buffer): Promise<void> {
    const temporary = this.file(id) + "." + randomBytes(6).toString("hex") + ".tmp";
    try {
      await writeFile(temporary, body, { flag: "wx", mode: 0o600, flush: true });
      await rename(temporary, this.file(id));
    } finally { await unlink(temporary).catch(() => undefined); }
  }
  async put(id: string, blob: Buffer): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const volume = await statfs(this.directory, { bigint: true });
    if (volume.bavail * volume.bsize < 128n * 1024n * 1024n + BigInt(blob.length)) {
      throw new ApiError("QUOTA", "evidence volume is below its free space reserve", 507);
    }
    await this.write(id, this.seal(id, blob));
    mutationContext.getStore()?.rollback.push(() => unlink(this.file(id)));
  }
  /**
   * Decrypt; legacy files (no key id) are re-sealed with the current key after a successful read.
   * `maxBytes` bounds what is read: stills are at most 300 KB; clips (clips.ts) pass their own cap.
   */
  async get(id: string, maxBytes = MAX_BYTES): Promise<Buffer> {
    const file = this.file(id);
    if ((await stat(file)).size > maxBytes + 28 + MAX_HEADER) throw new Error("oversized evidence object");
    const encrypted = await readFile(file);
    const opened = this.open(id, encrypted);
    if (opened.legacy) await this.write(id, this.seal(id, opened.blob)).catch(() => undefined);
    return opened.blob;
  }
  /** Which key sealed an evidence file (undefined for the legacy format). */
  async keyId(id: string): Promise<string | undefined> {
    const encrypted = await readFile(this.file(id));
    return encrypted.subarray(0, 4).equals(MAGIC) ? encrypted.subarray(5, 5 + encrypted[4]).toString() : undefined;
  }
  /** Delete one evidence file (retention, erasure). True when a file was removed; a missing file is not an error. */
  async delete(id: string): Promise<boolean> {
    try { await unlink(this.file(id)); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  /** Files in the evidence directory (evidence and abandoned temporary writes), for the orphan sweep. */
  async list(): Promise<{ name: string; id: string; temporary: boolean; mtimeMs: number }[]> {
    let names: string[];
    try { names = await readdir(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const out: { name: string; id: string; temporary: boolean; mtimeMs: number }[] = [];
    for (const name of names) {
      const match = /^([0-9a-f-]{36})\.bin(\.[0-9a-f]{12}\.tmp)?$/i.exec(name);
      if (!match || !UUID.test(match[1])) continue;
      const info = await stat(path.join(this.directory, name)).catch(() => undefined);
      if (info?.isFile()) out.push({ name, id: match[1], temporary: !!match[2], mtimeMs: info.mtimeMs });
    }
    return out;
  }
  /** Remove a listed file by name (only names `list` returns). */
  async deleteListed(name: string): Promise<void> {
    if (!/^[0-9a-f-]{36}\.bin(\.[0-9a-f]{12}\.tmp)?$/i.test(name)) throw new ApiError("VALIDATION", "invalid evidence file name", 400);
    await unlink(path.join(this.directory, name)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
  private open(id: string, encrypted: Buffer): { blob: Buffer; legacy: boolean } {
    const decrypt = (key: Buffer, body: Buffer, aad: string) => {
      if (body.length < 29) throw new Error("truncated evidence object");
      const decipher = createDecipheriv("aes-256-gcm", key, body.subarray(0, 12));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(body.subarray(12, 28));
      return Buffer.concat([decipher.update(body.subarray(28)), decipher.final()]);
    };
    if (encrypted.length > 5 && encrypted.subarray(0, 4).equals(MAGIC)) {
      const keyId = encrypted.subarray(5, 5 + encrypted[4]).toString();
      const key = KEY_ID.test(keyId) ? this.keys.find("evidence", keyId) : undefined;
      if (key) return { blob: decrypt(key, encrypted.subarray(5 + encrypted[4]), id + ":" + keyId), legacy: false };
      // A legacy file whose random IV happens to begin with the magic falls through.
    }
    let failure: unknown = new Error("evidence key is not configured");
    for (const key of this.keys.legacy("evidence")) {
      try { return { blob: decrypt(key, encrypted, id), legacy: true }; } catch (error) { failure = error; }
    }
    throw failure;
  }
}

/** Size-capped LRU of generated thumbnails (bytes are already integrity-checked). */
export class ThumbnailCache {
  private entries = new Map<string, Buffer>();
  private bytes = 0;
  constructor(private maxBytes = 16 * 1024 * 1024, private maxEntries = 512) {}
  get(id: string): Buffer | undefined {
    const hit = this.entries.get(id);
    if (hit) { this.entries.delete(id); this.entries.set(id, hit); }
    return hit;
  }
  set(id: string, blob: Buffer) {
    if (blob.length > this.maxBytes) return;
    this.delete(id);
    this.entries.set(id, blob);
    this.bytes += blob.length;
    for (const [key, value] of this.entries) {
      if (this.bytes <= this.maxBytes && this.entries.size <= this.maxEntries) break;
      this.entries.delete(key);
      this.bytes -= value.length;
    }
  }
  delete(id: string) {
    const old = this.entries.get(id);
    if (old) { this.entries.delete(id); this.bytes -= old.length; }
  }
  get size() { return this.entries.size; }
  get totalBytes() { return this.bytes; }
}

/**
 * Evidence storage accounting: per-organisation quota with a global upper bound.
 * Running counters avoid scanning every asset per upload; an exact recount runs
 * only when a limit would be crossed (counters may over-count after rollbacks).
 */
export class EvidenceQuota {
  private byOrg?: Map<string, number>;
  private total = 0;
  private warned = new Set<string>();
  constructor(private store: Store, public perOrg: number, public global: number,
    private warn: (detail: { orgId: string; used: number; quota: number }) => void = () => undefined) {}
  private recount() {
    this.byOrg = new Map();
    this.total = 0;
    for (const asset of this.store.media.values()) {
      const size = asset.bytes + 28;
      this.byOrg.set(asset.orgId, (this.byOrg.get(asset.orgId) || 0) + size);
      this.total += size;
    }
  }
  used(orgId: string) {
    if (!this.byOrg) this.recount();
    return this.byOrg!.get(orgId) || 0;
  }
  /** Throws QUOTA when storing `bytes` more would exceed the organisation or global limit. */
  check(orgId: string, bytes: number) {
    const size = bytes + 28;
    if (!this.byOrg) this.recount();
    if (this.used(orgId) + size > this.perOrg || this.total + size > this.global) {
      this.recount();
      if (this.used(orgId) + size > this.perOrg) throw new ApiError("QUOTA", "evidence storage quota reached for this organisation", 507);
      if (this.total + size > this.global) throw new ApiError("QUOTA", "evidence storage quota reached", 507);
    }
  }
  add(orgId: string, bytes: number) {
    if (!this.byOrg) this.recount();
    const used = this.used(orgId) + bytes + 28;
    this.byOrg!.set(orgId, used);
    this.total += bytes + 28;
    if (used >= this.perOrg * 0.8) {
      if (!this.warned.has(orgId)) { this.warned.add(orgId); this.warn({ orgId, used, quota: this.perOrg }); }
    } else this.warned.delete(orgId);
  }
}

export async function validateSnapshot(body: unknown, maxBytes = MAX_BYTES): Promise<{ blob: Buffer; hash: string }> {
  const value = body as { content_type?: unknown; data_base64?: unknown; sha256?: unknown } | undefined;
  if (!value || value.content_type !== "image/jpeg" || typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256)
    || typeof value.data_base64 !== "string" || !value.data_base64.length || value.data_base64.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data_base64)) throw new ApiError("VALIDATION", "a JPEG snapshot, base64 data and SHA-256 digest are required", 400);
  if (value.data_base64.length > Math.ceil(maxBytes / 3) * 4) throw new ApiError("VALIDATION", `snapshot exceeds ${Math.round(maxBytes / 1000)} KB`, 413);
  const blob = Buffer.from(value.data_base64, "base64");
  if (!blob.length || blob.length > maxBytes || blob.toString("base64") !== value.data_base64) throw new ApiError("VALIDATION", "invalid snapshot encoding", 400);
  const hash = createHash("sha256").update(blob).digest("hex");
  if (hash !== value.sha256) throw new ApiError("HASH_MISMATCH", "snapshot digest does not match its bytes", 400);
  try {
    const image = sharp(blob, { limitInputPixels: 8_000_000, failOn: "warning" });
    const metadata = await image.metadata();
    if (metadata.format !== "jpeg" || !metadata.width || !metadata.height || metadata.pages && metadata.pages > 1) throw new Error("not a single JPEG");
    // Force decoding before evidence can be marked verified.
    await image.resize({ width: 32, height: 32, fit: "inside" }).raw().toBuffer();
  } catch { throw new ApiError("VALIDATION", "snapshot is not a decodable JPEG of at most 8 megapixels", 400); }
  return { blob, hash };
}

/** The evidence storage, quota and thumbnail cache of one store, shared by every route that stores stills. */
export type EvidenceServices = { storage?: EvidenceStorage; quotas: EvidenceQuota; thumbnails: ThumbnailCache };
const services = new WeakMap<Store, EvidenceServices>();

export function evidenceServices(cfg: AppConfig, store: Store): EvidenceServices {
  const existing = services.get(store);
  if (existing) return existing;
  const directory = process.env.EVIDENCE_DIR;
  const storage = directory ? new EvidenceStorage(directory, store.keyring) : undefined;
  const quota = Number(process.env.EVIDENCE_QUOTA_BYTES || 2 * 1024 ** 3);
  if (!Number.isSafeInteger(quota) || quota < MAX_BYTES) throw new Error("EVIDENCE_QUOTA_BYTES must be an integer at least 300000");
  const perOrgQuota = Number(process.env.EVIDENCE_QUOTA_BYTES_PER_ORG || quota);
  if (!Number.isSafeInteger(perOrgQuota) || perOrgQuota < MAX_BYTES) throw new Error("EVIDENCE_QUOTA_BYTES_PER_ORG must be an integer at least 300000");
  const log = createLogger("evidence", cfg.LOG_LEVEL);
  const quotas = new EvidenceQuota(store, Math.min(perOrgQuota, quota), quota, (detail) =>
    log.warn({ ...detail, metric: "phoneproctor_evidence_quota_warning" }, "organisation evidence storage above 80% of quota"));
  const created = { storage, quotas, thumbnails: new ThumbnailCache() };
  services.set(store, created);
  return created;
}

/**
 * A JPEG still sent as bare base64 (pre-exam checks): at most 300 KB, canonical base64, one
 * decodable frame of at most 8 megapixels. Returns the bytes and their SHA-256 digest.
 */
export async function validateStill(data: string): Promise<{ blob: Buffer; hash: string }> {
  const blob = Buffer.from(data, "base64");
  return validateSnapshot({ content_type: "image/jpeg", data_base64: data, sha256: createHash("sha256").update(blob).digest("hex") });
}

export function installPhoneEvidence(app: Express, cfg: AppConfig, store: Store): void {
  // A fresh app (tests, restarts) re-reads EVIDENCE_DIR and the quotas.
  services.delete(store);
  const { storage, quotas, thumbnails } = evidenceServices(cfg, store);
  const uploaded = new Map<string, number>();
  function phone(req: Request) {
    const secret = /^Bearer (\S+)$/.exec(String(req.headers.authorization))?.[1];
    const id = req.headers["x-device-credential-id"];
    if (!secret || typeof id !== "string") throw new ApiError("AUTH_DENIED", "phone authentication required", 401);
    const sessionId = req.params.id;
    if (typeof sessionId !== "string") throw new ApiError("VALIDATION", "invalid session identifier", 400);
    if (!store.authenticateDevice(sessionId, id, secret, "phone")) throw new ApiError("AUTH_DENIED", "invalid phone credential", 401);
    const session = store.sessions.get(sessionId)!;
    return { id, session };
  }
  app.get("/api/v1/sessions/:id/phone-status", (req, res, next) => {
    try {
      const { id, session } = phone(req);
      store.notePhoneSeen(session.id, id);
      const policy = store.capturePolicy(session.examId);
      const enabled = policy.open && policy.camera && policy.phoneEvidence;
      const deviceReady = session.connectivity === "online" && store.agentCapabilities.get(session.id)?.allowed.includes("camera") === true;
      // What the server will accept from this phone, from the candidate's latest answers (#123).
      const consent = { snapshot: consentGranted(store, session.id, "phone", "snapshot"), live_video: consentGranted(store, session.id, "phone", "live_video"),
        sensors: consentGranted(store, session.id, "phone", "sensors") };
      const enrollment = store.enrollments.get(session.enrollmentId);
      const guardianMissing = !!enrollment?.minor && !enrollment.guardianConsentRef;
      res.json({ desired: session.desired, observed: session.observed, camera_enabled: enabled,
        laptop_ready: deviceReady, storage_configured: !!storage, consent, guardian_consent_required: guardianMissing,
        // Phone lockdown mode: send sensor telemetry (POST phone-sensors) while this is true.
        sensors_enabled: phoneSensorsEnabled(store, session),
        may_capture: !!storage && enabled && deviceReady && consent.snapshot && !guardianMissing && session.desired === "IN_EXAM" && session.observed === "IN_EXAM" });
    } catch (error) { next(error); }
  });
  // Contract (Android app): POST with Authorization: Bearer <refresh_token> and
  // X-Device-Credential-Id. Revokes that phone credential, records PHONE_UNPAIRED, 204.
  app.post("/api/v1/sessions/:id/phone-unpair", (req, res, next) => {
    try {
      const { id, session } = phone(req);
      store.unpairPhone(session.id, id);
      res.status(204).end();
    } catch (error) { next(error); }
  });
  app.post("/api/v1/sessions/:id/phone-snapshots", async (req, res, next) => {
    try {
      const { id, session } = phone(req);
      const policy = store.capturePolicy(session.examId);
      if (session.connectivity !== "online" || session.desired !== "IN_EXAM" || session.observed !== "IN_EXAM"
        || !store.agentCapabilities.get(session.id)?.allowed.includes("camera") || !policy.open || !policy.camera || !policy.phoneEvidence) {
        throw new ApiError("CONFLICT", "camera capture requires an active exam and enabled camera policy", 409);
      }
      store.requireGuardianConsent(session.enrollmentId);
      requireConsent(store, session.id, "phone", "snapshot");
      if (!storage) throw new ApiError("UNAVAILABLE", "private evidence storage is not configured", 503);
      const now = Date.now();
      for (const [device, timestamp] of uploaded) if (now - timestamp > 60_000) uploaded.delete(device);
      if (now - (uploaded.get(id) || 0) < 3000) throw new ApiError("QUOTA", "send at most one snapshot every three seconds", 429);
      const { blob, hash } = await validateSnapshot(req.body);
      quotas.check(session.orgId, blob.length);
      const receipt = store.presignUpload(session.id, "image/jpeg", blob.length, hash, "snapshot");
      try { await storage.put(receipt.asset_id, blob); }
      catch (error) {
        store.media.delete(receipt.asset_id);
        if (error instanceof ApiError) throw error;
        throw new ApiError("UNAVAILABLE", "snapshot storage is unavailable; retry later", 503);
      }
      const asset = store.verifyMedia(receipt.asset_id, true, hash, true);
      quotas.add(session.orgId, blob.length);
      const receivedAt = new Date(now).toISOString();
      (asset as typeof asset & { receivedAt?: string }).receivedAt = receivedAt;
      uploaded.set(id, now);
      store.audit.push({ orgId: session.orgId, action: "phone.snapshot", payload: { session_id: session.id, asset_id: asset.id } });
      store.appendStream(session.examId, { op: "upsert", session_id: session.id, patch: { thumbnail_available: true } });
      res.status(201).json({ asset_id: asset.id, stored: true, received_at: receivedAt });
    } catch (error) { next(error); }
  });
  app.get(["/api/v1/media/:id/content", "/api/v1/media/:id/thumbnail"], async (req, res, next) => {
    try {
      const assetId = req.params.id;
      if (typeof assetId !== "string") throw new ApiError("VALIDATION", "invalid asset identifier", 400);
      const asset = store.media.get(assetId);
      if (!asset || asset.status !== "verified") throw new ApiError("NOT_FOUND", "verified evidence unavailable", 404);
      const thumbnail = req.path.endsWith("/thumbnail");
      const permission = thumbnail ? "session.read" : "media.read";
      store.require(req.staff!, permission);
      store.assertOrg(req.staff!, asset.orgId);
      const examId = store.sessions.get(asset.sessionId)?.examId;
      if (!examId) throw new ApiError("NOT_FOUND", "verified evidence unavailable", 404);
      store.requireOnExam(req.staff!, permission, examId);
      // Stills only: clips play through /api/v1/media/:id/clip (clips.ts).
      if (asset.type !== "image/jpeg") throw new ApiError("NOT_FOUND", "verified evidence unavailable", 404);
      if (!storage) throw new ApiError("UNAVAILABLE", "private evidence storage is not configured", 503);
      let blob: Buffer | undefined = thumbnail ? thumbnails.get(asset.id) : undefined;
      if (!blob) {
        try { blob = await storage.get(asset.id); }
        catch { throw new ApiError("UNAVAILABLE", "evidence could not be read or its integrity could not be verified", 503); }
        if (createHash("sha256").update(blob).digest("hex") !== asset.sha256) throw new ApiError("UNAVAILABLE", "evidence digest mismatch", 503);
        if (thumbnail) {
          blob = await sharp(blob, { limitInputPixels: 8_000_000 }).resize({ width: 320, height: 320, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 65 }).toBuffer();
          thumbnails.set(asset.id, blob);
        }
      }
      // Thumbnails are served on the read path: the row waits for the next durable transaction.
      store.auditAccess({ orgId: req.staff!.orgId, actorId: req.staff!.userId, action: thumbnail ? "evidence.thumbnail" : "evidence.view",
        payload: { asset_id: asset.id, session_id: asset.sessionId, exam_id: examId } });
      res.setHeader("Content-Disposition", `inline; filename="${asset.id}.jpg"`);
      res.type("image/jpeg").send(blob);
    } catch (error) { next(error); }
  });
}
