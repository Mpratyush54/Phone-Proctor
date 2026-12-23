import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { applyWebhook, roomName } from "../src/media.js";
import { reconcileRoom } from "../src/media-reconcile.js";
import type { ListedParticipant } from "../src/media-revoke.js";
import { MEDIA_OUTAGE, SIGNAL_TIMING, aiWorkerStatus, noteWorkerPoll, signalsDue } from "../src/signals.js";
import { FINDING_LATE_MS, findingProblem, listQueue, riskScore, triageTick, type FindingInput } from "../src/triage.js";
import { settleAssessments, MASS_OUTAGE, type ExamAttempt } from "../src/assessment.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * #144 outage alerts (round-9 availability judge): L1 media-server outage, G1 gateway outage,
 * F1 late findings, S1 worker reshard.
 */

// ---------------------------------------------------------------- L1: media-server outage

function liveRoom(n: number) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "LKO", "LiveKit outage", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: "c" + i, display_name: "C" + i })));
  const t = Date.now() - 10 * 60_000;
  const listing: ListedParticipant[] = [];
  const sessions = [...store.enrollments.values()].map((enrollment, i) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp" + i);
    const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
    const session = store.sessions.get(laptop.session_id)!;
    grantConsent(store, session.id, laptop.device_credential_id);
    grantConsent(store, session.id, phone.device_credential_id);
    session.desired = session.observed = "IN_EXAM";
    session.connectivity = "online";
    const laptopId = `${session.id}:${laptop.device_credential_id}:laptop`;
    const phoneId = `${session.id}:${phone.device_credential_id}:phone`;
    for (const [identity, participant, track, source, name] of [[laptopId, "PA_l" + i, "TR_cam" + i, "CAMERA", undefined], [laptopId, "PA_l" + i, "TR_scr" + i, "SCREEN_SHARE", undefined],
      [phoneId, "PA_p" + i, "TR_back" + i, "CAMERA", "phone-back"]] as const) {
      applyWebhook(store, { event: "track_published", id: `${track}-pub`, createdAt: t / 1000, room: { name: roomName(exam.id) },
        participant: { identity, sid: participant }, track: { source, sid: track, ...(name ? { name } : {}) } }, t);
    }
    listing.push({ identity: laptopId, sid: "PA_l" + i, tracks: [{ sid: "TR_cam" + i, source: "CAMERA" }, { sid: "TR_scr" + i, source: "SCREEN_SHARE" }] },
      { identity: phoneId, sid: "PA_p" + i, tracks: [{ sid: "TR_back" + i, source: "CAMERA", name: "phone-back" }] });
    return { session, laptopId, phoneId, i };
  });
  triageTick(store, t + 1_000);
  return { store, ctx, exam, sessions, listing, t };
}

const perCandidate = (store: Store, after: number) => [...store.triageItems.values()].filter((i) => i.sessionId && i.kind === "alert" && i.createdAt >= after);
const mediaAlarms = (store: Store) => [...store.triageItems.values()].filter((i) => i.kind === "system" && i.alarm?.kind === "media_outage");

test("#144 L1 a LiveKit restart raises one exam-wide alarm and no per-candidate STREAM_LOST alerts or risk", () => {
  const { store, ctx, exam, sessions, t } = liveRoom(25);
  // LiveKit crashed and came back empty: the next reconcile pass lists an empty room. Clients take ~40 s to republish.
  const listed = t + 60_000;
  reconcileRoom(store, exam.id, [], listed);
  for (let now = listed; now <= listed + 40_000; now += 1_000) triageTick(store, now);
  assert.equal(perCandidate(store, listed).length, 0, "no per-candidate alert for a media-server outage");
  const alarms = mediaAlarms(store);
  assert.equal(alarms.length, 1, "one exam-wide alarm");
  assert.equal(alarms[0].sessionId, "");
  assert.equal(alarms[0].status, "open");
  assert.equal(alarms[0].alarm!.recoveredAt, undefined);
  assert.ok(alarms[0].alarm!.since >= listed - 1_000 && alarms[0].alarm!.since <= listed, "dated from the first loss");
  assert.ok(sessions.every(({ session }) => (session.risk?.score ?? 0) === 0), "no candidate carries risk for it");
  assert.ok(sessions.every(({ session }) => !(session.ai?.episodes ?? []).some((e) => e.type === "STREAM_LOST" && e.endedAt === undefined)),
    "no open STREAM_LOST episode");
  // Nothing left to do while it lasts: no write every tick.
  assert.equal(signalsDue(store, listed + 41_000), false);
  // The console gets the alarm's facts.
  const view = listQueue(store, ctx, exam.id, "open", listed + 41_000).items.find((i) => i.kind === "system");
  assert.deepEqual(view?.alarm, { kind: "media_outage", since: alarms[0].alarm!.since, recovered_at: null, ended: null });
});

test("#144 L1 the alarm clears when streams return; a candidate still dark is flagged on its own after the settle time", () => {
  const { store, exam, sessions, listing, t } = liveRoom(25);
  const listed = t + 60_000;
  reconcileRoom(store, exam.id, [], listed);
  for (let now = listed; now <= listed + 40_000; now += 1_000) triageTick(store, now);
  // Everyone but candidate 0 republishes (same track SIDs, as the reconcile listing shows them).
  const back = listed + 41_000;
  const dark = sessions[0];
  reconcileRoom(store, exam.id, listing.filter((p) => p.identity !== dark.laptopId && p.identity !== dark.phoneId), back);
  const opensAt = back + MEDIA_OUTAGE.settleMs + SIGNAL_TIMING.streamGraceMs;
  for (let now = back; now < opensAt - 1_000; now += 1_000) triageTick(store, now);
  assert.equal(perCandidate(store, listed).length, 0, "clients get the settle time to publish again before anyone is flagged");
  for (let now = opensAt - 1_000; now <= opensAt + 5_000; now += 1_000) triageTick(store, now);
  const alarm = mediaAlarms(store)[0];
  assert.ok(alarm.alarm!.recoveredAt !== undefined && alarm.alarm!.recoveredAt >= back, "the alarm shows the recovery");
  const flagged = perCandidate(store, listed);
  assert.deepEqual(flagged.map((i) => i.sessionId), [dark.session.id], "only the candidate whose streams stayed away is flagged");
  assert.ok(flagged[0].types.includes("STREAM_LOST"), "flagged for the lost stream");
  const lost = dark.session.ai!.episodes.filter((e) => e.type === "STREAM_LOST");
  assert.ok(lost.length > 0 && lost.every((e) => e.startedAt >= alarm.alarm!.recoveredAt!), "the loss counts from the recovery, not the outage");
  assert.ok(sessions.slice(1).every(({ session }) => !(session.ai?.episodes ?? []).some((e) => e.type === "STREAM_LOST" && !e.details?.outage)),
    "the others have no STREAM_LOST of their own");
});

test("#144 L1 one candidate losing a stream is still flagged as before, with no exam-wide alarm", () => {
  const { store, exam, sessions, t } = liveRoom(25);
  const at = t + 60_000;
  const { session, phoneId, i } = sessions[3];
  applyWebhook(store, { event: "participant_left", id: "left-1", createdAt: at / 1000, room: { name: roomName(exam.id) }, participant: { identity: phoneId, sid: "PA_p" + i } }, at);
  for (let now = at; now <= at + 20_000; now += 1_000) triageTick(store, now);
  const flagged = perCandidate(store, at);
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].sessionId, session.id);
  assert.equal(flagged[0].severity, "high", "the desk view lost queues high at once");
  assert.equal(mediaAlarms(store).length, 0);
});

test("#144 L1 a few candidates dropping together in a large room stay individual flags", () => {
  const { store, exam, sessions, t } = liveRoom(25);
  const at = t + 60_000;
  for (const { phoneId, i } of sessions.slice(0, MEDIA_OUTAGE.minSessions - 1)) {
    applyWebhook(store, { event: "participant_left", id: "left-" + i, createdAt: at / 1000, room: { name: roomName(exam.id) }, participant: { identity: phoneId, sid: "PA_p" + i } }, at);
  }
  for (let now = at; now <= at + 20_000; now += 1_000) triageTick(store, now);
  assert.equal(perCandidate(store, at).length, MEDIA_OUTAGE.minSessions - 1);
  assert.equal(mediaAlarms(store).length, 0);
});

// #146 item 1: an episode that opened before the alarm is never zeroed (it ends there with its risk), and
// the alarm needs server-side evidence: 25 candidates (over the scope floor) instead of 10.
test("#144 L1 an outage declared after some episodes opened ends them with their risk; the rest are not flagged", () => {
  const { store, exam, sessions, t } = liveRoom(25);
  const at = t + 60_000;
  // The first three lose their desk view; the others follow 20 s later (past the 15 s grace).
  const drop = (from: number, to: number, when: number) => {
    for (const { phoneId, i } of sessions.slice(from, to)) {
      applyWebhook(store, { event: "participant_left", id: "left-" + i, createdAt: when / 1000, room: { name: roomName(exam.id) }, participant: { identity: phoneId, sid: "PA_p" + i } }, when);
    }
  };
  drop(0, 3, at);
  for (let now = at; now < at + 20_000; now += 1_000) triageTick(store, now);
  assert.equal(perCandidate(store, at).length, 3, "three individual losses are flagged");
  drop(3, 25, at + 20_000);
  for (let now = at + 20_000; now <= at + 50_000; now += 1_000) triageTick(store, now);
  assert.equal(mediaAlarms(store).length, 1);
  for (const { session } of sessions.slice(0, 3)) {
    const lost = session.ai!.episodes.filter((e) => e.type === "STREAM_LOST");
    assert.ok(lost.length && lost.every((e) => e.endedAt !== undefined && e.details?.outage === undefined), "ended at the alarm, not marked as the outage");
    assert.ok(riskScore(session.ai!.episodes, at + 50_000).score > 0, "the time before the alarm keeps its risk (#146)");
  }
  assert.equal(perCandidate(store, at + 20_000).length, 0, "the rest are not flagged");
});

// ---------------------------------------------------------------- G1: gateway-wide outage

function gatewayRoom() {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "GW", "GW", { camera: true, prechecks: false, rescan_after_offline_seconds: 0 });
  const n = MASS_OUTAGE.minSessions + 5;
  store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: "s" + i, display_name: "S" + i })));
  store.openExam(ctx, exam.id);
  const t0 = Date.now() - 30 * 60_000;
  const rows = [...store.enrollments.values()].map((enrollment, i) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "d" + i);
    const session = store.sessions.get(laptop.session_id)!;
    Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
    const attempt: ExamAttempt = { id: "a" + i, enrollmentId: enrollment.id, sessionId: session.id, startedAt: t0, deadline: t0 + 3600_000, version: 0,
      answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: t0 };
    store.examAttempts.set(enrollment.id, attempt);
    return { session, attempt };
  });
  settleAssessments(store, t0);
  return { store, rows, t0, n };
}

const disconnected = (r: { session: { ai?: { episodes: { type: string }[] } } }) => (r.session.ai?.episodes ?? []).filter((e) => e.type === "LAPTOP_DISCONNECTED");

test("#144 G1 a server-confirmed gateway outage opens no LAPTOP_DISCONNECTED episode and no risk", () => {
  const { store, rows, t0 } = gatewayRoom();
  const drop = t0 + 60_000;
  for (const r of rows) { r.session.connectivity = "offline"; store.recordServerEvent(r.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, drop); }
  settleAssessments(store, drop);
  assert.ok(rows.every((r) => r.attempt.offline?.confirmed), "the clock treats it as a confirmed gateway-wide outage");
  for (let t = drop; t <= drop + 90_000; t += 5_000) triageTick(store, t);
  assert.equal(signalsDue(store, drop + 90_000), false, "nothing left to do while it lasts");
  for (const r of rows) { r.session.connectivity = "online"; store.recordServerEvent(r.session.id, "RECONNECTED", {}, drop + 90_000); }
  settleAssessments(store, drop + 90_000);
  triageTick(store, drop + 91_000);
  assert.equal(rows.filter((r) => disconnected(r).length).length, 0);
  assert.equal(rows.filter((r) => (r.session.risk?.score ?? 0) > 0).length, 0);
});

test("#144 G1 an outage confirmed after the episode opened closes it with reason outage and no risk", () => {
  const { store, rows, t0 } = gatewayRoom();
  const drop = t0 + 60_000;
  const [first, ...rest] = rows;
  first.session.connectivity = "offline";
  store.recordServerEvent(first.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, drop);
  settleAssessments(store, drop);
  for (let t = drop; t <= drop + 30_000; t += 5_000) triageTick(store, t);
  assert.equal(disconnected(first).length, 1, "alone, the drop is flagged after the grace period");
  assert.ok(!first.attempt.offline?.confirmed, "not confirmed alone");
  // The rest of the gateway follows within a heartbeat timeout: now it is a confirmed outage, back to the
  // first drop. (#146 item 2: a drop that starts later leaves the first candidate's own time before it
  // with its risk, security-146.test.ts; so the rest go down 30 s after the first here, not 41 s.)
  for (const r of rest) { r.session.connectivity = "offline"; store.recordServerEvent(r.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, drop + 30_000); }
  settleAssessments(store, drop + 30_000);
  assert.ok(first.attempt.offline?.confirmed, "confirmed now");
  triageTick(store, drop + 31_000);
  const [episode] = disconnected(first) as { endedAt?: number; details?: Record<string, unknown> }[];
  assert.ok(episode.endedAt !== undefined, "closed");
  assert.equal(episode.details?.outage, "gateway");
  assert.equal(first.session.risk?.score ?? 0, 0, "and its risk is gone");
  for (let t = drop + 45_000; t <= drop + 120_000; t += 5_000) triageTick(store, t);
  assert.equal(rest.filter((r) => disconnected(r).length).length, 0);
});

test("#144 G1 a single candidate's unconfirmed drop is still flagged with risk", () => {
  const { store, rows, t0 } = gatewayRoom();
  const drop = t0 + 60_000;
  const [first] = rows;
  first.session.connectivity = "offline";
  store.recordServerEvent(first.session.id, "DISCONNECTED", { reason: "heartbeat_timeout" }, drop);
  settleAssessments(store, drop);
  for (let t = drop; t <= drop + 90_000; t += 5_000) triageTick(store, t);
  assert.equal(disconnected(first).length, 1);
  assert.ok((first.session.risk?.score ?? 0) > 0, "carries risk");
});

test("#144 a worker cannot zero its own risk with an outage detail", () => {
  const episodes = [{ id: "e1", type: "PHONE_ON_DESK" as const, confidence: 0.9, startedAt: 0, endedAt: 60_000, evidence: [], detector: "x", detectorVersion: "1",
    receivedAt: 0, details: { outage: "media" } }];
  assert.ok(riskScore(episodes, 60_000).score > 0, "worker episodes keep their risk");
});

// ---------------------------------------------------------------- F1: late findings

function findingRoom() {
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
  const finding = (id: string, at: number, extra: Partial<FindingInput> = {}): FindingInput => ({ finding_id: "f-phone-" + id, episode_id: "e-phone-" + id,
    session_id: session.id, type: "PHONE_ON_DESK", phase: "instant", confidence: 0.95, started_at: at, ended_at: at + 2_000, evidence: [],
    detector: { name: "objects", version: "1" }, ...extra });
  return { store, ctx, exam, session, finding };
}

/** Enter the exam the way the gateway does: the lifecycle changes and the store hears of it (syncExamClock). */
function enter(store: Store, session: { id: string; desired: string; observed: string }, at: number) {
  session.desired = session.observed = "IN_EXAM";
  store.syncExamClock(session.id, at);
}

test("#144 F1 a finding observed in the exam but delivered after a pause or the end is accepted", () => {
  const { store, ctx, session, finding, exam } = findingRoom();
  const start = Date.now() - 10 * 60_000;
  enter(store, session, start);
  const observed = Date.now() - 90_000;
  assert.equal(findingProblem(store, exam.id, finding("0001", observed)), undefined, "accepted while the candidate is in the exam");
  store.acceptCommand(ctx, session.id, "EXAM_PAUSE", "pause-144", {});
  assert.equal(findingProblem(store, exam.id, finding("0001", observed)), undefined, "paused: observed while in the exam");
  store.acceptCommand(ctx, session.id, "EXAM_END", "end-144", {});
  assert.equal(findingProblem(store, exam.id, finding("0001", observed)), undefined, "ended: observed while in the exam");
});

test("#144 F1 a late finding dated outside every span in the exam is refused", () => {
  const { store, ctx, session, finding, exam } = findingRoom();
  const start = Date.now() - 10 * 60_000;
  const before = start - 60_000;
  const paused = Date.now() - 5 * 60_000;
  const resumed = Date.now() - 2 * 60_000;
  enter(store, session, start);
  session.desired = "PAUSED"; session.observed = "PAUSED"; store.syncExamClock(session.id, paused);
  enter(store, session, resumed);
  assert.deepEqual(session.examSpans, [{ from: start, to: paused }, { from: resumed }]);
  store.acceptCommand(ctx, session.id, "EXAM_PAUSE", "pause-144", {});
  const code = (at: number) => findingProblem(store, exam.id, finding(String(at), at))?.code;
  assert.equal(code(before), "SESSION_NOT_IN_EXAM", "before the exam");
  assert.equal(code(paused + 60_000), "SESSION_NOT_IN_EXAM", "during the pause");
  assert.equal(code(Date.now() + 30_000), "SESSION_NOT_IN_EXAM", "after the last span (and in the future)");
  assert.equal(code(start + 60_000), undefined, "in the first span");
  assert.equal(code(resumed + 10_000), undefined, "in the second span");
  // A start report of a new episode in a span is accepted too; an end report for an unknown episode outside one is not.
  assert.equal(findingProblem(store, exam.id, finding("s1", start + 1_000, { phase: "start", ended_at: undefined }))?.code, undefined);
  assert.equal(findingProblem(store, exam.id, finding("s2", paused + 30_000, { phase: "end", ended_at: paused + 32_000 }))?.code, "SESSION_NOT_IN_EXAM");
});

test("#144 F1 while in the exam, a finding dated in an earlier pause is refused", () => {
  const { store, session, finding, exam } = findingRoom();
  const start = Date.now() - 10 * 60_000;
  const paused = Date.now() - 5 * 60_000;
  const resumed = Date.now() - 2 * 60_000;
  enter(store, session, start);
  session.desired = "PAUSED"; session.observed = "PAUSED"; store.syncExamClock(session.id, paused);
  enter(store, session, resumed);
  assert.equal(findingProblem(store, exam.id, finding("p", paused + 60_000))?.code, "SESSION_NOT_IN_EXAM");
  assert.equal(findingProblem(store, exam.id, finding("n", Date.now() - 1_000))?.code, undefined);
});

test("#144 F1 a recently closed exam takes late findings from its spans; later it answers EXAM_CLOSED", () => {
  const { store, ctx, session, finding, exam } = findingRoom();
  const start = Date.now() - 10 * 60_000;
  enter(store, session, start);
  const observed = Date.now() - 60_000;
  store.acceptCommand(ctx, session.id, "EXAM_END", "end-144", {});
  store.closeExam(ctx, exam.id);
  const closed = store.exams.get(exam.id)!.closedAt!;
  assert.equal(findingProblem(store, exam.id, finding("late", observed), closed + 1_000), undefined, "just closed: accepted");
  // Outside every span: refused one by one (not EXAM_CLOSED, which would make the worker drop its whole outbox).
  assert.equal(findingProblem(store, exam.id, finding("out", start - 30_000), closed + 1_000)?.code, "SESSION_NOT_IN_EXAM");
  assert.equal(findingProblem(store, exam.id, finding("late", observed), closed + FINDING_LATE_MS + 1)?.code, "EXAM_CLOSED");
});

test("#144 F1 the lifecycle spans are bounded", () => {
  const { store, session } = findingRoom();
  let at = Date.now() - 6 * 3600_000;
  for (let i = 0; i < 200; i++) {
    enter(store, session, at += 1_000);
    session.desired = "PAUSED"; session.observed = "PAUSED"; store.syncExamClock(session.id, at += 1_000);
  }
  assert.ok(session.examSpans!.length <= 50, "bounded");
});

// ---------------------------------------------------------------- S1: worker reshard

function shardRoom() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "SHD", "Shards", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "c0", display_name: "C0" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, laptop.device_credential_id);
  session.desired = session.observed = "IN_EXAM"; session.connectivity = "online";
  const t0 = Date.now() - 10 * 60_000;
  let t = t0;
  for (; t < t0 + 5 * 60_000; t += 2_000) { noteWorkerPoll(store, exam.id, t, { index: 0, count: 2 }); noteWorkerPoll(store, exam.id, t, { index: 1, count: 2 }); triageTick(store, t); }
  return { store, exam, t };
}
const workerAlarms = (store: Store) => [...store.triageItems.values()].filter((i) => i.kind === "system" && i.alarm?.kind === "worker_silent");

test("#144 S1 scaling the worker from 2 to 3 shards raises no alarm", () => {
  const { store, exam, t } = shardRoom();
  assert.equal(aiWorkerStatus(store, exam.id, t).state, "ok");
  noteWorkerPoll(store, exam.id, t, { index: 0, count: 3 });
  triageTick(store, t + 100);
  assert.equal(aiWorkerStatus(store, exam.id, t + 100).state, "ok");
  // The other new shards start within a few seconds; old shards keep polling during the rollout.
  for (let now = t + 2_000; now <= t + 60_000; now += 2_000) {
    for (let index = 0; index < 3; index++) noteWorkerPoll(store, exam.id, now, { index, count: 3 });
    if (now < t + 20_000) { noteWorkerPoll(store, exam.id, now, { index: 0, count: 2 }); noteWorkerPoll(store, exam.id, now, { index: 1, count: 2 }); }
    triageTick(store, now);
  }
  assert.equal(workerAlarms(store).length, 0, "no exam-wide alarm for a reshard");
});

test("#144 S1 a new shard that never starts still raises the alarm, from the reshard", () => {
  const { store, exam, t } = shardRoom();
  for (let now = t; now <= t + 60_000; now += 2_000) {
    noteWorkerPoll(store, exam.id, now, { index: 0, count: 3 });
    noteWorkerPoll(store, exam.id, now, { index: 1, count: 3 });
    // The old generation keeps polling: it does not hide the missing new shard.
    noteWorkerPoll(store, exam.id, now, { index: 0, count: 2 });
    noteWorkerPoll(store, exam.id, now, { index: 1, count: 2 });
    triageTick(store, now);
  }
  const alarms = workerAlarms(store);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].alarm!.since, t, "silent from the reshard");
});

test("#144 S1 a rolled-back reshard returns to the old generation: no alarm left open", () => {
  const { store, exam, t } = shardRoom();
  noteWorkerPoll(store, exam.id, t, { index: 0, count: 3 });
  for (let now = t + 2_000; now <= t + 90_000; now += 2_000) {
    noteWorkerPoll(store, exam.id, now, { index: 0, count: 2 });
    noteWorkerPoll(store, exam.id, now, { index: 1, count: 2 });
    triageTick(store, now);
  }
  assert.equal(aiWorkerStatus(store, exam.id, t + 90_000).state, "ok");
  const alarms = workerAlarms(store);
  assert.ok(alarms.every((a) => a.alarm!.recoveredAt !== undefined), "any alarm in between has cleared");
});

test("#144 S1 every shard stopping still raises the alarm", () => {
  const { store, exam, t } = shardRoom();
  for (let now = t; now <= t + 40_000; now += 2_000) triageTick(store, now);
  assert.equal(aiWorkerStatus(store, exam.id, t + 40_000).state, "down");
  assert.equal(workerAlarms(store).length, 1);
});
