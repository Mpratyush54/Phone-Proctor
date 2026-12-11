import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { insertConsentRecord } from "./db/privacy.js";
import { enqueuePersist } from "./db/persist.js";
import { stopWithdrawnClips } from "./clips.js";
import { consentChanged } from "./consent-gate.js";
import { reconcileGrants } from "./media-revoke.js";
import { dropWithdrawnBaselines } from "./worker-baselines.js";
import { noteConsentChange } from "./signals.js";
import { ApiError, type Store } from "./store.js";

/**
 * Candidate consent records (#104). Notice texts live in versioned files
 * (server/consent/notices.v<N>.json). A device shows a notice, then reports the notice id, the
 * SHA-256 of the exact text it displayed and the answer; the server keeps an append-only record.
 *
 * Versions (#107). A changed text gets a new notice id in a new file; earlier files stay, unchanged,
 * so every stored record can still be checked against the text it names. The API publishes the
 * current (latest) file only, so new answers are given to the current texts. A notice that is no
 * longer published (for example laptop.microphone.v1, which said nothing was recorded) is accepted
 * only from a session that already holds an answer to that same notice: a device that consented
 * before the update can repeat its answer during that session, but nobody new consents to a text
 * that no longer describes what is recorded (409 NOTICE_RETIRED: show the current notice).
 *
 * Enforcement (#123, consent-gate.ts): the latest answer per session, device kind and capability
 * decides what the server accepts. A granted:false after a yes is a withdrawal: live media grants
 * that include the capability are evicted at once (media-revoke.ts), running clips of it stop, and
 * further uploads are refused. A candidate under 18 cannot record consent until staff have recorded
 * the guardian consent reference.
 */

export type Notice = { id: string; device: "laptop" | "phone"; capabilities: string[]; text: Record<string, string> };
export type NoticeFile = { version: string; default_locale: string; notices: Notice[] };

const here = path.dirname(fileURLToPath(import.meta.url));
/** Every notice file, oldest first. The last one is published. */
export const NOTICE_FILES = ["notices.v1.json", "notices.v2.json", "notices.v3.json", "notices.v4.json", "notices.v5.json", "notices.v6.json"].map((name) => path.resolve(here, "../consent", name));
/** The published (current) notice file. */
export const NOTICES_PATH = NOTICE_FILES[NOTICE_FILES.length - 1];

function readNoticeFile(file: string): NoticeFile {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as NoticeFile;
  for (const notice of parsed.notices) {
    if (!/^[a-z_]+\.[a-z_]+\.v\d+$/.test(notice.id) || !["laptop", "phone"].includes(notice.device) || !notice.text?.[parsed.default_locale]) {
      throw new Error(`invalid consent notice ${notice.id}`);
    }
  }
  return parsed;
}

let cachedFiles: NoticeFile[] | undefined;
/** All notice files, oldest first. A notice id keeps one text across files (checked here). */
export function noticeFiles(): NoticeFile[] {
  if (!cachedFiles) {
    const files = NOTICE_FILES.map(readNoticeFile);
    const texts = new Map<string, string>();
    for (const file of files) for (const notice of file.notices) {
      const text = JSON.stringify(notice.text);
      if (texts.has(notice.id) && texts.get(notice.id) !== text) throw new Error(`consent notice ${notice.id} changed its text: give it a new id`);
      texts.set(notice.id, text);
    }
    cachedFiles = files;
  }
  return cachedFiles;
}

/** The published notice file. */
export function notices(): NoticeFile {
  const files = noticeFiles();
  return files[files.length - 1];
}

/** A notice by id: from the published file, or from the newest earlier file that has it (`retired`). */
export function findNotice(id: string): { notice: Notice; version: string; retired: boolean } | undefined {
  const current = notices();
  const published = current.notices.find((row) => row.id === id);
  if (published) return { notice: published, version: current.version, retired: false };
  for (const file of [...noticeFiles()].reverse()) {
    const notice = file.notices.find((row) => row.id === id);
    if (notice) return { notice, version: file.version, retired: true };
  }
  return undefined;
}

export const noticeHash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Notices with the hash of each locale's text, as the API publishes them. */
export function publishedNotices() {
  const file = notices();
  return {
    version: file.version,
    default_locale: file.default_locale,
    notices: file.notices.map((notice) => ({ id: notice.id, device: notice.device, capabilities: notice.capabilities,
      text: notice.text, sha256: Object.fromEntries(Object.entries(notice.text).map(([locale, text]) => [locale, noticeHash(text)])) })),
  };
}

export const consentSchema = z.strictObject({
  consents: z.array(z.strictObject({
    notice_id: z.string().min(1).max(80),
    notice_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    locale: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/).optional(),
    granted: z.boolean(),
    /** When the candidate answered, on the device clock (informational; the server time is authoritative). */
    answered_at: z.number().int().positive().optional(),
  })).min(1).max(10),
});

export type ConsentRecord = {
  id: string; orgId: string; examId: string; sessionId: string; enrollmentId: string; deviceId: string; deviceKind: "laptop" | "phone";
  noticeId: string; noticeVersion: string; noticeSha256: string; locale: string; capabilities: string[]; granted: boolean;
  recordedAt: number; answeredAt?: number;
};

/**
 * Replaced notices still accepted from any session: an older laptop app (the Python agent) shows
 * laptop.integrity.v1. That text still describes exactly what the server keeps from such a session,
 * because the running-app and device audit that laptop.integrity.v2 added is dropped on arrival
 * without a v2 answer (signals.ts prepareIntegrityHint, consent-gate.ts integrityAuditAllowed).
 */
export const STILL_ACCEPTED: ReadonlySet<string> = new Set(["laptop.integrity.v1"]);

/** Store one consent answer per notice. The device kind comes from the credential, never from the body. */
export function recordConsent(store: Store, sessionId: string, deviceId: string, body: z.infer<typeof consentSchema>, now = Date.now()) {
  const session = store.sessions.get(sessionId);
  const device = store.devices.get(deviceId);
  if (!session || !device) throw new ApiError("NOT_FOUND", "not found", 404);
  store.requireGuardianConsent(session.enrollmentId);
  const file = notices();
  const records: ConsentRecord[] = [];
  for (const answer of body.consents) {
    const found = findNotice(answer.notice_id);
    if (!found) throw new ApiError("VALIDATION", `unknown consent notice ${answer.notice_id}`, 400);
    const { notice, version, retired } = found;
    if (notice.device !== device.kind) throw new ApiError("VALIDATION", `notice ${notice.id} is not shown on a ${device.kind}`, 400);
    if (retired && !STILL_ACCEPTED.has(notice.id) && ![...store.consents.values()].some((row) => (row as ConsentRecord).sessionId === sessionId && (row as ConsentRecord).noticeId === notice.id)) {
      throw new ApiError("NOTICE_RETIRED", `notice ${notice.id} was replaced; show the current notice from /api/v1/consent/notices`, 409);
    }
    const locale = answer.locale ?? file.default_locale;
    const text = notice.text[locale];
    if (!text) throw new ApiError("VALIDATION", `notice ${notice.id} has no ${locale} text`, 400);
    // The device must have shown exactly the published text: a stale or altered notice is refused.
    if (noticeHash(text) !== answer.notice_sha256) throw new ApiError("NOTICE_MISMATCH", `notice ${notice.id} text does not match the published version`, 409);
    records.push({ id: randomUUID(), orgId: session.orgId, examId: session.examId, sessionId, enrollmentId: session.enrollmentId, deviceId,
      deviceKind: device.kind, noticeId: notice.id, noticeVersion: version, noticeSha256: answer.notice_sha256, locale,
      capabilities: notice.capabilities, granted: answer.granted, recordedAt: now,
      ...(answer.answered_at ? { answeredAt: answer.answered_at } : {}) });
  }
  for (const record of records) {
    store.consents.set(record.id, record);
    consentChanged(store);
    if (process.env.DATABASE_URL) {
      enqueuePersist(() => insertConsentRecord({ id: record.id, orgId: record.orgId, enrollmentId: record.enrollmentId, sessionId,
        body: consentBody(record), at: record.recordedAt }));
    }
  }
  store.audit.push({ orgId: session.orgId, action: "consent.recorded", payload: { session_id: sessionId, exam_id: session.examId,
    device_kind: device.kind, notices: records.map((r) => ({ id: r.noticeId, granted: r.granted })), record_ids: records.map((r) => r.id) } });
  // A withdrawal takes effect now: evict live media that included it, stop its recordings and drop
  // the worker baselines derived from that camera (#129).
  if (records.some((r) => !r.granted)) {
    reconcileGrants(store, now);
    stopWithdrawnClips(store, sessionId, now);
    dropWithdrawnBaselines(store, sessionId, now);
  }
  // A required capability withdrawn mid-exam reaches a person at once; granting it again ends that (#128, signals.ts).
  noteConsentChange(store, session, now);
  return records.map(consentBody);
}

export const consentBody = (r: ConsentRecord) => ({ id: r.id, session_id: r.sessionId, enrollment_id: r.enrollmentId, device_id: r.deviceId,
  device_kind: r.deviceKind, notice_id: r.noticeId, notice_version: r.noticeVersion, notice_sha256: r.noticeSha256, locale: r.locale,
  capabilities: r.capabilities, granted: r.granted, recorded_at: new Date(r.recordedAt).toISOString(),
  ...(r.answeredAt ? { answered_at: new Date(r.answeredAt).toISOString() } : {}) });

export function consentsFor(store: Store, enrollmentId: string): ConsentRecord[] {
  return [...store.consents.values()].filter((row): row is ConsentRecord =>
    !!row && typeof row === "object" && (row as ConsentRecord).enrollmentId === enrollmentId)
    .sort((a, b) => a.recordedAt - b.recordedAt);
}
