import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";
import { ingestFinding, listQueue, mintWorkerCredential, type FindingInput } from "../src/triage.js";
import { STILL_LIMITS, StillLimiter, stillSchema } from "../src/stills.js";
import { grantConsent } from "./helpers/consent.js";

/** Flag stills (#107): the worker's triggering frame, stored encrypted and shown in the queue. */

const SECRET = "test-livekit-secret-that-is-long-enough-000";
const WORKER = "w".repeat(20) + "-worker-service-token-0001";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET, WORKER_SERVICE_TOKEN: WORKER } as const;

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, ctx: store.lookupStaff(session.raw)!, headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" } };
}

export function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "AI", "AI exam", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "c0", display_name: "Candidate 1" }, { student_external_id: "c1", display_name: "Candidate 2" }]);
  store.openExam(ctx, exam.id);
  const sessions = [...store.enrollments.values()].map((enrollment) => {
    const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
    grantConsent(store, laptop.session_id, laptop.device_credential_id); // #123, #129: stills need the camera notice
    const session = store.sessions.get(laptop.session_id)!;
    session.connectivity = "online";
    session.desired = session.observed = "IN_EXAM";
    return session;
  });
  const invigilator = addStaff(store, orgId, "invig", ["invigilator"]);
  const outsider = addStaff(store, orgId, "outsider", ["invigilator"]);
  store.assignStaff(ctx, exam.id, invigilator.id, "invigilator");
  return { store, orgId, ctx, exam, sessions, invigilator, outsider };
}

let seq = 0;
export function finding(sessionId: string, patch: Partial<FindingInput> = {}): FindingInput {
  const now = Date.now();
  return {
    finding_id: `f-${++seq}-${randomUUID().slice(0, 8)}`, episode_id: `ep-${seq}-${randomUUID().slice(0, 8)}`, session_id: sessionId,
    type: "MULTIPLE_FACES", phase: "start", confidence: 0.9, started_at: now - 1_000, evidence: [{ track_sid: "TR_cam", stream: "laptop:camera", from: now - 1_000, to: now }],
    detector: { name: "face_count", version: "1.0.0" }, ...patch,
  };
}

export async function jpeg(width = 64, height = 48) {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } }).jpeg().toBuffer();
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig(ENV), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function withEvidenceDir<T>(work: (directory: string) => Promise<T>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pp-stills-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = directory;
  try { return await work(directory); }
  finally {
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

const stillBody = (sessionId: string, episodeId: string, blob: Buffer, patch: Record<string, unknown> = {}) => ({
  session_id: sessionId, episode_id: episodeId, stream: "laptop:camera", track_sid: "TR_cam", captured_at: Date.now(), content_type: "image/jpeg",
  data_base64: blob.toString("base64"), sha256: createHash("sha256").update(blob).digest("hex"), ...patch,
});

test("stills: the worker's triggering frame is stored encrypted, linked to the episode and the queue item, and shown through the audited thumbnail route", async () => {
  await withEvidenceDir(async (directory) => {
    const f = fixture();
    const { base, close } = await serve(f.store);
    const worker = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}`, "content-type": "application/json" };
    try {
      const input = finding(f.sessions[0].id);
      const { item } = ingestFinding(f.store, f.exam.id, input);
      assert.ok(item, "MULTIPLE_FACES queues at once");
      const blob = await jpeg();
      const post = (body: unknown, headers: Record<string, string> = worker) => fetch(`${base}/exams/${f.exam.id}/worker/stills`, { method: "POST", headers, body: JSON.stringify(body) });

      const stored = await post(stillBody(f.sessions[0].id, input.episode_id, blob, { finding_id: input.finding_id }));
      assert.equal(stored.status, 201, await stored.clone().text());
      const { asset_id, queue_item_ids } = await stored.json();
      assert.deepEqual(queue_item_ids, [item.id]);
      // Encrypted at rest: the file never contains the JPEG bytes.
      const sealed = await readFile(path.join(directory, `${asset_id}.bin`));
      assert.ok(!sealed.includes(blob.subarray(0, 64)));
      const asset = f.store.media.get(asset_id) as unknown as { purpose: string; sessionId: string; still: { episodeId: string; type: string } };
      assert.equal(asset.purpose, "flag_still");
      assert.equal(asset.sessionId, f.sessions[0].id);
      assert.deepEqual([asset.still.episodeId, asset.still.type], [input.episode_id, "MULTIPLE_FACES"]);
      assert.deepEqual(f.sessions[0].ai!.episodes[0].stills, [asset_id]);
      assert.deepEqual(f.store.triageItems.get(item.id)!.stills, [asset_id]);
      // A flag still is never the live tile thumbnail.
      assert.equal(f.store.snapshot(f.exam.id).sessions.find((s) => s.session_id === f.sessions[0].id)!.thumbnail_available, false);

      const queue = listQueue(f.store, f.invigilator.ctx, f.exam.id);
      assert.equal(queue.items[0].stills.length, 1);
      assert.equal(queue.items[0].stills[0].url, `/api/v1/media/${asset_id}/thumbnail`);
      assert.equal(queue.items[0].stills[0].type, "MULTIPLE_FACES");

      const audits = f.store.audit.length;
      const thumb = await fetch(`${base}/media/${asset_id}/thumbnail`, { headers: f.invigilator.headers });
      assert.equal(thumb.status, 200);
      assert.equal(thumb.headers.get("content-type"), "image/jpeg");
      assert.ok(f.store.audit.slice(audits).some((row) => row.action === "evidence.thumbnail" && (row.payload as { asset_id: string }).asset_id === asset_id),
        "every view is in the access log");
      // Staff of the organisation who are not assigned to the exam cannot see it.
      assert.equal((await fetch(`${base}/media/${asset_id}/thumbnail`, { headers: f.outsider.headers })).status, 404);
      // The drawer lists it.
      const evidence = await (await fetch(`${base}/sessions/${f.sessions[0].id}/evidence`, { headers: f.invigilator.headers })).json();
      assert.equal(evidence.stills[0].asset_id, asset_id);
      assert.equal(evidence.clips_enabled, false);
      assert.ok(f.store.audit.some((row) => row.action === "ai.still_stored"));
    } finally { await close(); }
  });
});

test("stills: refused without a worker credential, for an unknown finding, another exam's session, a bad JPEG, or without evidence storage", async () => {
  const f = fixture();
  const worker = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}`, "content-type": "application/json" };
  const input = finding(f.sessions[0].id);
  ingestFinding(f.store, f.exam.id, input);
  const blob = await jpeg();
  let server = await serve(f.store);
  const post = (body: unknown, headers: Record<string, string> = worker) => fetch(`${server.base}/exams/${f.exam.id}/worker/stills`, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    // No EVIDENCE_DIR: nothing can be stored.
    assert.equal((await post(stillBody(f.sessions[0].id, input.episode_id, blob))).status, 503);
    await server.close();
    await withEvidenceDir(async () => {
      server = await serve(f.store);
      assert.equal((await post(stillBody(f.sessions[0].id, input.episode_id, blob), { authorization: `Bearer ${WORKER}`, "content-type": "application/json" })).status, 401,
        "the bootstrap token can only mint credentials");
      assert.equal((await post(stillBody(f.sessions[0].id, "ep-unknown-episode", blob))).status, 404, "a still needs its stored finding");
      assert.equal((await post(stillBody(f.sessions[1].id, input.episode_id, blob))).status, 404, "the episode belongs to another session");
      assert.equal((await post(stillBody(randomUUID(), input.episode_id, blob))).status, 404);
      const notJpeg = Buffer.from("definitely not an image");
      assert.equal((await post(stillBody(f.sessions[0].id, input.episode_id, notJpeg))).status, 400);
      assert.equal((await post({ ...stillBody(f.sessions[0].id, input.episode_id, blob), sha256: "a".repeat(64) })).status, 400);
      assert.equal((await post({ ...stillBody(f.sessions[0].id, input.episode_id, blob), captured_at: Date.now() - 3600_000 })).status, 400);
      assert.equal((await post({ ...stillBody(f.sessions[0].id, input.episode_id, blob), stream: "laptop:microphone" })).status, 400);
      assert.equal((await post({ ...stillBody(f.sessions[0].id, input.episode_id, blob), stream: "laptop:screen_share" })).status, 400, "the screen is never recorded");
      assert.equal(f.store.media.size, 0, "refused stills leave nothing behind");
      assert.equal((await post(stillBody(f.sessions[0].id, input.episode_id, blob))).status, 201);
      f.store.exams.get(f.exam.id)!.status = "CLOSED";
      assert.equal((await post(stillBody(f.sessions[0].id, input.episode_id, blob))).status, 409, "a closed exam takes no stills");
    });
  } finally { await server.close().catch(() => undefined); }
});

test("stills: rate-limited per session (gap, window) and per episode", async () => {
  await withEvidenceDir(async () => {
    const f = fixture();
    const { base, close } = await serve(f.store);
    const worker = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}`, "content-type": "application/json" };
    try {
      const blob = await jpeg();
      const post = (body: unknown) => fetch(`${base}/exams/${f.exam.id}/worker/stills`, { method: "POST", headers: worker, body: JSON.stringify(body) });
      const a = finding(f.sessions[0].id), b = finding(f.sessions[0].id, { type: "FACE_ABSENT" }), c = finding(f.sessions[1].id);
      for (const input of [a, b, c]) ingestFinding(f.store, f.exam.id, input);
      assert.equal((await post(stillBody(f.sessions[0].id, a.episode_id, blob))).status, 201);
      const limited = await post(stillBody(f.sessions[0].id, b.episode_id, blob));
      assert.equal(limited.status, 429, "a second still for the same candidate within two seconds");
      assert.equal((await limited.json()).code, "QUOTA");
      assert.equal((await post(stillBody(f.sessions[1].id, c.episode_id, blob))).status, 201, "other candidates are not affected");
      // Per episode: at most STILL_LIMITS.perEpisode.
      const episode = f.sessions[0].ai!.episodes.find((e) => e.id === a.episode_id)!;
      episode.stills = Array.from({ length: STILL_LIMITS.perEpisode }, () => randomUUID());
      assert.equal((await post(stillBody(f.sessions[0].id, a.episode_id, blob))).status, 429);
    } finally { await close(); }
  });
});

test("still limiter: minimum gap and sliding window per session", () => {
  const limiter = new StillLimiter({ minGapMs: 1_000, windowMs: 10_000, perWindow: 3 });
  assert.equal(limiter.refused("s", 0), undefined);
  limiter.record("s", 0);
  assert.match(limiter.refused("s", 500) ?? "", /one still/);
  assert.equal(limiter.refused("other", 500), undefined);
  limiter.record("s", 1_000); limiter.record("s", 2_000);
  assert.match(limiter.refused("s", 3_500) ?? "", /too many/);
  assert.equal(limiter.refused("s", 10_001), undefined, "the oldest left the window");
});

test("stills: the phone's room view (phone:front) may send a still; the screen and microphone never (#126)", () => {
  const body = (stream: string) => ({ session_id: randomUUID(), episode_id: "ep-room-view-01", stream, track_sid: "TR_front", captured_at: Date.now(),
    content_type: "image/jpeg", data_base64: "AAAA", sha256: "a".repeat(64) });
  for (const stream of ["laptop:camera", "phone:camera", "phone:front"]) assert.equal(stillSchema.safeParse(body(stream)).success, true, stream);
  for (const stream of ["laptop:screen_share", "laptop:microphone"]) assert.equal(stillSchema.safeParse(body(stream)).success, false, stream);
});

test("#136 a still carries its finding's details, so the console captions a low-rate or looped camera like its flag", async () => {
  await withEvidenceDir(async () => {
    const f = fixture();
    const { base, close } = await serve(f.store);
    const worker = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}`, "content-type": "application/json" };
    try {
      const post = async (sessionId: string, input: FindingInput) => {
        const stored = await fetch(`${base}/exams/${f.exam.id}/worker/stills`, { method: "POST", headers: worker,
          body: JSON.stringify(stillBody(sessionId, input.episode_id, await jpeg(), { finding_id: input.finding_id })) });
        assert.equal(stored.status, 201, await stored.clone().text());
      };
      // A stall (not queued on its own): the candidate's evidence list carries its details.
      const stall = finding(f.sessions[0].id, { type: "STREAM_STALLED", detector: { name: "stream_watchdog", version: "1.0.0" },
        details: { reason: "low_rate", received: 3, expected_min: 8 } });
      ingestFinding(f.store, f.exam.id, stall);
      await post(f.sessions[0].id, stall);
      const evidence = await (await fetch(`${base}/sessions/${f.sessions[0].id}/evidence`, { headers: f.invigilator.headers })).json();
      assert.deepEqual([evidence.stills[0].type, evidence.stills[0].details], ["STREAM_STALLED", { reason: "low_rate", received: 3, expected_min: 8 }]);
      // A queued flag: the queue's still carries the details too.
      const faces = finding(f.sessions[1].id, { details: { faces: 2 } });
      const { item } = ingestFinding(f.store, f.exam.id, faces);
      assert.ok(item);
      await post(f.sessions[1].id, faces);
      const still = listQueue(f.store, f.invigilator.ctx, f.exam.id).items.find((i) => i.id === item.id)!.stills[0];
      assert.deepEqual([still.type, still.stream, still.details], ["MULTIPLE_FACES", "laptop:camera", { faces: 2 }]);
    } finally { await close(); }
  });
});

test("#146 3: no still is stored for a candidate whose evidence was purged or who was erased, even for a stored episode", async () => {
  await withEvidenceDir(async () => {
    const f = fixture();
    const { base, close } = await serve(f.store);
    const worker = { authorization: `Bearer ${mintWorkerCredential(f.store, f.exam).credential}`, "content-type": "application/json" };
    try {
      const blob = await jpeg();
      const post = (body: unknown) => fetch(`${base}/exams/${f.exam.id}/worker/stills`, { method: "POST", headers: worker, body: JSON.stringify(body) });
      const a = finding(f.sessions[0].id), b = finding(f.sessions[1].id);
      for (const input of [a, b]) ingestFinding(f.store, f.exam.id, input);
      f.store.privacy.purged[f.sessions[0].id] = { at: Date.now(), batchId: "b" };
      f.store.enrollments.get(f.sessions[1].enrollmentId)!.erasedAt = Date.now();
      const assets = f.store.media.size;
      for (const [session, input] of [[f.sessions[0], a], [f.sessions[1], b]] as const) {
        const response = await post(stillBody(session.id, input.episode_id, blob));
        assert.equal(response.status, 409);
        assert.equal((await response.json()).code, "SESSION_ERASED");
      }
      assert.equal(f.store.media.size, assets, "nothing stored");
    } finally { await close(); }
  });
});
