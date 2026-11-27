import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { insertConsentRecord } from "./db/privacy.js";
import { enqueuePersist } from "./db/persist.js";
import { ApiError, type Store } from "./store.js";

/**
 * Candidate consent records (#104). Notice texts live in one versioned file
 * (server/consent/notices.v1.json). A device shows a notice, then reports the notice id, the
 * SHA-256 of the exact text it displayed and the answer; the server keeps an append-only record.
 */

export type Notice = { id: string; device: "laptop" | "phone"; capabilities: string[]; text: Record<string, string> };
export type NoticeFile = { version: string; default_locale: string; notices: Notice[] };

const here = path.dirname(fileURLToPath(import.meta.url));
export const NOTICES_PATH = path.resolve(here, "../consent/notices.v1.json");

let cached: NoticeFile | undefined;
export function notices(): NoticeFile {
  if (!cached) {
    const parsed = JSON.parse(readFileSync(NOTICES_PATH, "utf8")) as NoticeFile;
    for (const notice of parsed.notices) {
      if (!/^[a-z_]+\.[a-z_]+\.v\d+$/.test(notice.id) || !["laptop", "phone"].includes(notice.device) || !notice.text?.[parsed.default_locale]) {
        throw new Error(`invalid consent notice ${notice.id}`);
      }
    }
    cached = parsed;
  }
  return cached;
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

/** Store one consent answer per notice. The device kind comes from the credential, never from the body. */
export function recordConsent(store: Store, sessionId: string, deviceId: string, body: z.infer<typeof consentSchema>, now = Date.now()) {
  const session = store.sessions.get(sessionId);
  const device = store.devices.get(deviceId);
  if (!session || !device) throw new ApiError("NOT_FOUND", "not found", 404);
  const file = notices();
  const records: ConsentRecord[] = [];
  for (const answer of body.consents) {
    const notice = file.notices.find((row) => row.id === answer.notice_id);
    if (!notice) throw new ApiError("VALIDATION", `unknown consent notice ${answer.notice_id}`, 400);
    if (notice.device !== device.kind) throw new ApiError("VALIDATION", `notice ${notice.id} is not shown on a ${device.kind}`, 400);
    const locale = answer.locale ?? file.default_locale;
    const text = notice.text[locale];
    if (!text) throw new ApiError("VALIDATION", `notice ${notice.id} has no ${locale} text`, 400);
    // The device must have shown exactly the published text: a stale or altered notice is refused.
    if (noticeHash(text) !== answer.notice_sha256) throw new ApiError("NOTICE_MISMATCH", `notice ${notice.id} text does not match the published version`, 409);
    records.push({ id: randomUUID(), orgId: session.orgId, examId: session.examId, sessionId, enrollmentId: session.enrollmentId, deviceId,
      deviceKind: device.kind, noticeId: notice.id, noticeVersion: file.version, noticeSha256: answer.notice_sha256, locale,
      capabilities: notice.capabilities, granted: answer.granted, recordedAt: now,
      ...(answer.answered_at ? { answeredAt: answer.answered_at } : {}) });
  }
  for (const record of records) {
    store.consents.set(record.id, record);
    if (process.env.DATABASE_URL) {
      enqueuePersist(() => insertConsentRecord({ id: record.id, orgId: record.orgId, enrollmentId: record.enrollmentId, sessionId,
        body: consentBody(record), at: record.recordedAt }));
    }
  }
  store.audit.push({ orgId: session.orgId, action: "consent.recorded", payload: { session_id: sessionId, exam_id: session.examId,
    device_kind: device.kind, notices: records.map((r) => ({ id: r.noticeId, granted: r.granted })), record_ids: records.map((r) => r.id) } });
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
