import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import { ingestFinding, listQueue, type FindingInput, type TriageItem } from "../src/triage.js";
import { grantConsent } from "./helpers/consent.js";

/** #134: display data for the console (queue order, flag streams, why stills are missing). */

const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "test-livekit-secret-that-is-long-enough-000" } as const;

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "UI", "UI exam", { camera: true, screen: true, microphone: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "c0", display_name: "Candidate 1" }, { student_external_id: "c1", display_name: "Candidate 2" }]);
  store.openExam(ctx, exam.id);
  const sessions = [...store.enrollments.values()].map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    session.desired = session.observed = "IN_EXAM";
    return { session, device: laptop.device_credential_id };
  });
  const user = store.upsertUser("invig@example.edu", "https://idp.example.edu", "invig", "invig");
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  store.roles.push({ orgId, userId: user.id, role: "invigilator" as Role });
  store.assignStaff(ctx, exam.id, user.id, "invigilator");
  const staff = store.createStaffSession(orgId, user.id);
  return { store, ctx, exam, sessions, headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf } };
}

const finding = (sessionId: string, patch: Partial<FindingInput> = {}): FindingInput => {
  const now = Date.now();
  return {
    finding_id: `f-${randomUUID()}`, episode_id: `ep-${randomUUID()}`, session_id: sessionId, type: "STREAM_STALLED", phase: "start", confidence: 0.8,
    started_at: now - 1_000, evidence: [{ track_sid: "TR_cam", stream: "laptop:camera", from: now - 1_000, to: now }],
    detector: { name: "stream_content", version: "1.0.0" }, details: { reason: "frozen" }, ...patch,
  };
};

test("#134 queue findings carry their stream, and exam-wide alarms list first", () => {
  const f = fixture();
  ingestFinding(f.store, f.exam.id, finding(f.sessions[0].session.id, { type: "SECOND_PERSON", details: undefined, confidence: 0.95 }));
  ingestFinding(f.store, f.exam.id, finding(f.sessions[0].session.id));
  const now = Date.now();
  const system: TriageItem = { id: randomUUID(), orgId: f.exam.orgId, examId: f.exam.id, sessionId: "", kind: "system", severity: "medium", reason: "checks stopped",
    types: [], episodeIds: [], evidence: [], riskAtCreation: 0, status: "open", createdAt: now + 5_000, updatedAt: now, escalated: false };
  f.store.triageItems.set(system.id, system);
  const queue = listQueue(f.store, f.ctx, f.exam.id, "open", now);
  assert.equal(queue.items[0].kind, "system", "the exam-wide alarm is first though it is newer and of lower severity");
  const stall = queue.items.flatMap((item) => item.findings).find((x) => x.type === "STREAM_STALLED")!;
  assert.equal((stall as { stream?: string }).stream, "laptop:camera");
  // The timeline's flag event names the stream too, so the candidate page can word the stall.
  const flags = (f.sessions[0].session.timeline ?? []).filter((e) => e.event_type === "AI_FLAG");
  assert.equal((flags.at(-1)?.details as { stream?: string } | undefined)?.stream, "laptop:camera");
});

test("#134 the evidence route says which flagged cameras have no recording consent", async () => {
  const f = fixture();
  const [granted, withdrawn] = f.sessions;
  grantConsent(f.store, granted.session.id, granted.device);
  grantConsent(f.store, withdrawn.session.id, withdrawn.device);
  grantConsent(f.store, withdrawn.session.id, withdrawn.device, false, ["camera"]);
  for (const { session } of f.sessions) ingestFinding(f.store, f.exam.id, finding(session.id));
  // A microphone flag is never about stills.
  ingestFinding(f.store, f.exam.id, finding(withdrawn.session.id, { details: { reason: "silent" }, evidence: [{ track_sid: "TR_mic", stream: "laptop:microphone", from: Date.now() - 1000, to: Date.now() }] }));
  const server = http.createServer(createApp(loadConfig(ENV), f.store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  try {
    const read = async (id: string) => (await fetch(`${base}/sessions/${id}/evidence`, { headers: f.headers })).json();
    assert.deepEqual((await read(granted.session.id)).stills_without_consent, []);
    assert.deepEqual((await read(withdrawn.session.id)).stills_without_consent, [{ stream: "laptop:camera", withdrawn: true }]);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
