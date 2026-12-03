import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { applyWebhook, roomName } from "../src/media.js";
import { reconcileRoom, processMediaReconcile } from "../src/media-reconcile.js";
import type { ListedParticipant, RoomService } from "../src/media-revoke.js";
import { MEDIA_OUTAGE, SIGNAL_TIMING, signalsTick } from "../src/signals.js";
import { findingProblem, ingestFinding, triageTick, type FindingInput } from "../src/triage.js";
import { dropSessionRecords } from "../src/retention.js";
import { settleAssessments, MASS_OUTAGE, type ExamAttempt } from "../src/assessment.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * #146 round-10 security (colluding group behind the media alarm, a gateway drop erasing an earlier
 * disconnect's risk, late findings for erased candidates, cross-tenant counts), with #147 item 3 and
 * #148 items 2 and 4 (no LAPTOP_DISCONNECTED after a reconnect window, an alarm that never recovers).
 */

// ---------------------------------------------------------------- item 1: media outage needs server-side evidence

function liveRoom(n: number, ago = 30 * 60_000) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "LKO", "x", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: "c" + i, display_name: "C" + i })));
  const t = Date.now() - ago;
  const listing: ListedParticipant[] = [];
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
    listing.push({ identity: laptopId, sid: "PA_l" + i, tracks: [{ sid: "TR_cam" + i, source: "CAMERA" }, { sid: "TR_scr" + i, source: "SCREEN_SHARE" }] },
      { identity: phoneId, sid: "PA_p" + i, tracks: [{ sid: "TR_back" + i, source: "CAMERA", name: "phone-back" }] });
    return { session, phoneId, laptopId, i };
  });
  triageTick(store, t + 1_000);
  return { store, exam, sessions, listing, t };
}
const alerts = (store: Store) => [...store.triageItems.values()].filter((x) => x.sessionId && x.kind === "alert");
const mediaAlarms = (store: Store) => [...store.triageItems.values()].filter((x) => x.alarm?.kind === "media_outage");
const leave = (store: Store, examId: string, phoneId: string, i: number, when: number) =>
  applyWebhook(store, { event: "participant_left", id: "left-" + i + "-" + when, createdAt: when / 1000, room: { name: roomName(examId) },
    participant: { identity: phoneId, sid: "PA_p" + i } }, when);

test("#146 1: five of eight colluders cutting their desk views together are each flagged, with risk, and raise no alarm", () => {
  const { store, exam, sessions, t } = liveRoom(8);
  const at = t + 60_000;
  for (const { phoneId, i } of sessions.slice(0, 5)) {
    const when = at + i * 6_000;
    leave(store, exam.id, phoneId, i, when);
    triageTick(store, when);
  }
  for (let now = at; now <= at + 15 * 60_000; now += 1_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 0, "the candidates' own losses never raise the media alarm");
  const flagged = new Set(alerts(store).filter((x) => x.types.includes("STREAM_LOST")).map((x) => x.sessionId));
  for (const { session } of sessions.slice(0, 5)) {
    assert.ok(flagged.has(session.id), "each colluder is flagged for the lost desk view");
    assert.ok((session.risk?.score ?? 0) > 3, "and carries risk for it");
    assert.ok(!(session.ai?.episodes ?? []).some((e) => e.details?.outage), "nothing is marked as part of an outage");
  }
});

test("#146 1: a failed room listing is server-side evidence: a small exam's LiveKit restart raises one alarm and no flood", async () => {
  const { store, exam, sessions, t } = liveRoom(8);
  const listed = t + 60_000;
  const failing: RoomService = { removeParticipant: async () => ({ ok: true }), updateParticipant: async () => ({ ok: true }),
    listParticipants: async () => ({ ok: false, error: "unreachable" }) };
  await processMediaReconcile(store, failing, undefined, () => listed);
  reconcileRoom(store, exam.id, [], listed + 10_000);
  for (let now = listed + 10_000; now <= listed + 50_000; now += 1_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 1);
  assert.equal(alerts(store).filter((x) => x.createdAt >= listed).length, 0, "no per-candidate alert");
  assert.ok(sessions.every(({ session }) => (session.risk?.score ?? 0) === 0));
});

test("#146 1: without that evidence the same small-room drop is flagged one by one", () => {
  const { store, exam, sessions, t } = liveRoom(8);
  const listed = t + 60_000;
  reconcileRoom(store, exam.id, [], listed);
  for (let now = listed; now <= listed + 40_000; now += 1_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 0);
  assert.equal(new Set(alerts(store).map((x) => x.sessionId)).size, sessions.length);
});

test("#146 1 / #148 4: losses are held back at most a few minutes, then each dark candidate is flagged and the alarm ends", () => {
  // 25 candidates (a drop over the scope floor): everyone drops, 12 come back, 13 stay dark for 20 min.
  const { store, exam, sessions, listing, t } = liveRoom(MASS_OUTAGE.minSessions + 5, 60 * 60_000);
  const listed = t + 60_000;
  reconcileRoom(store, exam.id, [], listed);
  for (let now = listed; now <= listed + 40_000; now += 2_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 1, "a real outage raises the alarm");
  const half = Math.ceil(sessions.length / 2); // 13 of 25: still "most" of the room, so only the cap ends the holds
  const dark = sessions.slice(0, half);
  const ids = new Set(dark.flatMap((d) => [d.laptopId, d.phoneId]));
  reconcileRoom(store, exam.id, listing.filter((p) => !ids.has(p.identity)), listed + 41_000);
  for (let now = listed + 41_000; now <= listed + 20 * 60_000; now += 2_000) triageTick(store, now);
  const alarm = mediaAlarms(store)[0];
  assert.ok(alarm.alarm!.recoveredAt !== undefined, "the alarm does not stay up forever");
  assert.ok(alarm.alarm!.recoveredAt! <= listed + MEDIA_OUTAGE.maxHoldMs + 10_000, "it ends when the holds run out");
  const flagged = new Set(alerts(store).filter((x) => x.types.includes("STREAM_LOST")).map((x) => x.sessionId));
  assert.deepEqual(dark.filter(({ session }) => !flagged.has(session.id)).length, 0, "every dark candidate is flagged on their own");
  assert.ok(dark.every(({ session }) => (session.risk?.score ?? 0) > 0));
  assert.ok(sessions.slice(half).every(({ session }) => !flagged.has(session.id)), "those who came back are not");
});

test("#148 4: exactly half of ten staying dark (no server evidence) are flagged individually, no alarm", () => {
  const { store, exam, sessions, t } = liveRoom(10);
  const at = t + 60_000;
  for (const { phoneId, i } of sessions.slice(0, 5)) leave(store, exam.id, phoneId, i, at);
  for (let now = at; now <= at + 20 * 60_000; now += 2_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 0);
  assert.equal(new Set(alerts(store).map((x) => x.sessionId)).size, 5);
});

test("#146 1: an episode open before the alarm keeps its risk", () => {
  const { store, exam, sessions, t } = liveRoom(MASS_OUTAGE.minSessions + 5);
  const at = t + 60_000;
  const [early, ...rest] = sessions;
  leave(store, exam.id, early.phoneId, early.i, at);
  for (let now = at; now < at + 20_000; now += 1_000) triageTick(store, now);
  assert.equal(alerts(store).length, 1, "flagged on its own first");
  for (const { phoneId, i } of rest) leave(store, exam.id, phoneId, i, at + 20_000);
  for (let now = at + 20_000; now <= at + 50_000; now += 1_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 1);
  const lost = early.session.ai!.episodes.filter((e) => e.type === "STREAM_LOST");
  assert.ok(lost.length === 1 && lost[0].endedAt !== undefined && lost[0].details?.outage === undefined, "ended, not marked as the outage");
  assert.ok((early.session.risk?.score ?? 0) > 0, "its risk stays");
});

// ---------------------------------------------------------------- item 2 / #147 3 / #148 2: gateway and reconnect window

function gatewayRoom() {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "GW", "GW", { camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const n = MASS_OUTAGE.minSessions + 5;
  store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
  store.openExam(ctx, exam.id);
  const t0 = Date.now() - 60 * 60_000;
  const rows = [...store.enrollments.values()].map((enrollment, i) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "d" + i);
    const session = store.sessions.get(laptop.session_id)!;
    Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
    const attempt: ExamAttempt = { id: "a" + i, enrollmentId: enrollment.id, sessionId: session.id, startedAt: t0, deadline: t0 + 3 * 3600_000, version: 0,
      answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: t0 };
    store.examAttempts.set(enrollment.id, attempt);
    return { session, attempt };
  });
  settleAssessments(store, t0);
  return { store, rows, t0 };
}
const disconnects = (session: { ai?: { episodes: { type: string; startedAt: number; endedAt?: number; details?: Record<string, unknown> }[] } }) =>
  (session.ai?.episodes ?? []).filter((e) => e.type === "LAPTOP_DISCONNECTED");

test("#146 2: a later gateway drop splits a candidate's own disconnect at the drop: the time before keeps its risk", () => {
  const { store, rows, t0 } = gatewayRoom();
  const [cheat, ...rest] = rows;
  const own = t0 + 60_000;
  cheat.session.connectivity = "offline";
  store.recordServerEvent(cheat.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, own);
  for (let t = own; t <= own + 10 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  const before = cheat.session.risk?.score ?? 0;
  assert.ok(before > 0);
  const drop = own + 10 * 60_000 + 5_000;
  for (const r of rest) { r.session.connectivity = "offline"; store.recordServerEvent(r.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, drop); }
  for (let t = drop; t <= drop + 30_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  assert.ok(cheat.attempt.offline?.confirmed, "confirmed by the drop");
  const eps = disconnects(cheat.session);
  const mine = eps.find((e) => e.details?.outage === undefined)!;
  assert.ok(mine && mine.startedAt === own && mine.endedAt === drop, "its own part ends at the drop start");
  assert.ok(eps.some((e) => e.details?.outage === "gateway" && e.startedAt === drop), "the outage part is recorded apart");
  assert.ok((cheat.session.risk?.score ?? 0) > 0, "the time before the drop still carries risk");
});

test("#146 4: a server-scope EXAM_OUTAGE_CONFIRMED records no counts (they span other organisations)", () => {
  const { store, rows, t0 } = gatewayRoom();
  const drop = t0 + 60_000;
  for (const r of rows) { r.session.connectivity = "offline"; store.recordServerEvent(r.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, drop); }
  settleAssessments(store, drop);
  const events = rows.flatMap((r) => (r.session.timeline ?? []).filter((e) => e.event_type === "EXAM_OUTAGE_CONFIRMED"));
  assert.equal(events.length, rows.length);
  for (const e of events) {
    assert.equal(e.details?.scope, "server");
    assert.equal(e.details?.offline, undefined);
    assert.equal(e.details?.active, undefined);
  }
});

function single(t0: number) {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "D1", "D", { camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  store.importRoster(ctx, exam.id, [{ student_external_id: "d1", display_name: "D" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "dev");
  const session = store.sessions.get(laptop.session_id)!;
  Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
  const attempt: ExamAttempt = { id: "d1", enrollmentId: enrollment.id, sessionId: session.id, startedAt: t0, deadline: t0 + 3600_000, version: 0,
    answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: t0 };
  store.examAttempts.set(enrollment.id, attempt);
  return { store, session, attempt };
}

test("#147 3: a laptop still offline past a restart's reconnect window is flagged LAPTOP_DISCONNECTED from the window's end", () => {
  const t0 = Date.now() - 30 * 60_000;
  const { store, session, attempt } = single(t0);
  settleAssessments(store, t0);
  session.connectivity = "offline";
  store.noteConnection(session.id, false, "socket_closed", t0 + 1_000);
  const fresh = structuredClone(attempt);
  store.examAttempts.set(fresh.enrollmentId, fresh);
  store.serverAliveAt = t0 + 2_000;
  const restartAt = t0 + 5 * 60_000;
  settleAssessments(store, restartAt);
  signalsTick(store, restartAt);
  assert.equal(fresh.offline?.confirmed, true);
  for (let at = restartAt + 1_000; at <= restartAt + 15 * 60_000; at += 30_000) { settleAssessments(store, at); signalsTick(store, at); }
  assert.notEqual(fresh.offline?.confirmed, true);
  const [episode] = disconnects(session);
  assert.ok(episode, "flagged");
  assert.ok(episode.startedAt >= restartAt + 120_000 - 1_000, "counted from the end of the reconnect window, not during it");
});

test("#148 2: offline across a server stall and past the reconnect window is flagged", () => {
  const { store, rows, t0 } = gatewayRoom();
  const [cheat] = rows;
  const T = t0 + 60_000;
  for (let t = t0; t < T; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  cheat.session.connectivity = "offline"; store.recordServerEvent(cheat.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, T);
  settleAssessments(store, T + 20_000, T - 5_000);
  for (let t = T + 20_000; t <= T + 20 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  assert.equal(disconnects(cheat.session).length, 1);
  assert.ok((cheat.session.risk?.score ?? 0) > 0);
});

test("#148 2 control: the same offline time with no stall is flagged too", () => {
  const { store, rows, t0 } = gatewayRoom();
  const [cheat] = rows;
  const T = t0 + 60_000;
  cheat.session.connectivity = "offline"; store.recordServerEvent(cheat.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, T);
  for (let t = T; t <= T + 20 * 60_000; t += 5_000) { settleAssessments(store, t); triageTick(store, t); }
  assert.equal(disconnects(cheat.session).length, 1);
});

test("#147 3: a laptop back online within the reconnect window is never flagged", () => {
  const t0 = Date.now() - 30 * 60_000;
  const { store, session, attempt } = single(t0);
  settleAssessments(store, t0);
  session.connectivity = "offline";
  store.noteConnection(session.id, false, "socket_closed", t0 + 1_000);
  store.serverAliveAt = t0 + 2_000;
  const fresh = structuredClone(attempt);
  store.examAttempts.set(fresh.enrollmentId, fresh);
  const restartAt = t0 + 5 * 60_000;
  settleAssessments(store, restartAt);
  for (let at = restartAt; at <= restartAt + 60_000; at += 10_000) { settleAssessments(store, at); signalsTick(store, at); }
  session.connectivity = "online";
  store.noteConnection(session.id, true, undefined, restartAt + 61_000);
  for (let at = restartAt + 70_000; at <= restartAt + 10 * 60_000; at += 30_000) { settleAssessments(store, at); signalsTick(store, at); }
  assert.equal(disconnects(session).length, 0);
});

// ---------------------------------------------------------------- item 3: late findings for erased candidates

function erasedRoom(how: "erased" | "purged") {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  store.markStepUp(staff.raw);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "FND", "Findings", { camera: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "c0", display_name: "C0" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  const start = Date.now() - 10 * 60_000;
  session.desired = session.observed = "IN_EXAM"; store.syncExamClock(session.id, start);
  session.desired = session.observed = "ENDED"; store.syncExamClock(session.id, Date.now() - 5 * 60_000);
  if (how === "erased") {
    dropSessionRecords(store, new Set([session.id]));
    session.evidencePurgedAt = Date.now(); enrollment.erasedAt = Date.now();
  } else {
    store.privacy.purged[session.id] = { at: Date.now(), batchId: "b" };
  }
  const f: FindingInput = { finding_id: "f-late", episode_id: "e-late", session_id: session.id, type: "PHONE_ON_DESK", phase: "instant",
    confidence: 0.95, started_at: start + 60_000, ended_at: start + 62_000, evidence: [], detector: { name: "objects", version: "1" } };
  return { store, exam, session, f };
}

test("#146 3: a late finding for an erased candidate is refused for good and stores nothing", () => {
  const { store, exam, session, f } = erasedRoom("erased");
  assert.equal(session.examSpans, undefined, "erasure drops the exam spans");
  const problem = findingProblem(store, exam.id, f);
  assert.equal(problem?.code, "SESSION_ERASED");
  assert.equal(problem?.status, 409, "a status the worker drops for good (ai_worker control.py)");
  assert.throws(() => ingestFinding(store, exam.id, f), (e: { code?: string }) => e.code === "SESSION_ERASED");
  assert.equal(session.ai, undefined, "no AI data recreated");
  assert.equal(session.risk, undefined);
  assert.equal([...store.triageItems.values()].filter((i) => i.sessionId === session.id).length, 0);
});

test("#146 3: a late finding for a session whose evidence was purged is refused, even inside its spans", () => {
  const { store, exam, session, f } = erasedRoom("purged");
  assert.ok(session.examSpans?.length, "spans still there");
  assert.equal(findingProblem(store, exam.id, f)?.code, "SESSION_ERASED");
});
