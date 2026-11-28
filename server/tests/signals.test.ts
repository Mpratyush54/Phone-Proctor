import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import pg from "pg";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { closePool } from "../src/db/pool.js";
import { upsertTriageItem } from "../src/db/persist.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import {
  FINDING_LABELS, FINDING_TYPES, RISK, WORKER_FINDING_TYPES, claimItem, evaluateSession, findingSchema, listQueue, mintWorkerCredential,
  resolveItem, triageDue, triageTick, type Episode, type FindingType,
} from "../src/triage.js";
import {
  SIGNAL_TIMING, aiWorkerStatus, noteExamWindowSignal, noteIntegrityHint, noteWorkerPoll,
} from "../src/signals.js";
import { grantConsent } from "./helpers/consent.js";

/**
 * #115 gap 2 and #118: laptop integrity hints, exam-page signals, stream and device loss and AI
 * worker liveness become triage findings that reach the invigilator queue.
 */

const SECRET = "test-livekit-secret-that-is-long-enough-000";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET,
  WORKER_SERVICE_TOKEN: "w".repeat(20) + "-worker-service-token-0001" } as const;

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, ctx: store.lookupStaff(session.raw)! };
}

function fixture(candidates = 1, policy: Record<string, unknown> = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" }) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "SIG", "Signals exam", policy);
  store.importRoster(ctx, exam.id, Array.from({ length: candidates }, (_, i) => ({ student_external_id: `s${i}`, display_name: `Candidate ${i + 1}` })));
  store.openExam(ctx, exam.id);
  const sessions = [...store.enrollments.values()].map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    // #123: integrity hints need the laptop.integrity notice.
    grantConsent(store, session.id, laptop.device_credential_id);
    session.desired = session.observed = "IN_EXAM";
    return session;
  });
  const invigilator = addStaff(store, orgId, "invig", ["invigilator"]);
  store.assignStaff(ctx, exam.id, invigilator.id, "invigilator");
  return { store, orgId, ctx, exam, sessions, session: sessions[0], invigilator };
}

const CLEAN = { monitor_count: 1, remote_session: false, remote_tools: [], hypervisor: false, virtual_cameras: [], capture_excluded_windows: [], errors: [] };
type Hints = Record<string, unknown>;
let seq = 0;
/** One INTEGRITY_HINT event as the laptop sends it (agent/remote.py poll_integrity). */
function hint(f: ReturnType<typeof fixture>, hints: Hints, at: number, changed?: string[], sessionId = f.session.id) {
  const payload = { event_type: "INTEGRITY_HINT", capability: "workspace", hints: { ...CLEAN, ...hints }, changed: changed ?? Object.keys({ ...CLEAN, ...hints }) };
  // Every earlier event has arrived (the contiguous ACK cursor covers this one).
  f.store.cursors.set(sessionId, ++seq);
  return noteIntegrityHint(f.store, sessionId, seq, payload, at);
}
const episodes = (f: ReturnType<typeof fixture>, type?: FindingType, sessionId = f.session.id) =>
  (f.store.sessions.get(sessionId)!.ai?.episodes ?? []).filter((e) => !type || e.type === type);
const openOf = (f: ReturnType<typeof fixture>, type: FindingType) => episodes(f, type).filter((e) => e.endedAt === undefined);

// ---------------------------------------------------------------- contract

test("client and server signal finding types have a weight, a plain label, and stay out of the AI worker's schema", () => {
  const added = ["MULTI_MONITOR", "REMOTE_CONTROL", "VM", "VIRTUAL_CAMERA", "HIDDEN_OVERLAY", "EXAM_WINDOW_LEFT", "CLIPBOARD_ATTEMPT",
    "HINTS_UNAVAILABLE", "HINTS_INCONSISTENT", "PHONE_LOST", "PHONE_UNPAIRED", "LAPTOP_DISCONNECTED", "STREAM_LOST"];
  for (const type of added) {
    assert.ok((FINDING_TYPES as readonly string[]).includes(type), type);
    assert.ok(!(WORKER_FINDING_TYPES as readonly string[]).includes(type), `${type} is not a worker finding`);
    assert.ok(RISK.severity[type as FindingType].weight > 0);
    assert.ok(FINDING_LABELS[type as FindingType].length > 5);
    assert.doesNotMatch(FINDING_LABELS[type as FindingType], /cheat|suspicious|violation|fraud/i, "neutral wording");
  }
  const now = Date.now();
  const worker = { finding_id: "finding-001", episode_id: "episode-001", session_id: "00000000-0000-4000-8000-000000000000", type: "MULTI_MONITOR",
    phase: "instant", confidence: 1, started_at: now, detector: { name: "x", version: "1" } };
  assert.equal(findingSchema.safeParse(worker).success, false, "the AI worker cannot report a laptop hint");
  assert.equal(findingSchema.safeParse({ ...worker, type: "FACE_ABSENT" }).success, true);
  // Phone loss and unpairing mid-exam queue at once.
  assert.equal(RISK.severity.PHONE_LOST.immediate, true);
  assert.equal(RISK.severity.PHONE_UNPAIRED.immediate, true);
});

test("the OpenAPI contract enumerates every finding type and documents the queue and the exam-page signal", () => {
  const yaml = readFileSync(new URL("../../contracts/v1/openapi.yaml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const block = /\n    FindingType:\n[\s\S]*?enum: \[([^\]]+)\]/.exec(yaml);
  assert.ok(block, "components.schemas.FindingType");
  assert.deepEqual(block[1].split(",").map((t) => t.trim()).sort(), [...FINDING_TYPES].sort());
  for (const path of ["/api/v1/exams/{id}/queue:", "/api/v1/candidate/signal:"]) assert.ok(yaml.includes(`\n  ${path}\n`), path);
  for (const kind of ["hidden", "visible", "fullscreen_left", "fullscreen_entered", "clipboard_blocked"]) assert.match(yaml, new RegExp(`kind:[^\\n]*${kind}`));
});

// ---------------------------------------------------------------- integrity hints

test("integrity hints open findings with their details; a window under the exam app's name is reported (#124)", () => {
  const f = fixture();
  const t = Date.now();
  hint(f, {
    monitor_count: 2, remote_tools: ["anydesk.exe"], hypervisor: true, virtual_cameras: ["OBS Virtual Camera"],
    capture_excluded_windows: [{ title: "Notes", process: "overlay.exe", affinity: 17 }],
  }, t);
  const types = new Set(episodes(f).map((e) => e.type));
  assert.deepEqual([...types].sort(), ["HIDDEN_OVERLAY", "MULTI_MONITOR", "REMOTE_CONTROL", "VIRTUAL_CAMERA", "VM"]);
  for (const e of episodes(f)) {
    assert.equal(e.endedAt, undefined, `${e.type} is open while the condition holds`);
    assert.equal(e.startedAt, t);
    assert.equal(e.source, "laptop");
  }
  assert.deepEqual(openOf(f, "MULTI_MONITOR")[0].details, { monitors: 2 });
  assert.deepEqual(openOf(f, "REMOTE_CONTROL")[0].details, { tools: ["anydesk.exe"], remote_session: false });
  assert.deepEqual(openOf(f, "VIRTUAL_CAMERA")[0].details, { cameras: ["OBS Virtual Camera"] });
  assert.deepEqual(openOf(f, "HIDDEN_OVERLAY")[0].details, { windows: ["overlay.exe"] });
  const flags = (f.session.timeline ?? []).filter((e) => e.event_type === "AI_FLAG");
  assert.ok(flags.some((e) => e.details?.type === "HIDDEN_OVERLAY" && (e.details?.details as { windows: string[] }).windows[0] === "overlay.exe"));

  const g = fixture();
  hint(g, { capture_excluded_windows: [{ title: "Exam", process: "phone-proctor.exe", affinity: 17 }, { title: "Exam", process: "Phone-Proctor-Preview.exe", affinity: 1 }] }, t);
  // The agent leaves out its own windows by process tree (agent/integrity.py); a name is never a whitelist.
  assert.deepEqual(openOf(g, "HIDDEN_OVERLAY")[0].details, { windows: ["phone-proctor.exe", "Phone-Proctor-Preview.exe"], impersonation: true });
  const h = fixture();
  hint(h, { remote_session: true }, t);
  assert.deepEqual(openOf(h, "REMOTE_CONTROL")[0].details, { tools: [], remote_session: true });
});

test("a hint episode closes when later hints clear it; flapping within the debounce window stays one episode", () => {
  const f = fixture();
  const t = Date.now();
  hint(f, { monitor_count: 2 }, t);
  hint(f, { monitor_count: 1 }, t + 20_000, ["monitor_count"]);
  hint(f, { monitor_count: 2 }, t + 40_000, ["monitor_count"]);
  hint(f, { monitor_count: 1 }, t + 60_000, ["monitor_count"]);
  triageTick(f.store, t + 60_000 + SIGNAL_TIMING.hintCloseAfterMs - 1);
  assert.equal(episodes(f, "MULTI_MONITOR").length, 1);
  assert.equal(openOf(f, "MULTI_MONITOR").length, 1, "still open until the clear has held for the debounce window");
  assert.equal(triageDue(f.store, t + 60_000 + SIGNAL_TIMING.hintCloseAfterMs), true);
  triageTick(f.store, t + 60_000 + SIGNAL_TIMING.hintCloseAfterMs);
  const [only] = episodes(f, "MULTI_MONITOR");
  assert.equal(only.endedAt, t + 60_000, "the episode ends when the condition cleared");
  // The condition coming back later is a new episode.
  hint(f, { monitor_count: 3 }, t + 200_000, ["monitor_count"]);
  assert.equal(episodes(f, "MULTI_MONITOR").length, 2);
  assert.deepEqual(openOf(f, "MULTI_MONITOR")[0].details, { monitors: 3 });
});

test("an unknown hint value neither opens nor closes a finding", () => {
  const f = fixture();
  const t = Date.now();
  hint(f, { monitor_count: 2 }, t);
  hint(f, { monitor_count: "unknown", errors: ["monitor_count: OSError"] }, t + 20_000, ["monitor_count", "errors"]);
  triageTick(f.store, t + 20_000 + SIGNAL_TIMING.hintCloseAfterMs + 1);
  assert.equal(openOf(f, "MULTI_MONITOR").length, 1);
  const g = fixture();
  hint(g, { monitor_count: "unknown", remote_tools: "unknown" }, t);
  assert.equal(episodes(g).filter((e) => e.type !== "HINTS_UNAVAILABLE").length, 0);
});

test("hints that report nothing, stop while the laptop is online, or never arrive are noted as HINTS_UNAVAILABLE", () => {
  const t = Date.now();
  // Every probe failed.
  const f = fixture();
  hint(f, Object.fromEntries(Object.keys(CLEAN).filter((k) => k !== "errors").map((k) => [k, "unknown"])), t);
  assert.equal(openOf(f, "HINTS_UNAVAILABLE").length, 1);
  assert.equal(openOf(f, "HINTS_UNAVAILABLE")[0].details?.reason, "probe_failed");
  hint(f, {}, t + 30_000);
  assert.equal(openOf(f, "HINTS_UNAVAILABLE").length, 0, "a hint with real values closes it");

  // The stream stops while the session is live.
  const g = fixture();
  hint(g, {}, t);
  triageTick(g.store, t + 60_000);
  assert.equal(episodes(g, "HINTS_UNAVAILABLE").length, 0);
  assert.equal(triageDue(g.store, t + SIGNAL_TIMING.hintStaleMs + 1), true);
  triageTick(g.store, t + SIGNAL_TIMING.hintStaleMs + 1);
  const stale = openOf(g, "HINTS_UNAVAILABLE")[0];
  assert.equal(stale?.details?.reason, "stopped");
  assert.equal(stale.startedAt, t + SIGNAL_TIMING.hintStaleMs, "starts when the stream became overdue");
  // A keep-alive (no changes) restarts the stream.
  hint(g, {}, t + SIGNAL_TIMING.hintStaleMs + 5_000, []);
  assert.equal(openOf(g, "HINTS_UNAVAILABLE").length, 0);

  // A laptop that is offline is a disconnect, not a missing hint stream.
  const h = fixture();
  hint(h, {}, t);
  h.session.connectivity = "offline";
  triageTick(h.store, t + SIGNAL_TIMING.hintStaleMs * 2);
  assert.equal(episodes(h, "HINTS_UNAVAILABLE").length, 0);

  // Nothing ever arrives after the session went live.
  const k = fixture();
  triageTick(k.store, t);
  triageTick(k.store, t + SIGNAL_TIMING.hintFirstMs - 1);
  assert.equal(episodes(k, "HINTS_UNAVAILABLE").length, 0);
  triageTick(k.store, t + SIGNAL_TIMING.hintFirstMs + 1);
  assert.equal(openOf(k, "HINTS_UNAVAILABLE")[0]?.details?.reason, "not_received");

  // A paused session is not watched.
  const p = fixture();
  p.session.desired = p.session.observed = "PAUSED";
  triageTick(p.store, t);
  triageTick(p.store, t + SIGNAL_TIMING.hintStaleMs * 2);
  assert.equal(episodes(p, "HINTS_UNAVAILABLE").length, 0);
});

test("contradictory hints are noted: impossible values or a change the laptop did not list", () => {
  const t = Date.now();
  const f = fixture();
  hint(f, { monitor_count: 1 }, t);
  hint(f, { monitor_count: 1 }, t + 60_000, []);
  assert.equal(episodes(f, "HINTS_INCONSISTENT").length, 0, "an unchanged keep-alive is consistent");
  hint(f, { monitor_count: 2 }, t + 120_000, []);
  const [noted] = episodes(f, "HINTS_INCONSISTENT");
  assert.ok(noted, "a value changed but the changed list is empty");
  assert.deepEqual(noted.details, { fields: ["monitor_count"] });
  assert.equal(openOf(f, "MULTI_MONITOR").length, 1, "the reported value still counts");

  const g = fixture();
  hint(g, { monitor_count: -3, remote_tools: "anydesk" }, t);
  assert.deepEqual(episodes(g, "HINTS_INCONSISTENT")[0]?.details, { fields: ["monitor_count", "remote_tools"] });
  assert.equal(episodes(g, "MULTI_MONITOR").length + episodes(g, "REMOTE_CONTROL").length, 0, "invalid values are not used");
  // The same bad values every minute are noted once per ten minutes.
  for (let minute = 1; minute <= 9; minute++) hint(g, { monitor_count: -3, remote_tools: "anydesk" }, t + minute * 60_000, []);
  assert.equal(episodes(g, "HINTS_INCONSISTENT").length, 1);
  hint(g, { monitor_count: -3, remote_tools: "anydesk" }, t + 10 * 60_000, []);
  assert.equal(episodes(g, "HINTS_INCONSISTENT").length, 2);
});

test("INTEGRITY_HINT events reach triage through event ingest, in sequence order", () => {
  const f = fixture();
  const send = (seqNo: number, hints: Hints, changed: string[]) => {
    const payload = { event_type: "INTEGRITY_HINT", capability: "workspace", hints: { ...CLEAN, ...hints }, changed };
    return f.store.ingestEvent(f.session.id, seqNo, `batch-${seqNo}`, createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload);
  };
  send(1, {}, Object.keys(CLEAN));
  // Seq 3 (a keep-alive after seq 2 changed the value) arrives before seq 2.
  send(3, { monitor_count: 2 }, []);
  assert.equal(openOf(f, "MULTI_MONITOR").length, 1);
  assert.equal(episodes(f, "HINTS_INCONSISTENT").length, 0, "a gap in delivery is not a contradiction");
  // Seq 2 arrives late: it is older than the hint already applied and changes nothing.
  send(2, { monitor_count: 2, virtual_cameras: ["OBS Virtual Camera"] }, ["monitor_count", "virtual_cameras"]);
  assert.equal(episodes(f, "VIRTUAL_CAMERA").length, 0);
  send(4, { monitor_count: 2 }, []);
  assert.equal(episodes(f, "HINTS_INCONSISTENT").length, 0);
  send(5, { monitor_count: 1 }, []);
  assert.equal(episodes(f, "HINTS_INCONSISTENT").length, 1, "in order, an unlisted change is a contradiction");
});

test("hints for a session that is not taking the exam do not open findings", () => {
  const f = fixture();
  f.session.desired = f.session.observed = "READY";
  hint(f, { monitor_count: 2 }, Date.now());
  assert.equal(episodes(f).length, 0);
});

// ---------------------------------------------------------------- exam page signals

test("leaving the exam page counts only beyond a short grace period, and ends when the candidate returns", () => {
  const f = fixture();
  const t = Date.now();
  noteExamWindowSignal(f.store, f.session.id, "hidden", t);
  noteExamWindowSignal(f.store, f.session.id, "visible", t + SIGNAL_TIMING.windowGraceMs - 1_000);
  triageTick(f.store, t + 60_000);
  assert.equal(episodes(f, "EXAM_WINDOW_LEFT").filter((e) => e.details?.reason !== "brief").length, 0, "a glance away within the grace period opens no episode");
  assert.equal(episodes(f, "EXAM_WINDOW_LEFT").filter((e) => e.details?.reason === "brief").length, 1, "only an instant in the timeline (#128)");

  const u = t + 100_000;
  noteExamWindowSignal(f.store, f.session.id, "fullscreen_left", u);
  assert.equal(triageDue(f.store, u + SIGNAL_TIMING.windowGraceMs), true);
  triageTick(f.store, u + SIGNAL_TIMING.windowGraceMs);
  const [left] = openOf(f, "EXAM_WINDOW_LEFT");
  assert.equal(left.startedAt, u, "the episode starts when the page was left");
  assert.deepEqual(left.details, { how: ["fullscreen_left"] });
  noteExamWindowSignal(f.store, f.session.id, "hidden", u + 10_000);
  noteExamWindowSignal(f.store, f.session.id, "fullscreen_entered", u + 20_000);
  assert.equal(openOf(f, "EXAM_WINDOW_LEFT").length, 1, "still hidden");
  noteExamWindowSignal(f.store, f.session.id, "visible", u + 30_000);
  triageTick(f.store, u + 30_000 + SIGNAL_TIMING.windowCloseAfterMs);
  const away = episodes(f, "EXAM_WINDOW_LEFT").filter((e) => e.details?.reason !== "brief");
  assert.equal(away[0].endedAt, u + 30_000);
  assert.equal(away.length, 1);
});

test("copy and paste attempts are grouped into one CLIPBOARD_ATTEMPT episode with a count", () => {
  const f = fixture();
  const t = Date.now();
  for (const dt of [0, 10_000, 50_000]) noteExamWindowSignal(f.store, f.session.id, "clipboard_blocked", t + dt);
  const [group] = episodes(f, "CLIPBOARD_ATTEMPT");
  assert.equal(episodes(f, "CLIPBOARD_ATTEMPT").length, 1);
  assert.equal(group.details?.attempts, 3);
  assert.equal(group.startedAt, t);
  assert.equal(group.endedAt, t + 50_000);
  noteExamWindowSignal(f.store, f.session.id, "clipboard_blocked", t + 50_000 + SIGNAL_TIMING.clipboardMergeMs + 1);
  assert.equal(episodes(f, "CLIPBOARD_ATTEMPT").length, 2);
});

// ---------------------------------------------------------------- queue

test("sustained laptop hints reach the queue with plain details, not raw JSON", () => {
  const f = fixture();
  const t = Date.now();
  hint(f, { capture_excluded_windows: [{ title: "Notes", process: "overlay.exe", affinity: 17 }], remote_tools: ["anydesk.exe"] }, t);
  triageTick(f.store, t + 2 * 60_000);
  const queue = listQueue(f.store, f.invigilator.ctx, f.exam.id, "open", t + 2 * 60_000);
  assert.equal(queue.items.length, 1);
  const [item] = queue.items;
  assert.deepEqual([...item.types].sort(), ["HIDDEN_OVERLAY", "REMOTE_CONTROL"]);
  assert.match(item.reason, /hidden from screen capture/);
  const overlay = item.findings.find((x) => x.type === "HIDDEN_OVERLAY")!;
  assert.equal(overlay.source, "laptop");
  assert.deepEqual(overlay.details, { windows: ["overlay.exe"] });
  assert.equal(overlay.ended_at, null);
});

test("open signal episodes close when the session ends", () => {
  const f = fixture();
  const t = Date.now();
  hint(f, { monitor_count: 2 }, t);
  f.session.desired = f.session.observed = "ENDED";
  assert.equal(triageDue(f.store, t + 5_000), true);
  triageTick(f.store, t + 5_000);
  assert.equal(openOf(f, "MULTI_MONITOR").length, 0);
});

// ---------------------------------------------------------------- stream and device loss (#118)

function pairPhone(f: ReturnType<typeof fixture>) {
  const id = "phone-" + f.session.id.slice(0, 8);
  f.store.devices.set(id, { id, enrollmentId: f.session.enrollmentId, kind: "phone", familyId: "fam-" + id });
  return id;
}

test("unpairing the phone mid-exam opens a high queue item at once", () => {
  const f = fixture();
  const phone = pairPhone(f);
  f.store.unpairPhone(f.session.id, phone);
  const [ep] = openOf(f, "PHONE_UNPAIRED");
  assert.ok(ep);
  const queue = listQueue(f.store, f.invigilator.ctx, f.exam.id);
  assert.equal(queue.items[0]?.severity, "high");
  assert.ok(queue.items[0].types.includes("PHONE_UNPAIRED"));
  // A phone polling again closes it.
  f.store.notePhoneSeen(f.session.id, "another-phone", Date.now() + 1_000);
  assert.equal(openOf(f, "PHONE_UNPAIRED").length, 0);

  const g = fixture();
  g.session.desired = g.session.observed = "READY";
  g.store.unpairPhone(g.session.id, pairPhone(g));
  assert.equal(episodes(g).length, 0, "before the exam, unpairing is not a finding");
});

test("a lost phone during the exam opens a high item; the phone coming back closes it", () => {
  const f = fixture();
  pairPhone(f);
  const t = Date.now();
  f.session.phoneSeenAt = t - 30_000;
  f.store.sweepPhones(t);
  assert.equal(openOf(f, "PHONE_LOST").length, 1);
  assert.equal(listQueue(f.store, f.invigilator.ctx, f.exam.id).items[0]?.severity, "high");
  f.store.notePhoneSeen(f.session.id, "phone", t + 5_000);
  assert.equal(episodes(f, "PHONE_LOST")[0].endedAt, t + 5_000);
});

test("a laptop disconnect becomes a finding only beyond the grace period", () => {
  const f = fixture();
  const t = Date.now();
  f.store.noteConnection(f.session.id, false, "socket_closed", t);
  triageTick(f.store, t + SIGNAL_TIMING.disconnectGraceMs - 1);
  assert.equal(episodes(f, "LAPTOP_DISCONNECTED").length, 0);
  triageTick(f.store, t + SIGNAL_TIMING.disconnectGraceMs);
  assert.equal(openOf(f, "LAPTOP_DISCONNECTED")[0]?.startedAt, t);
  f.session.connGen = 2;
  f.store.noteConnection(f.session.id, true, "socket_opened", t + 60_000);
  assert.equal(episodes(f, "LAPTOP_DISCONNECTED")[0].endedAt, t + 60_000);

  const g = fixture();
  g.store.noteConnection(g.session.id, false, "socket_closed", t);
  g.session.connGen = 2;
  g.store.noteConnection(g.session.id, true, "socket_opened", t + 5_000);
  triageTick(g.store, t + SIGNAL_TIMING.disconnectGraceMs * 3);
  assert.equal(episodes(g, "LAPTOP_DISCONNECTED").length, 0, "a short blip is not a finding");
});

test("a lost webcam, screen or phone desk-view stream becomes STREAM_LOST after a grace period; the room view is not watched", () => {
  const f = fixture();
  const t = Date.now();
  f.store.recordServerEvent(f.session.id, "STREAM_LOST", { kind: "laptop", source: "screen_share", stream: "laptop:screen_share" }, t);
  f.store.recordServerEvent(f.session.id, "STREAM_LOST", { kind: "phone", source: "camera", stream: "phone:camera" }, t);
  f.store.recordServerEvent(f.session.id, "STREAM_LOST", { kind: "phone", source: "front", stream: "phone:front" }, t);
  triageTick(f.store, t + SIGNAL_TIMING.streamGraceMs);
  const lost = openOf(f, "STREAM_LOST");
  assert.deepEqual(lost.map((e) => e.details?.stream).sort(), ["laptop:screen_share", "phone:camera"], "the desk view is watched (#124)");
  f.store.recordServerEvent(f.session.id, "STREAM_RESTORED", { stream: "laptop:screen_share", lost_ms: 40_000 }, t + 40_000);
  assert.equal(episodes(f, "STREAM_LOST").find((e) => e.details?.stream === "laptop:screen_share")!.endedAt, t + 40_000);
});

// ---------------------------------------------------------------- speech combinations (#118)

const ep = (patch: Partial<Episode>): Episode => ({ id: Math.random().toString(36).slice(2), type: "FACE_ABSENT", confidence: 0.8, startedAt: 0, evidence: [],
  detector: "t", detectorVersion: "1", receivedAt: 0, ...patch });

test("speech with looking away or an absent face queues; sustained speech alone queues; brief speech alone does not", () => {
  const t = Date.now();
  const run = (list: Episode[]) => {
    const f = fixture();
    f.session.ai = { episodes: list.map((e) => ({ ...e, receivedAt: t })), seen: [] };
    return evaluateSession(f.store, f.session, t);
  };
  const speech = ep({ type: "SPEECH_DETECTED", startedAt: t - 20_000, endedAt: t - 5_000, confidence: 0.6 });
  assert.equal(run([speech]), undefined, "brief speech alone does not queue");
  assert.ok(run([speech, ep({ type: "LOOKING_AWAY_PATTERN", startedAt: t - 15_000, endedAt: t - 15_000, confidence: 0.6 })]), "speech + looking away");
  assert.ok(run([speech, ep({ type: "FACE_ABSENT", startedAt: t - 12_000, endedAt: t - 8_000, confidence: 0.6 })]), "speech + face absent");
  assert.ok(run([ep({ type: "SPEECH_DETECTED", startedAt: t - 2 * 60_000 - 1_000, confidence: 0.5 })]), "speech open for over two minutes");
  assert.equal(run([ep({ type: "SPEECH_DETECTED", startedAt: t - 60_000, confidence: 0.5 })]), undefined);
});

// ---------------------------------------------------------------- AI worker liveness (#118)

test("no AI worker poll for 30 s during a live exam raises an exam-wide alarm and its own queue item", () => {
  const f = fixture(2);
  const t = Date.now() - 100_000; // the live-wall snapshot reads the real clock
  triageTick(f.store, t);
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t).state, "ok");
  noteWorkerPoll(f.store, f.exam.id, t + 10_000);
  triageTick(f.store, t + 10_000 + SIGNAL_TIMING.workerSilentMs);
  assert.equal(listQueue(f.store, f.invigilator.ctx, f.exam.id, "open", t + 40_000).items.filter((i) => i.kind === "system").length, 0);
  assert.equal(triageDue(f.store, t + 10_000 + SIGNAL_TIMING.workerSilentMs + 1), true);
  triageTick(f.store, t + 10_000 + SIGNAL_TIMING.workerSilentMs + 1);
  const status = aiWorkerStatus(f.store, f.exam.id, t + 41_001);
  assert.equal(status.state, "down");
  assert.equal(status.last_seen_at, t + 10_000);
  const system = listQueue(f.store, f.invigilator.ctx, f.exam.id, "open", t + 41_001).items.filter((i) => i.kind === "system");
  assert.equal(system.length, 1, "one item for the exam, not one per candidate");
  assert.equal(system[0].severity, "high");
  assert.match(system[0].reason, /automatic checks/i);
  // #125: no duration frozen into the text; the console words it from the alarm's start.
  assert.doesNotMatch(system[0].reason, /\d+ s\b/);
  assert.deepEqual(system[0].alarm, { kind: "worker_silent", since: t + 10_000, recovered_at: null });
  triageTick(f.store, t + 60_000);
  assert.equal([...f.store.triageItems.values()].filter((i) => i.kind === "system").length, 1, "no duplicate while still down");
  assert.ok((f.store.snapshot(f.exam.id) as { ai_worker?: { state: string } }).ai_worker?.state === "down", "the live wall sees the alarm");

  // The worker comes back: the alarm clears and the item says so, waiting for acknowledgement.
  noteWorkerPoll(f.store, f.exam.id, t + 70_000);
  triageTick(f.store, t + 70_000);
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t + 70_000).state, "ok");
  const item = [...f.store.triageItems.values()].find((i) => i.kind === "system")!;
  assert.equal(item.status, "open");
  assert.match(item.reason, /running again/i);
  assert.equal(listQueue(f.store, f.invigilator.ctx, f.exam.id, "open", t + 70_000).items.find((i) => i.kind === "system")?.alarm?.recovered_at, t + 70_000);
  claimItem(f.store, f.invigilator.ctx, f.exam.id, item.id, t + 71_000);
  resolveItem(f.store, f.invigilator.ctx, f.exam.id, item.id, { action: "dismiss" }, t + 72_000);
  assert.equal(item.status, "resolved", "acknowledging an exam-wide alarm needs no reason");
});

test("worker liveness is not watched without live sessions or for exams without live media", () => {
  const t = Date.now();
  const f = fixture();
  f.session.desired = f.session.observed = "READY";
  triageTick(f.store, t);
  triageTick(f.store, t + 5 * 60_000);
  assert.equal(aiWorkerStatus(f.store, f.exam.id, t + 5 * 60_000).state, "idle");
  assert.equal([...f.store.triageItems.values()].length, 0);
  const g = fixture(1, { camera: true, screen: true, microphone: false, media_transport: "upload" });
  triageTick(g.store, t);
  triageTick(g.store, t + 5 * 60_000);
  assert.equal([...g.store.triageItems.values()].filter((i) => i.kind === "system").length, 0);
});

test("GET /worker/state records the worker's poll", async () => {
  const f = fixture();
  const server = http.createServer(createApp(loadConfig(ENV), f.store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
    const response = await fetch(`${base}/exams/${f.exam.id}/worker/state`, { headers: { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}` } });
    assert.equal(response.status, 200);
    const status = aiWorkerStatus(f.store, f.exam.id, Date.now());
    assert.ok(status.last_seen_at && Date.now() - status.last_seen_at < 5_000);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /candidate/signal feeds the queue: leaving and returning, with only leaving counted", async () => {
  const store = new Store("signals-candidate-test");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "WIN", "Exam window", { camera: true });
  store.assessments.set(exam.id, { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: true, questions: [{ type: "written", prompt: "Explain." }] });
  store.importRoster(ctx, exam.id, [{ student_external_id: "candidate", display_name: "Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "test-device");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  const server = createApp(loadConfig({ NODE_ENV: "test" }), store).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  try {
    const desktop = await fetch(`${base}/desktop/${session.id}/open`, { method: "POST", headers: {
      authorization: `Bearer ${laptop.refresh_token}`, "x-device-credential-id": laptop.device_credential_id } });
    const desktopHeaders = { "x-exam-desktop": (await desktop.json()).desktop_proof, "content-type": "application/json" };
    const code = await (await fetch(`${base}/exams/${exam.id}/candidate-codes`, { method: "POST",
      headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" }, body: JSON.stringify({ enrollmentId: enrollment.id }) })).json();
    const joined = await fetch(`${base}/candidate/join`, { method: "POST", headers: desktopHeaders, body: JSON.stringify({ code: code.code }) });
    const cookie = joined.headers.get("set-cookie")!.split(";")[0];
    const csrf = (await joined.json()).csrf;
    session.desired = session.observed = "IN_EXAM";
    const attempt = { enrollmentId: enrollment.id, sessionId: session.id, startedAt: Date.now(), deadline: Date.now() + 30 * 60_000,
      version: 0, answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {} };
    store.examAttempts.set(enrollment.id, attempt);
    const signal = (kind: string) => fetch(`${base}/candidate/signal`, { method: "POST", headers: { ...desktopHeaders, cookie, "x-candidate-csrf": csrf }, body: JSON.stringify({ kind }) });
    assert.equal((await signal("hidden")).status, 204);
    triageTick(store, Date.now() + SIGNAL_TIMING.windowGraceMs + 1_000);
    assert.equal((session.ai?.episodes ?? []).filter((e) => e.type === "EXAM_WINDOW_LEFT").length, 1);
    assert.equal((await signal("visible")).status, 204);
    assert.equal(session.signals?.window?.hidden, undefined);
    assert.deepEqual(attempt.signals, { hidden: 1, fullscreen_left: 0, clipboard_blocked: 0 }, "returning is not counted");
    assert.equal((await signal("teleported")).status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("PostgreSQL: an exam-wide system item is stored without a session; other kinds still need one", async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return t.skip("Set TEST_DATABASE_URL to a disposable database");
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  await runMigrations(url);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  t.after(async () => {
    await admin.end();
    await closePool();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
  });
  const now = Date.now();
  const item = { id: randomUUID(), orgId: randomUUID(), examId: randomUUID(), sessionId: "", kind: "system", severity: "high",
    reason: "Automatic checks have stopped", types: [], episodeIds: [], evidence: [], riskAtCreation: 0, status: "open", createdAt: now, updatedAt: now };
  await upsertTriageItem(item);
  const row = (await admin.query("SELECT kind, session_id FROM triage_item WHERE id = $1", [item.id])).rows[0];
  assert.deepEqual(row, { kind: "system", session_id: null });
  await assert.rejects(upsertTriageItem({ ...item, id: randomUUID(), kind: "alert" }), /triage_item_session_by_kind/);
});
