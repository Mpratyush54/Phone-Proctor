import { grantConsent } from "./helpers/consent.js";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import { accrueClock, HOLD_REVIEW_AFTER_MS, MASS_OUTAGE, settleAssessments, startAssessmentForSession } from "../src/assessment.js";
import { applyWebhook } from "../src/media.js";
import { signalsTick } from "../src/signals.js";
import { claimItem, DISMISSED_REQUEUE_MS, evaluateSession, ingestFinding, mintWorkerCredential, resolveItem, triageTick, type FindingInput } from "../src/triage.js";

/**
 * Regression tests for the round-2 red team (#124, redteam2/attack2.ts): a capture-excluded overlay
 * renamed to the exam app, the phone's desk view stopped, a collusive "mass outage" in a small exam,
 * and an alert dismissed while its episode stayed open.
 */

const PAPER = { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
  questions: [{ type: "written" as const, prompt: "Q-A" }, { type: "written" as const, prompt: "Q-B" }] };
const SECRET = "test-livekit-secret-that-is-long-enough-000";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET,
  WORKER_SERVICE_TOKEN: "w".repeat(20) + "-worker-service-token-0001" } as const;

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  return { id: user.id, ctx: store.lookupStaff(store.createStaffSession(orgId, user.id).raw)! };
}

/** One org; exams with `counts[i]` candidates each, all in the exam with a started attempt and a paired phone. */
function setup(policy: Record<string, unknown>, counts: number[] = [1], store = new Store()) {
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const invigilator = addStaff(store, orgId, "invig-" + randomUUID().slice(0, 6), ["invigilator"]);
  const exams = counts.map((n) => {
    const exam = store.createExam(ctx, "RT" + randomUUID().slice(0, 8), "Red team", policy);
    store.assessments.set(exam.id, PAPER);
    store.importRoster(ctx, exam.id, Array.from({ length: n }, (_, i) => ({ student_external_id: `s${i}`, display_name: `C${i}` })));
    store.openExam(ctx, exam.id);
    store.assignStaff(ctx, exam.id, invigilator.id, "invigilator");
    const cands = [...store.enrollments.values()].filter((e) => e.examId === exam.id).map((enrollment) => {
      const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
      const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
      const session = store.sessions.get(laptop.session_id)!;
      // #123: the server ignores hints and media without the candidate's recorded consent.
      grantConsent(store, laptop.session_id, laptop.device_credential_id); grantConsent(store, laptop.session_id, phone.device_credential_id);
      session.connectivity = "online";
      store.agentCapabilities.set(session.id, { allowed: ["camera", "screen"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
      store.candidateAccess.set(enrollment.id, { codeHash: "used", codeExpires: 0, browserHash: "x", browserExpires: Date.now() + 3_600_000, deviceId: laptop.device_credential_id });
      session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
      startAssessmentForSession(store, session.id, true);
      return { enrollment, laptop, phone, session, attempt: store.examAttempts.get(enrollment.id)! };
    });
    return { exam, cands };
  });
  return { store, ctx, invigilator, exams, exam: exams[0].exam, cands: exams[0].cands };
}

const timeline = (s: { timeline?: { event_type: string; details?: Record<string, unknown> }[] }) => s.timeline ?? [];
const alerts = (store: Store, sessionId?: string) =>
  [...store.triageItems.values()].filter((i) => i.kind === "alert" && (!sessionId || i.sessionId === sessionId));
const hints = (windows: unknown) => ({ event_type: "INTEGRITY_HINT", observed_at: Date.now() / 1000,
  hints: { monitor_count: 1, remote_session: false, remote_tools: [], hypervisor: false, virtual_cameras: [], capture_excluded_windows: windows } });

// ---------------------------------------------------------------- 1. overlay renamed to the exam app

test("#124.1 a capture-excluded overlay renamed to the exam app's process name is still reported, flagged as impersonation", () => {
  for (const process of ["cheat-overlay.exe", "Phone-Proctor.exe", "phone-proctor-preview.exe", "PHONE-PROCTOR"]) {
    const { store, cands: [c] } = setup({ camera: true, screen: true });
    store.ingestEvent(c.session.id, 1, randomUUID(), "a".repeat(64), hints([{ title: "ChatGPT answers", process }]));
    const t = Date.now() + 5 * 60_000;
    signalsTick(store, t); triageTick(store, t, 0);
    const held = c.session.signals?.conditions.HIDDEN_OVERLAY;
    assert.ok(held, `${process}: HIDDEN_OVERLAY held`);
    const episode = (c.session.ai?.episodes ?? []).find((e) => e.type === "HIDDEN_OVERLAY");
    assert.ok(episode, `${process}: an episode`);
    assert.deepEqual((episode.details as { windows: string[] }).windows, [process], "titles are never kept (#123)");
    const impersonating = process !== "cheat-overlay.exe";
    assert.equal(episode.details?.impersonation, impersonating ? true : undefined, `${process}: impersonation detail`);
    assert.equal(alerts(store, c.session.id).length, 1, `${process}: reaches the queue`);
  }
});

test("#124.1 the agent's impersonation flag is kept, and app-name-only hints (#123) still raise the overlay", () => {
  const { store, cands: [c] } = setup({ camera: true, screen: true });
  store.ingestEvent(c.session.id, 1, randomUUID(), "a".repeat(64), hints([{ process: "QtWebEngineProcess.exe", impersonation: true, affinity: 17 }]));
  const first = (c.session.ai?.episodes ?? []).find((e) => e.type === "HIDDEN_OVERLAY");
  assert.ok(first, "an episode");
  assert.equal(first.details?.impersonation, true);
  assert.deepEqual((first.details as { windows: string[] }).windows, ["QtWebEngineProcess.exe"]);

  const other = setup({ camera: true, screen: true });
  const d = other.cands[0];
  other.store.ingestEvent(d.session.id, 1, randomUUID(), "a".repeat(64), hints(["overlay.exe", "Phone-Proctor.exe"]));
  const episode = (d.session.ai?.episodes ?? []).find((e) => e.type === "HIDDEN_OVERLAY");
  assert.ok(episode, "a list of app names is accepted");
  assert.deepEqual((episode.details as { windows: string[] }).windows, ["overlay.exe", "Phone-Proctor.exe"]);
  assert.equal(episode.details?.impersonation, true);
});

test("#124.1 a hidden overlay impersonating the exam app reaches the queue at once; a plain one waits for the score", () => {
  for (const [process, immediate] of [["Phone-Proctor.exe", true], ["cheat-overlay.exe", false]] as const) {
    const { store, cands: [c] } = setup({ camera: true, screen: true });
    const t = Date.now();
    store.ingestEvent(c.session.id, 1, randomUUID(), "a".repeat(64), hints([{ title: "Answers", process }]));
    signalsTick(store, t); triageTick(store, t, 0);
    const items = alerts(store, c.session.id);
    assert.equal(items.length, immediate ? 1 : 0, `${process}: queued at once = ${immediate}`);
    if (immediate) assert.equal(items[0].severity, "high");
  }
});

// ---------------------------------------------------------------- 2. phone desk view stopped

const deskView = (store: Store, exam: { id: string }, c: ReturnType<typeof setup>["cands"][number], event: string, sid: string, at: number, name = "phone-back") =>
  applyWebhook(store, { event, id: "ev-" + randomUUID(), createdAt: at / 1000, room: { name: `exam-${exam.id}` },
    participant: { identity: `${c.session.id}:${c.phone.device_credential_id}:phone`, sid: "PA_1" }, track: { sid, source: "CAMERA", name } });

test("#124.2 the phone stopping its desk view mid-exam opens STREAM_LOST and queues a high item at once", () => {
  const { store, exam, cands: [c] } = setup({ camera: true, screen: true, phone_evidence: true, media_transport: "livekit" });
  const t = Date.now() - 60_000;
  deskView(store, exam, c, "track_published", "TR_back", t - 5_000);
  deskView(store, exam, c, "track_published", "TR_front", t - 5_000, "phone-front");
  assert.deepEqual(deskView(store, exam, c, "track_unpublished", "TR_back", t).recorded, ["STREAM_LOST"]);
  // Within the 15 s grace period a republish leaves no trace.
  signalsTick(store, t + 10_000);
  assert.equal((c.session.ai?.episodes ?? []).filter((e) => e.type === "STREAM_LOST").length, 0);
  signalsTick(store, t + 16_000);
  assert.ok(c.session.signals?.conditions["STREAM_LOST:phone:camera"], "the desk view is watched");
  const episode = (c.session.ai?.episodes ?? []).find((e) => e.type === "STREAM_LOST");
  assert.ok(episode, "a STREAM_LOST episode");
  assert.equal(episode.details?.stream, "phone:camera");
  const items = alerts(store, c.session.id);
  assert.equal(items.length, 1, "queued at once");
  assert.equal(items[0].severity, "high");
});

test("#124.2 a lost laptop webcam stream still waits for the score (only the desk view queues at once)", () => {
  const { store, exam, cands: [c] } = setup({ camera: true, screen: true, phone_evidence: true, media_transport: "livekit" });
  const t = Date.now() - 60_000;
  const laptop = (event: string, at: number) => applyWebhook(store, { event, id: "ev-" + randomUUID(), createdAt: at / 1000, room: { name: `exam-${exam.id}` },
    participant: { identity: `${c.session.id}:${c.laptop.device_credential_id}:laptop`, sid: "PA_L" }, track: { sid: "TR_cam", source: "CAMERA" } });
  laptop("track_published", t - 5_000);
  laptop("track_unpublished", t);
  signalsTick(store, t + 16_000);
  assert.ok((c.session.ai?.episodes ?? []).some((e) => e.type === "STREAM_LOST" && e.details?.stream === "laptop:camera"), "laptop camera loss is reported");
  assert.equal(alerts(store, c.session.id).filter((i) => i.severity === "high").length, 0);
});

test("#124.2 worker state says when the server itself reports the desk view lost (one source of truth)", async () => {
  const { store, exam, cands: [c] } = setup({ camera: true, screen: true, phone_evidence: true, media_transport: "livekit" });
  const server = http.createServer(createApp(loadConfig(ENV), store));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  const headers = { authorization: `Bearer ${mintWorkerCredential(store, exam).credential}` };
  const lost = async () => (await (await fetch(`${base}/exams/${exam.id}/worker/state`, { headers })).json()).sessions[0].desk_view_lost;
  try {
    assert.equal(await lost(), false, "never published: the worker's missing check owns it");
    const t = Date.now() - 60_000;
    deskView(store, exam, c, "track_published", "TR_back", t - 5_000);
    assert.equal(await lost(), false);
    deskView(store, exam, c, "track_unpublished", "TR_back", t);
    assert.equal(await lost(), true, "the server's STREAM_LOST owns it");
    deskView(store, exam, c, "track_published", "TR_back2", t + 1_000);
    assert.equal(await lost(), false, "restored");
  } finally { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
});

// ---------------------------------------------------------------- 3. collusive outage in a small exam

function dropTogether(store: Store, cands: { session: { id: string; connectivity: string } }[], at: number) {
  for (const c of cands) { c.session.connectivity = "offline"; store.noteConnection(c.session.id, false, "rt", at); }
}

test("#124.3 three colluding candidates of a 10-candidate exam are not a confirmed outage: per-session review", () => {
  const { store, cands } = setup({ camera: true, screen: true, rescan_after_offline_seconds: 0 }, [10]);
  const t0 = Date.now();
  settleAssessments(store, t0);
  dropTogether(store, cands.slice(0, 3), t0);
  const t1 = t0 + 85_000;
  signalsTick(store, t1); settleAssessments(store, t1); triageTick(store, t1, 0);
  for (const c of cands.slice(0, 3)) { c.session.connectivity = "online"; store.noteConnection(c.session.id, true, "rt", t1); }
  settleAssessments(store, t1 + 10);
  for (const c of cands.slice(0, 3)) {
    assert.equal(timeline(c.session).some((e) => e.event_type === "EXAM_OUTAGE_CONFIRMED"), false);
    assert.equal(c.attempt.creditedMs ?? 0, 0, "nothing credited without review");
    assert.equal(c.attempt.pendingCredits?.length, 1, "the time waits for staff approval");
    assert.ok([...store.triageItems.values()].some((i) => i.sessionId === c.session.id && i.types.includes("CLOCK_HOLD_REVIEW")), "per-session review item");
  }
});

test("#124.3 a whole small exam dropping together is still reviewed per session (no exam-scoped confirmation)", () => {
  const { store, cands } = setup({ camera: true, screen: true, rescan_after_offline_seconds: 0 }, [8]);
  const t0 = Date.now();
  settleAssessments(store, t0);
  dropTogether(store, cands, t0);
  assert.ok(cands.every((c) => c.attempt.hold?.reason === "device_offline" && c.attempt.hold.confirmed === undefined), "not confirmed");
});

test("#124.3 a gateway-wide drop across the org (at least 20 laptops and half of them) is confirmed and credited", () => {
  assert.ok(MASS_OUTAGE.minSessions >= 20 && MASS_OUTAGE.fraction >= 0.5, "floor");
  const { store, exams } = setup({ camera: true, screen: true, rescan_after_offline_seconds: 0 }, [15, 15]);
  const [a, b] = exams;
  const t0 = Date.now();
  settleAssessments(store, t0);
  // 19 offline across the org: below the absolute floor, although one exam is almost entirely offline.
  dropTogether(store, [...a.cands.slice(0, 15), ...b.cands.slice(0, 4)], t0);
  assert.ok([...a.cands, ...b.cands].every((c) => !c.attempt.hold?.confirmed), "19 < 20");
  dropTogether(store, b.cands.slice(4, 5), t0 + 1_000);
  const offline = [...a.cands, ...b.cands.slice(0, 5)];
  assert.ok(offline.every((c) => c.attempt.hold?.confirmed === true), "20 of 30 laptops offline together");
  assert.ok(offline.every((c) => timeline(c.session).some((e) => e.event_type === "EXAM_OUTAGE_CONFIRMED")), "confirmed on the timeline");
  assert.ok(b.cands.slice(5).every((c) => !c.attempt.hold), "the rest stay online");
  const before = offline[0].attempt.deadline;
  for (const c of offline) { c.session.connectivity = "online"; store.noteConnection(c.session.id, true, "rt", t0 + 301_000); }
  assert.equal(offline[0].attempt.deadline, before + 301_000, "credited automatically");
});

test("#124.3 20 offline but under half of all connected laptops is not confirmed", () => {
  const { store, cands } = setup({ camera: true, screen: true, rescan_after_offline_seconds: 0 }, [41]);
  const t0 = Date.now();
  settleAssessments(store, t0);
  dropTogether(store, cands.slice(0, 20), t0);
  assert.ok(cands.every((c) => !c.attempt.hold?.confirmed), "20 of 41 < 50 %");
  dropTogether(store, cands.slice(20, 21), t0 + 500);
  assert.ok(cands.slice(0, 21).every((c) => c.attempt.hold?.confirmed === true), "21 of 41 ≥ 50 %");
});

test("#124.3 a server outage (durable alive gap) still confirms a device that is offline when the server returns", () => {
  const { store, cands: [c] } = setup({ camera: true, screen: true, rescan_after_offline_seconds: 0 });
  const t0 = Date.now();
  c.attempt.lastAccruedAt = t0;
  const restarted = new Store();
  Object.assign(restarted, store);
  restarted.serverAliveAt = t0;
  c.session.connectivity = "offline";
  accrueClock(restarted, c.attempt, t0 + 60_000);
  assert.equal(c.attempt.hold?.reason, "device_offline");
  assert.equal(c.attempt.hold?.confirmed, true);
  void HOLD_REVIEW_AFTER_MS;
});

// ---------------------------------------------------------------- 4. dismissed while the episode stays open

let seq = 0;
function finding(sessionId: string, at: number, patch: Partial<FindingInput> = {}): FindingInput {
  seq += 1;
  return { finding_id: `f-124-${seq}-${randomUUID().slice(0, 8)}`, episode_id: `ep-124-${seq}-${randomUUID().slice(0, 8)}`, session_id: sessionId,
    type: "SCREEN_CODE_MISMATCH", phase: "start", confidence: 0.9, started_at: at, evidence: [], detector: { name: "rt", version: "1" }, ...patch };
}

function dismiss(f: ReturnType<typeof setup>, itemId: string, at: number) {
  claimItem(f.store, f.invigilator.ctx, f.exam.id, itemId, at);
  resolveItem(f.store, f.invigilator.ctx, f.exam.id, itemId, { action: "dismiss", reason: "Looked fine on the live view" }, at);
}

test("#124.4 an episode still open after its alert was dismissed re-queues after the cooldown, once per cooldown", () => {
  const f = setup({ camera: true, screen: true, phone_evidence: true, media_transport: "livekit" });
  const s = f.cands[0].session;
  const t0 = Date.now() - 60 * 60_000;
  const first = ingestFinding(f.store, f.exam.id, finding(s.id, t0), t0).item!;
  assert.equal(first.severity, "high");
  dismiss(f, first.id, t0 + 30_000);
  for (let t = t0 + 60_000; t < t0 + 30_000 + DISMISSED_REQUEUE_MS; t += 30_000) triageTick(f.store, t, 0);
  assert.equal(alerts(f.store, s.id).filter((i) => i.status === "open").length, 0, "no spam within the cooldown");
  const t1 = t0 + 30_000 + DISMISSED_REQUEUE_MS + 30_000;
  triageTick(f.store, t1, 0);
  const again = alerts(f.store, s.id).filter((i) => i.status === "open");
  assert.equal(again.length, 1, "re-queued after the cooldown");
  assert.ok(again[0].episodeIds.includes(first.episodeIds[0]), "for the same open episode");
  assert.ok(DISMISSED_REQUEUE_MS >= 5 * 60_000, "cooldown");
  dismiss(f, again[0].id, t1);
  for (let t = t1 + 30_000; t < t1 + DISMISSED_REQUEUE_MS; t += 30_000) triageTick(f.store, t, 0);
  assert.equal(alerts(f.store, s.id).filter((i) => i.status === "open").length, 0, "a second dismissal holds for another cooldown");
  triageTick(f.store, t1 + DISMISSED_REQUEUE_MS + 30_000, 0);
  assert.equal(alerts(f.store, s.id).filter((i) => i.status === "open").length, 1);
});

test("#124.4 an episode that ended before the cooldown does not come back after a dismissal", () => {
  const f = setup({ camera: true, screen: true, phone_evidence: true, media_transport: "livekit" });
  const s = f.cands[0].session;
  const t0 = Date.now() - 60 * 60_000;
  const start = finding(s.id, t0);
  const first = ingestFinding(f.store, f.exam.id, start, t0).item!;
  dismiss(f, first.id, t0 + 30_000);
  ingestFinding(f.store, f.exam.id, { ...start, finding_id: start.finding_id + "-end", phase: "end", ended_at: t0 + 60_000 }, t0 + 60_000);
  for (let t = t0 + 90_000; t < t0 + 3 * DISMISSED_REQUEUE_MS; t += 30_000) triageTick(f.store, t, 0);
  assert.equal(alerts(f.store, s.id).filter((i) => i.status === "open").length, 0);
});

test("#124.4 a dismissed episode whose severity rises re-queues before the cooldown", () => {
  const f = setup({ camera: true, screen: true, phone_evidence: true, media_transport: "livekit" });
  const s = f.cands[0].session;
  const t0 = Date.now() - 60 * 60_000;
  ingestFinding(f.store, f.exam.id, finding(s.id, t0, { type: "FACE_ABSENT", confidence: 1 }), t0);
  ingestFinding(f.store, f.exam.id, finding(s.id, t0, { type: "PHONE_VIEW_CHANGED", confidence: 1 }), t0);
  triageTick(f.store, t0 + 30_000, 0);
  const first = alerts(f.store, s.id).find((i) => i.status === "open");
  assert.equal(first?.severity, "medium");
  dismiss(f, first!.id, t0 + 30_000);
  evaluateSession(f.store, s, t0 + 35_000);
  assert.equal(alerts(f.store, s.id).filter((i) => i.status === "open").length, 0, "same severity: waits");
  triageTick(f.store, t0 + 90_000, 0);
  const rose = alerts(f.store, s.id).filter((i) => i.status === "open");
  assert.equal(rose.length, 1, "risen to high: re-queued");
  assert.equal(rose[0].severity, "high");
  dismiss(f, rose[0].id, t0 + 90_000);
  for (let t = t0 + 120_000; t < t0 + 90_000 + DISMISSED_REQUEUE_MS; t += 30_000) triageTick(f.store, t, 0);
  assert.equal(alerts(f.store, s.id).filter((i) => i.status === "open").length, 0, "already at high: nothing more until the cooldown");
});
