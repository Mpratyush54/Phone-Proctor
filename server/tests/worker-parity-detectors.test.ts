// Master-parity worker detectors (docs/master-parity.md): SPEECH_NOT_CANDIDATE (speech while the lips stay
// still, ai_worker/lips.py), GLANCE_TARGET_PATTERN (repeated glances at one spot off the screen,
// ai_worker/headpose.py) and EXTRA_SCREEN (another laptop, monitor or TV, ai_worker/objects.py) are worker
// findings the control plane accepts, weighs, labels and combines; the head-pose baseline may carry the
// gaze angles the worker now calibrates with the eyes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { FINDING_LABELS, RISK, WORKER_FINDING_TYPES, aiSummary, findingSchema, ingestFinding, riskLevel, riskScore, type Episode, type FindingInput } from "../src/triage.js";
import { putSchema } from "../src/worker-baselines.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NEW = ["SPEECH_NOT_CANDIDATE", "GLANCE_TARGET_PATTERN", "EXTRA_SCREEN"] as const;

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const adminCookie = `pp_session=${admin.raw}`;
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "AI", "AI exam", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "c0", display_name: "Candidate 1" }]);
  store.openExam(ctx, exam.id);
  const [enrollment] = [...store.enrollments.values()];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  session.desired = session.observed = "IN_EXAM";
  return { store, exam, session, adminCookie };
}

function finding(sessionId: string, patch: Partial<FindingInput>): FindingInput {
  const now = Date.now();
  return {
    finding_id: `f-${randomUUID()}`, episode_id: `ep-${randomUUID()}`, session_id: sessionId, type: "FACE_ABSENT", phase: "start", confidence: 0.7,
    started_at: now - 5_000, evidence: [{ track_sid: "TR_cam", stream: "laptop:camera", from: now - 5_000, to: now }],
    detector: { name: "lip_sync", version: "0.1.0+facemesh-mp089" }, ...patch,
  };
}

const episode = (patch: Partial<Episode>): Episode => ({ id: randomUUID(), type: "FACE_ABSENT", confidence: 1, startedAt: 0, evidence: [],
  detector: "t", detectorVersion: "1", receivedAt: 0, ...patch });

test("the new worker findings are worker types with a label, a weight that never queues alone, and the contract's enum", () => {
  const openapi = readFileSync(path.join(ROOT, "contracts/v1/openapi.yaml"), "utf8");
  const findingEnum = /FindingType:[\s\S]*?enum: \[([^\]]*)\]/.exec(openapi)?.[1].split(",").map((s) => s.trim()) ?? [];
  for (const type of NEW) {
    assert.ok((WORKER_FINDING_TYPES as readonly string[]).includes(type), type);
    assert.ok(FINDING_LABELS[type].length > 10, type);
    assert.equal(RISK.severity[type].immediate, false, `${type} never queues at once on its own`);
    assert.ok(findingEnum.includes(type), `${type} in contracts/v1/openapi.yaml FindingType`);
  }
  const now = 10 * 3600_000;
  for (const type of NEW) {
    const alone = episode({ type, confidence: 0.8, startedAt: now - 60_000, endedAt: now - 1_000 });
    assert.equal(riskLevel(riskScore([alone], now).score), undefined, `${type} alone stays under the queue threshold`);
  }
});

test("worker details for the new findings pass the finding schema", () => {
  const session = randomUUID();
  for (const [type, details] of [
    ["SPEECH_NOT_CANDIDATE", { samples: 6, speech_ms: 4200 }],
    ["GLANCE_TARGET_PATTERN", { direction: "down", glances: 6, yaw_deg: -3.5, pitch_deg: 18.2, span_s: 240 }],
    ["EXTRA_SCREEN", { samples: 3, screens: 1 }],
    ["LOOKING_AWAY_PATTERN", { direction: "left", excursions: 4, total_ms: 9000, cue: "eyes" }],
  ] as const) {
    const parsed = findingSchema.safeParse(finding(session, { type, details }));
    assert.ok(parsed.success, `${type}: ${parsed.success ? "" : parsed.error.issues[0]?.message}`);
  }
});

test("speech while the lips are still, with another person in view, queues; with a phone on the desk, glances at one spot boost", () => {
  const now = 10 * 3600_000;
  const voice = episode({ type: "SPEECH_NOT_CANDIDATE", confidence: 0.7, startedAt: now - 40_000, endedAt: now - 5_000 });
  const person = episode({ type: "SECOND_PERSON", confidence: 0.8, startedAt: now - 30_000, endedAt: now - 10_000 });
  const both = riskScore([voice, person], now);
  assert.ok(both.parts.some((p) => p.kind === "combo" && p.types.join() === "SPEECH_NOT_CANDIDATE,SECOND_PERSON"));
  const target = episode({ type: "GLANCE_TARGET_PATTERN", confidence: 0.6, startedAt: now - 200_000, endedAt: now - 20_000 });
  const phone = episode({ type: "PHONE_ON_DESK", confidence: 0.8, startedAt: now - 60_000, endedAt: now - 30_000 });
  const boosted = riskScore([target, phone], now);
  assert.ok(boosted.parts.some((p) => p.kind === "combo" && p.types.join() === "GLANCE_TARGET_PATTERN,PHONE_ON_DESK"));
  assert.ok(boosted.score > riskScore([target], now).score + riskScore([phone], now).score);
  const look = episode({ type: "LOOKING_AWAY_PATTERN", confidence: 0.6, startedAt: now - 60_000, endedAt: now - 20_000 });
  const screen = episode({ type: "EXTRA_SCREEN", confidence: 0.7, startedAt: now - 50_000, endedAt: now - 10_000 });
  assert.ok(riskScore([look, screen], now).parts.some((p) => p.kind === "combo"));

  const f = fixture();
  const at = Date.now();
  ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "SECOND_PERSON", confidence: 0.6, started_at: at - 20_000, detector: { name: "objects", version: "x" },
    details: { persons: 2 } }), at);
  const voiced = ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "SPEECH_NOT_CANDIDATE", started_at: at - 15_000,
    evidence: [{ track_sid: "TR_cam", stream: "laptop:camera", from: at - 15_000, to: at }, { track_sid: "TR_mic", stream: "laptop:microphone", from: at - 15_000, to: at }],
    details: { samples: 6, speech_ms: 4200 } }), at);
  assert.ok(voiced.item, "queued");
  const flag = (f.session.timeline ?? []).filter((e) => e.event_type === "AI_FLAG").at(-1)!;
  assert.equal(flag.details?.type, "SPEECH_NOT_CANDIDATE");
});

test("a head-pose baseline may carry gaze angles; malformed ones are refused", () => {
  const session_id = randomUUID();
  const base = { yaw: 1, pitch: -2, yaw_std: 4, pitch_std: 4, samples: 12 };
  const put = (data: Record<string, unknown>) => putSchema.safeParse({ session_id, kind: "head_pose", data, detector_version: "head_pose@0.1.0" });
  assert.ok(put(base).success, "head pose only, as before");
  assert.ok(put({ ...base, gaze_yaw: 0.5, gaze_pitch: 3, gaze_yaw_std: 6, gaze_pitch_std: 5, gaze_samples: 12 }).success);
  assert.equal(put({ ...base, gaze_yaw: 0.5, gaze_pitch: 3, gaze_yaw_std: -1, gaze_pitch_std: 5 }).success, false);
  assert.equal(put({ ...base, gaze_yaw: Number.NaN }).success, false);
  assert.equal(put({ ...base, gaze_note: "x" }).success, false, "still a strict object");
});

test("a session's AI summary counts each finding type, its time and top confidence, with the risk (master FINAL_REPORT)", async () => {
  const now = 10 * 3600_000;
  const episodes = [
    episode({ type: "SPEECH_NOT_CANDIDATE", confidence: 0.6, startedAt: now - 120_000, endedAt: now - 100_000 }),
    episode({ type: "SPEECH_NOT_CANDIDATE", confidence: 0.75, startedAt: now - 30_000 }),
    episode({ type: "EXTRA_SCREEN", confidence: 0.7, startedAt: now - 60_000, endedAt: now - 40_000 }),
    episode({ type: "GLANCE_TARGET_PATTERN", confidence: 0.55, startedAt: now - 300_000, endedAt: now - 300_000 }),
  ];
  const summary = aiSummary(episodes, now);
  assert.equal(summary.episodes, 4);
  assert.deepEqual(summary.findings.map((r) => r.type), ["SPEECH_NOT_CANDIDATE", "EXTRA_SCREEN", "GLANCE_TARGET_PATTERN"]);
  const speech = summary.findings[0];
  assert.deepEqual({ episodes: speech.episodes, open: speech.open, total_ms: speech.total_ms, max_confidence: speech.max_confidence,
    first_at: speech.first_at, last_at: speech.last_at }, { episodes: 2, open: 1, total_ms: 50_000, max_confidence: 0.75, first_at: now - 120_000, last_at: now });
  assert.equal(summary.findings[2].total_ms, 0, "an instant has no length");
  assert.equal(summary.risk.score, Math.round(riskScore(episodes, now).score * 100) / 100);
  assert.deepEqual(aiSummary([], now), { generated_at: now, risk: { score: 0, level: null }, episodes: 0, findings: [] });

  // The candidate drawer (GET /sessions/:id) carries it.
  const f = fixture();
  const at = Date.now();
  ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "EXTRA_SCREEN", started_at: at - 20_000, detector: { name: "objects", version: "x" },
    details: { samples: 3, screens: 1 } }), at);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), f.store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as import("node:net").AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/sessions/${f.session.id}`, { headers: { cookie: f.adminCookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ai_summary.episodes, 1);
    assert.equal(body.ai_summary.findings[0].type, "EXTRA_SCREEN");
    assert.equal(body.ai_summary.findings[0].open, 1);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
