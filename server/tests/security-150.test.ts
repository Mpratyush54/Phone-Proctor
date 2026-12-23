import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { ApiError, Store, type StaffContext } from "../src/store.js";
import { applyWebhook, roomName } from "../src/media.js";
import { processMediaReconcile, reconcileDue, reconcileRoom } from "../src/media-reconcile.js";
import type { ListedParticipant, RoomService } from "../src/media-revoke.js";
import { MEDIA_OUTAGE } from "../src/signals.js";
import { listQueue, triageTick } from "../src/triage.js";
import { eraseCandidate } from "../src/privacy.js";
import { retentionPlan } from "../src/retention.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * #150 round-11 security: the media alarm kept up by colluders cycling their streams, erased
 * candidates re-admitted, human findings and uploads stored for erased sessions, and LiveKit
 * webhooks recreating media state on an erased session.
 */

// ---------------------------------------------------------------- item 1: cycling streams behind the media alarm

function liveRoom(n: number, ago = 60 * 60_000) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "LKO", "x", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: "c" + i, display_name: "C" + i })));
  const t = Date.now() - ago;
  const sessions = [...store.enrollments.values()].map((enrollment, i) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp" + i);
    const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
    const session = store.sessions.get(laptop.session_id)!;
    grantConsent(store, session.id, laptop.device_credential_id);
    grantConsent(store, session.id, phone.device_credential_id);
    session.desired = session.observed = "IN_EXAM"; session.connectivity = "online";
    const laptopId = `${session.id}:${laptop.device_credential_id}:laptop`;
    const phoneId = `${session.id}:${phone.device_credential_id}:phone`;
    for (const [identity, participant, track, source, name] of [[laptopId, "PA_l" + i, "TR_cam" + i, "CAMERA", undefined], [laptopId, "PA_l" + i, "TR_scr" + i, "SCREEN_SHARE", undefined],
      [phoneId, "PA_p" + i, "TR_back" + i, "CAMERA", "phone-back"]] as const) {
      applyWebhook(store, { event: "track_published", id: `${track}-pub`, createdAt: t / 1000, room: { name: roomName(exam.id) },
        participant: { identity, sid: participant }, track: { source, sid: track, ...(name ? { name } : {}) } }, t);
    }
    return { session, phoneId, laptopId, i };
  });
  triageTick(store, t + 1_000);
  return { store, ctx, exam, sessions, t };
}
let seq = 0;
const leave = (store: Store, examId: string, phoneId: string, psid: string, when: number) =>
  applyWebhook(store, { event: "participant_left", id: "left-" + (seq++), createdAt: when / 1000, room: { name: roomName(examId) },
    participant: { identity: phoneId, sid: psid } }, when);
const pub = (store: Store, examId: string, phoneId: string, psid: string, when: number) =>
  applyWebhook(store, { event: "track_published", id: "pub-" + (seq++), createdAt: when / 1000, room: { name: roomName(examId) },
    participant: { identity: phoneId, sid: psid }, track: { source: "CAMERA", sid: "TR_" + psid, name: "phone-back" } }, when);
const failing: RoomService = { removeParticipant: async () => ({ ok: true }), updateParticipant: async () => ({ ok: true }),
  listParticipants: async () => ({ ok: false, error: "timeout" }) };
const mediaAlarms = (store: Store) => [...store.triageItems.values()].filter((x) => x.alarm?.kind === "media_outage");
const streamFlagged = (store: Store) =>
  new Set([...store.triageItems.values()].filter((x) => x.sessionId && x.kind === "alert" && x.types.includes("STREAM_LOST")).map((x) => x.sessionId));

/** One transient listing failure, then every phone blips; the last `honest` come back, the rest cycle their phone view. */
async function cycling(colluding: number, stagger: number, flaky = false) {
  const { store, ctx, exam, sessions, t } = liveRoom(8);
  const at = t + 60_000;
  await processMediaReconcile(store, failing, undefined, () => at);
  const psid = new Map(sessions.map((s) => [s.i, "PA_p" + s.i]));
  for (const s of sessions) leave(store, exam.id, s.phoneId, psid.get(s.i)!, at + 1000);
  for (let now = at + 1000; now <= at + 30_000; now += 1_000) triageTick(store, now);
  for (const s of sessions.slice(colluding)) { psid.set(s.i, "PA_p" + s.i + "b"); pub(store, exam.id, s.phoneId, psid.get(s.i)!, at + 31_000); }
  const colluders = sessions.slice(0, colluding);
  for (let now = at + 31_000; now <= at + 40 * 60_000; now += 1_000) {
    // A flaky LiveKit API: a room listing fails every minute, so the server's evidence stays fresh.
    if (flaky && (now - at) % 60_000 === 0) await processMediaReconcile(store, failing, undefined, () => now);
    // Every 150 s each colluder republishes for about 2 s, then drops again.
    colluders.forEach((s, j) => {
      const phase = (now - at + j * stagger) % 150_000;
      if (phase < 1_000) { psid.set(s.i, "PA_p" + s.i + "-" + now); pub(store, exam.id, s.phoneId, psid.get(s.i)!, now); }
      else if (phase >= 2_000 && phase < 3_000) leave(store, exam.id, s.phoneId, psid.get(s.i)!, now);
    });
    triageTick(store, now);
  }
  return { store, ctx, exam, sessions, colluders, at };
}

test("#150 1: six of eight colluders cycling their phone view, staggered, are each flagged and the alarm ends", async () => {
  const { store, ctx, exam, sessions, colluders, at } = await cycling(6, 25_000);
  const flagged = streamFlagged(store);
  for (const { session } of colluders) {
    assert.ok(flagged.has(session.id), "each colluder dark ~99% of the time is flagged");
    assert.ok((session.risk?.score ?? 0) > 3, "with risk");
  }
  assert.ok(sessions.slice(6).every(({ session }) => !flagged.has(session.id)), "those who came back are not flagged");
  const alarms = mediaAlarms(store);
  assert.ok(alarms.length >= 1);
  for (const alarm of alarms) {
    assert.ok(alarm.alarm!.recoveredAt !== undefined, "the alarm does not stay up");
  }
  assert.ok(alarms[0].alarm!.recoveredAt! <= at + MEDIA_OUTAGE.maxHoldMs + 10_000, "it ends when the hold budget runs out");
  assert.equal(alarms[0].alarm!.ended, "capped", "ended with streams still lost, not \"live video is back\" (#152 F2)");
  const view = listQueue(store, ctx, exam.id, "open", at + 40 * 60_000).items.find((i) => i.alarm?.kind === "media_outage");
  assert.equal(view?.alarm?.ended, "capped", "the queue item says how it ended");
});

test("#150 1: with fresh server evidence the whole time (a flaky LiveKit API), cycling colluders are still flagged once their budget is spent", async () => {
  const { store, sessions, colluders } = await cycling(6, 25_000, true);
  const flagged = streamFlagged(store);
  for (const { session } of colluders) assert.ok(flagged.has(session.id), "each colluder is flagged");
  assert.ok(sessions.slice(6).every(({ session }) => !flagged.has(session.id)));
});

test("#150 1: without fresh server evidence the alarm ends after maxHoldMs, even while each colluder's held time is under budget", async () => {
  const { store, exam, sessions, t } = liveRoom(8);
  const at = t + 60_000;
  await processMediaReconcile(store, failing, undefined, () => at);  // one fault: evidence until at + faultMs
  const psid = new Map(sessions.map((s) => [s.i, "PA_p" + s.i]));
  for (const s of sessions) leave(store, exam.id, s.phoneId, psid.get(s.i)!, at + 1000);
  const colluders = sessions.slice(0, 6);
  for (let now = at + 1000; now <= at + 10 * 60_000; now += 1_000) {
    if (now === at + 31_000) for (const s of sessions.slice(6)) { psid.set(s.i, "PA_p" + s.i + "b"); pub(store, exam.id, s.phoneId, psid.get(s.i)!, now); }
    // One colluder at a time is back for 20 s (every 25 s, in turn): five or more stay dark throughout.
    colluders.forEach((s, j) => {
      const phase = (now - at - 40_000 - j * 25_000) % 150_000;
      if (now < at + 40_000 + j * 25_000) return;
      if (phase === 0) { psid.set(s.i, "PA_p" + s.i + "-" + now); pub(store, exam.id, s.phoneId, psid.get(s.i)!, now); }
      else if (phase === 20_000) leave(store, exam.id, s.phoneId, psid.get(s.i)!, now);
    });
    triageTick(store, now);
  }
  const alarm = mediaAlarms(store)[0];
  assert.ok(alarm.alarm!.recoveredAt !== undefined);
  assert.ok(alarm.alarm!.recoveredAt! <= alarm.alarm!.since + MEDIA_OUTAGE.maxHoldMs + 2_000, "the alarm does not outlive maxHoldMs without fresh evidence");
  assert.equal(alarm.alarm!.ended, "capped", "most of the room is still dark");
  const flagged = streamFlagged(store);
  for (const { session } of colluders) assert.ok(flagged.has(session.id), "each colluder is flagged");
});

test("#150 1 control: five colluders cycling in step are flagged too", async () => {
  const { store, colluders } = await cycling(5, 0);
  const flagged = streamFlagged(store);
  for (const { session } of colluders) assert.ok(flagged.has(session.id));
});

test("#150 1: a real LiveKit outage with phones flickering back and forth gives one alarm and no per-candidate flag", async () => {
  const { store, exam, sessions, t } = liveRoom(8);
  const at = t + 60_000;
  const psid = new Map(sessions.map((s) => [s.i, "PA_p" + s.i]));
  // LiveKit is unreachable for 150 s: every listing fails, every phone drops; some reconnect for a moment and drop again.
  for (let now = at; now <= at + 150_000; now += 1_000) {
    if ((now - at) % 30_000 === 0) await processMediaReconcile(store, failing, undefined, () => now);
    if (now === at + 1_000) for (const s of sessions) leave(store, exam.id, s.phoneId, psid.get(s.i)!, now);
    for (const s of sessions.slice(0, 3)) {
      if (now === at + 60_000 + s.i * 10_000) { psid.set(s.i, "PA_p" + s.i + "-" + now); pub(store, exam.id, s.phoneId, psid.get(s.i)!, now); }
      if (now === at + 62_000 + s.i * 10_000) leave(store, exam.id, s.phoneId, psid.get(s.i)!, now);
    }
    triageTick(store, now);
  }
  for (const s of sessions) { psid.set(s.i, "PA_p" + s.i + "-back"); pub(store, exam.id, s.phoneId, psid.get(s.i)!, at + 151_000); }
  for (let now = at + 151_000; now <= at + 10 * 60_000; now += 1_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 1, "one alarm");
  assert.ok(mediaAlarms(store)[0].alarm!.recoveredAt !== undefined);
  assert.equal(mediaAlarms(store)[0].alarm!.ended, "recovered", "live video came back (#152 F2)");
  assert.equal(streamFlagged(store).size, 0, "no flood of STREAM_LOST alerts");
  assert.ok(sessions.every(({ session }) => !(session.ai?.episodes ?? []).some((e) => e.type === "STREAM_LOST")), "no STREAM_LOST episode for anyone");
});

// ---------------------------------------------------------------- items 2-4: erased candidates

function oneCandidate(media = false) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "E1", "x", media
    ? { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" }
    : { camera: true, screen: false, microphone: false, phone_evidence: true });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Alice" }]);
  const enrollment = [...store.enrollments.values()][0];
  return { store, staff, ctx, exam, enrollment };
}
const erase = (store: Store, ctx: StaffContext, enrollment: ReturnType<typeof oneCandidate>["enrollment"]) =>
  eraseCandidate(store, ctx, enrollment, { reason: "verified_request" } as Parameters<typeof eraseCandidate>[3]);
const refuses = (code: string, fn: () => unknown) => assert.throws(fn, (e: unknown) => e instanceof ApiError && e.code === code && e.status === 409);

test("#150 2: an erased enrollment gets no new enrollment token, and an earlier token is not redeemed", async () => {
  const { store, ctx, enrollment } = oneCandidate();
  const early = store.issueToken(ctx, enrollment.id);
  await erase(store, ctx, enrollment);
  refuses("ENROLLMENT_ERASED", () => store.issueToken(ctx, enrollment.id));
  assert.ok(![...store.tokens.values()].some((tok) => tok.enrollmentId === enrollment.id), "erasure deleted the earlier token");
  // A token that outlived the erasure (issued just before erasedAt was set) is still refused.
  const sessionsBefore = store.sessions.size;
  delete enrollment.erasedAt;
  const late = store.issueToken(ctx, enrollment.id);
  enrollment.erasedAt = Date.now();
  refuses("ENROLLMENT_ERASED", () => store.redeemEnrollment(late.token, "fp"));
  assert.equal(store.sessions.size, sessionsBefore, "no session is created for the erased candidate");
  assert.ok(![...store.devices.values()].some((d) => d.enrollmentId === enrollment.id && !d.revoked), "no live device credential");
  assert.throws(() => store.redeemEnrollment(early.token, "fp"), (e: unknown) => e instanceof ApiError && e.status === 401, "the earlier token is gone");
});

test("#150 2: an erased candidate's pre-exam session is never reused: redeem and phone pairing are refused", async () => {
  const { store, ctx, enrollment } = oneCandidate();
  const first = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(first.session_id)!;
  const early = store.issuePairingToken(ctx, session.id);
  await erase(store, ctx, enrollment);
  refuses("ENROLLMENT_ERASED", () => store.issuePairingToken(ctx, session.id));
  assert.throws(() => store.redeemPhonePairing(session.id, early.token), (e: unknown) => e instanceof ApiError && e.status === 401, "erasure deleted the pairing code");
  // A pairing code that outlived the erasure (issued just before erasedAt was set) is refused too.
  delete enrollment.erasedAt;
  const late = store.issuePairingToken(ctx, session.id);
  enrollment.erasedAt = Date.now();
  refuses("ENROLLMENT_ERASED", () => store.redeemPhonePairing(session.id, late.token));
  assert.ok(![...store.devices.values()].some((d) => d.enrollmentId === enrollment.id && !d.revoked), "no live device credential");
  // The session stays purged, so retention has nothing new to find there.
  assert.notEqual(session.evidencePurgedAt, undefined);
  const ex = store.exams.get(session.examId)!; ex.status = "CLOSED"; ex.closedAt = Date.now();
  assert.equal(retentionPlan(store, Date.now() + 5000 * 86400_000).due.length, 0);
});

test("#150 2: candidate codes and the enrollment routes answer 409 ENROLLMENT_ERASED", async () => {
  const { store, staff, ctx, exam, enrollment } = oneCandidate();
  store.assessments.set(exam.id, { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: true,
    questions: [{ type: "written", prompt: "Explain your answer." }] });
  const first = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  await erase(store, ctx, enrollment);
  const live = new LiveDesk(store);
  const server = createApp(loadConfig({ NODE_ENV: "test" }), store, live).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const headers = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  try {
    for (const [path, body] of [[`/exams/${exam.id}/candidate-codes`, { enrollmentId: enrollment.id }], [`/enrollments/${enrollment.id}/token`, {}],
      [`/sessions/${first.session_id}/pairing-token`, {}]] as const) {
      const response = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(response.status, 409, path);
      assert.equal((await response.json()).code, "ENROLLMENT_ERASED", path);
    }
    assert.equal(store.candidateAccess.get(enrollment.id), undefined, "no candidate code stored");
  } finally {
    live.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("#150 3: no human finding, appeal or upload is stored for an erased or purged session", async () => {
  const { store, ctx, enrollment } = oneCandidate();
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  session.desired = session.observed = "ENDED";
  await erase(store, ctx, enrollment);
  const findings = store.findings.size, media = store.media.size;
  refuses("SESSION_ERASED", () => store.addFinding(ctx, session.id, "Alice was seen whispering to a person next to her", undefined));
  refuses("SESSION_ERASED", () => store.presignUpload(session.id, "image/jpeg", 100, "a".repeat(64), "snapshot"));
  assert.equal(store.findings.size, findings);
  assert.equal(store.media.size, media);
  const ex = store.exams.get(session.examId)!; ex.status = "CLOSED"; ex.closedAt = Date.now();
  assert.equal(retentionPlan(store, Date.now() + 10_000 * 86400_000).due.length, 0, "nothing new for retention to find");

  // Purged by retention (not erased): a decided finding left over cannot be appealed, no new one is added.
  const other = oneCandidate();
  const l2 = other.store.redeemEnrollment(other.store.issueToken(other.ctx, other.enrollment.id).token, "fp");
  const s2 = other.store.sessions.get(l2.session_id)!;
  const finding = other.store.addFinding(other.ctx, s2.id, "Looked away", undefined);
  finding.status = "confirmed";
  finding.actorId = "someone-else";
  s2.evidencePurgedAt = Date.now();
  refuses("SESSION_ERASED", () => other.store.openAppeal(other.ctx, finding.id, undefined, "reviewer-2"));
  refuses("SESSION_ERASED", () => other.store.addFinding(other.ctx, s2.id, "Again", undefined));
  refuses("SESSION_ERASED", () => other.store.presignUpload(s2.id, "image/jpeg", 100, "a".repeat(64), "snapshot"));
  assert.equal(other.store.appeals.size, 0);
});

test("#150 4: LiveKit webhooks and room listings after erasure never recreate media state", async () => {
  const { store, ctx, exam, enrollment } = oneCandidate(true);
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, phone.device_credential_id);
  const phoneId = `${session.id}:${phone.device_credential_id}:phone`;
  const t = Date.now() - 60_000;
  applyWebhook(store, { event: "track_published", id: "p1", createdAt: t / 1000, room: { name: roomName(exam.id) },
    participant: { identity: phoneId, sid: "PA_p0" }, track: { source: "CAMERA", sid: "TR_b0", name: "phone-back" } }, t);
  assert.ok(session.media);
  session.desired = session.observed = "ENDED";
  await erase(store, ctx, enrollment);
  assert.equal(session.media, undefined);
  // The eviction's participant_left, and a late track event.
  const left = applyWebhook(store, { event: "participant_left", id: "l1", createdAt: Date.now() / 1000, room: { name: roomName(exam.id) },
    participant: { identity: phoneId, sid: "PA_p0" } });
  assert.equal(left.applied, false);
  applyWebhook(store, { event: "track_unpublished", id: "u1", createdAt: Date.now() / 1000, room: { name: roomName(exam.id) },
    participant: { identity: phoneId, sid: "PA_p0" }, track: { source: "CAMERA", sid: "TR_b0", name: "phone-back" } });
  assert.equal(session.media, undefined, "no media state from webhooks");
  // A listing that still shows the erased phone (before its eviction lands).
  const listing: ListedParticipant[] = [{ identity: phoneId, sid: "PA_p0", tracks: [{ sid: "TR_b0", source: "CAMERA", name: "phone-back" }] }];
  assert.equal(reconcileDue(store, exam.id, listing, Date.now()), false, "nothing to reconcile for an erased session");
  reconcileRoom(store, exam.id, listing, Date.now());
  assert.equal(session.media, undefined, "no media state from listings");
});
