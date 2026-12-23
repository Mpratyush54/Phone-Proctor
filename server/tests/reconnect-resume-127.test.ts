import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { WebSocket } from "ws";
import { startGateway } from "../src/gateway.js";
import { Store } from "../src/store.js";
import { startAssessmentForSession } from "../src/assessment.js";
import { SIGNAL_TIMING, signalsTick } from "../src/signals.js";

/**
 * #127 item 1: a clean laptop reconnect resumes the candidate without an invigilator.
 * Clean: the same device credential the candidate's exam is bound to, the agent's journal
 * replayed up to what it reports (`wal_through`), and the agent reporting that the lost
 * connection is the only thing wrong (`resume_ready`, capabilities the policy needs).
 * Anything else stays DEGRADED for an invigilator, as before.
 */

const PAPER = { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false,
  questions: [{ type: "written" as const, prompt: "Q-A" }, { type: "written" as const, prompt: "Q-B" }] };

function started() {
  const store = new Store("reconnect-127");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "R127-" + randomUUID().slice(0, 8), "Reconnect", { camera: true, prechecks: false });
  store.assessments.set(exam.id, PAPER);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s0", display_name: "Cand" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-r127");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera", "screen"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
  store.candidateAccess.set(enrollment.id, { codeHash: "used", codeExpires: 0, browserHash: "joined", browserExpires: Date.now() + 3_600_000, deviceId: laptop.device_credential_id });
  session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
  startAssessmentForSession(store, session.id, true);
  const attempt = store.examAttempts.get(enrollment.id)!;
  assert.ok(attempt, "attempt started");
  // The laptop dropped: the server saw the socket close.
  session.connectivity = "offline";
  store.noteConnection(session.id, false, "laptop connection closed");
  return { store, ctx, exam, enrollment, laptop, session, attempt };
}

async function gateway(store: Store) {
  const server = startGateway(store, { listen: false });
  const url = await new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`ws://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`)));
  return { url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

type Cred = { session_id: string; device_credential_id: string; refresh_token: string };

/** An agent socket that collects every message; `next(type)` waits for one of that type. */
async function agent(url: string, cred: Cred) {
  const ws = new WebSocket(url);
  const inbox: Record<string, any>[] = [];
  const waiters: Array<{ type: string; resolve: (m: Record<string, any>) => void }> = [];
  ws.on("message", (d) => {
    const msg = JSON.parse(String(d));
    const i = waiters.findIndex((w) => w.type === msg.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg); else inbox.push(msg);
  });
  await new Promise((r) => ws.once("open", r));
  const next = (type: string, ms = 1500) => {
    const i = inbox.findIndex((m) => m.type === type);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise<Record<string, any> | undefined>((resolve) => {
      const w = { type, resolve };
      waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); resolve(undefined); } }, ms);
    });
  };
  const sendMsg = (m: unknown) => ws.send(JSON.stringify(m));
  sendMsg({ v: 1, type: "hello", payload: {} });
  assert.equal((await next("hello-ok"))?.type, "hello-ok");
  sendMsg({ v: 1, type: "resume", payload: cred });
  const resumed = await next("resumed");
  assert.ok(resumed, "resumed");
  const event = async (seq: number) => {
    sendMsg({ v: 1, type: "event", seq_no: seq, batch_id: `${cred.session_id}:${seq}`, payload_hash: String(seq).padStart(64, "0"),
      payload: { event_type: "METRICS", gaze_h: 0, observed_at: Date.now() / 1000 } });
    const ack = await next("ack");
    assert.ok(ack, `ack ${seq}`);
    return ack!;
  };
  const status = async (payload: Record<string, unknown>) => {
    sendMsg({ v: 1, type: "agent-status", payload: { observed_lifecycle_state: "DEGRADED", allowed_capabilities: ["camera", "screen"], observation_mode: "desktop-v1", ...payload } });
    return next("agent-status-ok");
  };
  return { ws, resumed: resumed!, next, send: sendMsg, event, status, close: () => ws.close() };
}

test("#127 a clean reconnect resumes automatically once the journal is replayed", async () => {
  const f = started();
  const g = await gateway(f.store);
  try {
    const a = await agent(g.url, f.laptop);
    assert.equal(a.resumed.payload.observed_lifecycle_state, "DEGRADED", "the reconnect itself still records the interruption");
    // The agent journaled 3 events before the drop: it reports them and replays them after the status.
    assert.ok(await a.status({ resume_ready: true, wal_through: 3 }));
    assert.equal(await a.next("command", 300), undefined, "no resume before the replay is complete");
    assert.equal(f.session.observed, "DEGRADED");
    await a.event(1); await a.event(2);
    assert.equal(await a.next("command", 300), undefined, "still replaying");
    await a.event(3);
    const command = await a.next("command");
    assert.equal(command?.payload.type, "EXAM_RESUME", "the server resumes the candidate by itself");
    assert.equal(command?.payload.control_generation, f.session.controlGen);
    a.send({ v: 1, type: "command-result", payload: { command_id: command!.payload.command_id, ok: true, observed_lifecycle_state: "IN_EXAM" } });
    assert.ok(await a.next("command-result-ok"));
    assert.equal(f.session.observed, "IN_EXAM", "back in the exam without an invigilator");
    // Recorded: the timeline says it was automatic and how long the laptop was DEGRADED.
    const resumed = (f.session.timeline ?? []).find((e) => e.event_type === "LAPTOP_AUTO_RESUMED");
    assert.ok(resumed, "auto resume on the timeline");
    assert.equal(typeof (resumed!.details as { degraded_ms?: unknown }).degraded_ms, "number");
    assert.ok(f.store.audit.some((row) => row.action === "command:EXAM_RESUME" && (row.payload as { source?: string }).source === "auto_resume"), "audited as automatic");
    // Offline credit is unchanged: an unconfirmed outage still waits for staff.
    assert.equal(f.attempt.offline?.confirmed, undefined, "the outage is not confirmed by an automatic resume");
    a.close();
  } finally { await g.close(); }
});

test("#127 an agent that does not report resume_ready (older agent, or still unhealthy) waits for an invigilator", async () => {
  const f = started();
  const g = await gateway(f.store);
  try {
    const a = await agent(g.url, f.laptop);
    assert.ok(await a.status({}));
    await a.event(1);
    assert.equal(await a.next("command", 400), undefined);
    assert.equal(f.session.observed, "DEGRADED");
    // Not healthy: the screen the policy needs is missing (allowed capabilities without screen).
    const policy = f.store.capturePolicy(f.exam.id);
    if (policy.screen) {
      assert.ok(await a.status({ allowed_capabilities: ["camera"], resume_ready: true, wal_through: 1 }));
      assert.equal(await a.next("command", 400), undefined, "missing capability: no automatic resume");
    }
    assert.equal(f.store.pendingCommands(f.session.id).length, 0, "nothing queued for the laptop");
    a.close();
  } finally { await g.close(); }
});

test("#127 an unhealthy report after the reconnect cancels the automatic resume for this outage", async () => {
  const f = started();
  const g = await gateway(f.store);
  try {
    const a = await agent(g.url, f.laptop);
    assert.ok(await a.status({ resume_ready: true, wal_through: 2 }));
    assert.ok(await a.status({ resume_ready: false, wal_through: 2 }), "the agent then reports a real problem");
    await a.event(1); await a.event(2);
    assert.equal(await a.next("command", 400), undefined);
    assert.ok(await a.status({ resume_ready: true, wal_through: 2 }), "healthy again later");
    assert.equal(await a.next("command", 400), undefined, "no longer a clean reconnect: an invigilator decides");
    assert.equal(f.session.observed, "DEGRADED");
    assert.equal(f.store.pendingCommands(f.session.id).length, 0, "nothing queued for the laptop");
    a.close();
  } finally { await g.close(); }
});

test("#127 a different laptop credential never resumes the candidate by itself", async () => {
  const f = started();
  // A second laptop enrolled for the same candidate: authenticated, but not the device the exam is bound to.
  const other = f.store.redeemEnrollment(f.store.issueToken(f.ctx, f.enrollment.id).token, "fp-other");
  assert.equal(other.session_id, f.session.id);
  const g = await gateway(f.store);
  try {
    const a = await agent(g.url, other);
    assert.ok(await a.status({ resume_ready: true, wal_through: 0 }));
    assert.equal(await a.next("command", 400), undefined);
    assert.equal(f.session.observed, "DEGRADED");
    assert.equal(f.store.pendingCommands(f.session.id).length, 0, "nothing queued for the laptop");
    a.close();
  } finally { await g.close(); }
});

test("#127 a laptop that reported DEGRADED itself before the drop is not resumed automatically", async () => {
  const f = started();
  f.session.observed = "DEGRADED"; // e.g. its camera failed during the exam
  f.store.syncExamClock(f.session.id);
  const g = await gateway(f.store);
  try {
    const a = await agent(g.url, f.laptop);
    assert.ok(await a.status({ resume_ready: true, wal_through: 0 }));
    assert.equal(await a.next("command", 400), undefined);
    assert.equal(f.session.observed, "DEGRADED");
    assert.equal(f.store.pendingCommands(f.session.id).length, 0, "nothing queued for the laptop");
    a.close();
  } finally { await g.close(); }
});

test("#127 the DEGRADED duration stays a signal: a resume after more than 30 s still raises LAPTOP_DEGRADED", async () => {
  const f = started();
  const g = await gateway(f.store);
  try {
    const a = await agent(g.url, f.laptop);
    const t = Date.now();
    signalsTick(f.store, t);
    assert.ok(await a.status({ resume_ready: true, wal_through: 1 }));
    // The replay took longer than the grace period.
    signalsTick(f.store, t + SIGNAL_TIMING.degradedGraceMs + 1_000);
    await a.event(1);
    const command = await a.next("command");
    a.send({ v: 1, type: "command-result", payload: { command_id: command!.payload.command_id, ok: true, observed_lifecycle_state: "IN_EXAM" } });
    await a.next("command-result-ok");
    assert.equal(f.session.observed, "IN_EXAM");
    signalsTick(f.store, t + SIGNAL_TIMING.degradedGraceMs + 2_000);
    const episodes = (f.session.ai?.episodes ?? []).filter((e) => e.type === "LAPTOP_DEGRADED");
    assert.equal(episodes.length, 1, "the long DEGRADED stretch is recorded");
    assert.ok(episodes[0].endedAt, "and closed by the automatic resume");
    a.close();
  } finally { await g.close(); }
});
