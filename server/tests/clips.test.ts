import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { EvidenceStorage } from "../src/evidence.js";
import { signJwt } from "../src/media.js";
import { Store, type Role } from "../src/store.js";
import { ingestFinding, listQueue, type FindingInput } from "../src/triage.js";
import { eraseCandidate, buildCandidateExport } from "../src/privacy.js";
import { purgeSessions } from "../src/retention.js";
import {
  applyEgressWebhook, byteRange, cancelClips, CHECK_TAIL_MS, clipProcessDue, clipsDue, clipSettings, liveKitEgress, outputFile, parseEgressInfo,
  planClips, processClips, sniffClip, type ClipSettings, type EgressInfo, type EgressResult, type EgressService,
} from "../src/clips.js";
import { grantConsent } from "./helpers/consent.js";

/** Evidence clips (#107) with a LiveKit egress test double: planning, processing, storage, access, privacy. */

const SECRET = "test-livekit-secret-that-is-long-enough-000";
const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET } as const;
const SETTINGS: ClipSettings = { enabled: true, clipMs: 30_000, maxClipMs: 120_000, checkMaxMs: 180_000, perSessionHour: 30 };
/** The smallest bytes each container check accepts. */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(64, 7)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 1)]);
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(32, 2)]);

function addStaff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, raw: session.raw, ctx: store.lookupStaff(session.raw)!, headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" } };
}

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "CLIP", "Clip exam", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "c0", display_name: "Candidate 1" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-1");
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  // #123: only tracks whose notice the candidate accepted are recorded.
  grantConsent(store, laptop.session_id, laptop.device_credential_id);
  grantConsent(store, laptop.session_id, phone.device_credential_id);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  session.desired = session.observed = "IN_EXAM";
  const now = Date.now();
  const track = (kind: "laptop" | "phone", source: string, live = true) => ({ identity: `${session.id}:dev:${kind}`, kind, source, live, at: now, real: true });
  session.media = { streams: {}, seen: [], tracks: {
    TR_webcam: track("laptop", "camera"), TR_mic: track("laptop", "microphone"), TR_screen: track("laptop", "screen_share"),
    TR_back: track("phone", "camera"), TR_front: track("phone", "camera"), TR_gone: track("phone", "camera", false),
  } };
  const invigilator = addStaff(store, orgId, "invig", ["invigilator"]);
  const reviewer = addStaff(store, orgId, "reviewer", ["reviewer"]);
  const outsider = addStaff(store, orgId, "outsider", ["invigilator"]);
  store.assignStaff(ctx, exam.id, invigilator.id, "invigilator");
  store.assignStaff(ctx, exam.id, reviewer.id, "reviewer");
  return { store, orgId, ctx, exam, session, enrollment, invigilator, reviewer, outsider };
}

let seq = 0;
function finding(sessionId: string, patch: Partial<FindingInput> = {}): FindingInput {
  const now = Date.now();
  return { finding_id: `f-${++seq}-${randomUUID().slice(0, 8)}`, episode_id: `ep-${seq}-${randomUUID().slice(0, 8)}`, session_id: sessionId,
    type: "MULTIPLE_FACES", phase: "start", confidence: 0.9, started_at: now - 1_000, evidence: [], detector: { name: "face_count", version: "1" }, ...patch };
}

/** Egress test double: records calls; a stopped egress writes its file into the shared output directory. */
class FakeEgress implements EgressService {
  calls: string[] = [];
  started: { room: string; trackSid: string; filepath: string }[] = [];
  failStarts = 0;
  /** What a stop writes (undefined: nothing). */
  output: Buffer | undefined = MP4;
  ext = "mp4";
  status: EgressInfo["status"] = "complete";
  private egress = new Map<string, EgressInfo & { file: string }>();
  constructor(private outputDir: string, private prefix = "/out") {}
  async startTrack(request: { room: string; trackSid: string; filepath: string }): Promise<EgressResult> {
    this.calls.push(`start ${request.trackSid}`);
    if (this.failStarts > 0) { this.failStarts -= 1; return { ok: false, error: "503 unavailable" }; }
    this.started.push(request);
    const egressId = `EG_${this.started.length}`;
    this.egress.set(egressId, { egressId, status: "active", file: path.posix.basename(request.filepath) + "." + this.ext });
    return { ok: true, info: { egressId, status: "starting" } };
  }
  async stop(egressId: string): Promise<EgressResult> {
    this.calls.push(`stop ${egressId}`);
    const row = this.egress.get(egressId);
    if (!row) return { ok: false, error: "404 not_found", gone: true };
    if (this.output) await writeFile(path.join(this.outputDir, row.file), this.output);
    row.status = "ending";
    return { ok: true, info: { egressId, status: "ending" } };
  }
  async info(egressId: string): Promise<EgressResult> {
    this.calls.push(`info ${egressId}`);
    const row = this.egress.get(egressId);
    if (!row) return { ok: false, error: "not_found", gone: true };
    if (row.status === "ending") row.status = this.status;
    return { ok: true, info: { egressId, status: row.status, ...(row.status === "complete" || row.status === "aborted" ? { filename: `${this.prefix}/${row.file}`, size: this.output?.length } : {}) } };
  }
}

async function dirs() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pp-clips-"));
  const evidence = path.join(root, "evidence"), output = path.join(root, "egress");
  await Promise.all([evidence, output].map((d) => import("node:fs/promises").then((fs) => fs.mkdir(d))));
  return { root, evidence, output, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Run processClips until nothing is due, advancing a fake clock. */
async function drain(store: Store, deps: Parameters<typeof processClips>[1], clock: { now: number }, stepMs = 5_000, rounds = 30) {
  for (let i = 0; i < rounds; i++) {
    if (clipProcessDue(store, clock.now)) await processClips(store, { ...deps, now: () => clock.now });
    clock.now += stepMs;
  }
}

// ---------------------------------------------------------------- planning

test("planning: an open alert records each live camera (never the screen, the microphone only for speech) from the flag for CLIP_SECONDS", () => {
  const f = fixture();
  const now = Date.now();
  const { item } = ingestFinding(f.store, f.exam.id, finding(f.session.id), now);
  assert.ok(item);
  assert.equal(clipsDue(f.store, { ...SETTINGS, enabled: false }, now), false, "nothing when clips are off");
  assert.equal(clipsDue(f.store, SETTINGS, now), true);
  const before = JSON.stringify(f.store.clips);
  clipsDue(f.store, SETTINGS, now);
  assert.equal(JSON.stringify(f.store.clips), before, "the due check never mutates");
  planClips(f.store, SETTINGS, now);
  const jobs = Object.values(f.store.clips.jobs);
  assert.deepEqual(jobs.map((j) => j.trackSid).sort(), ["TR_back", "TR_front", "TR_webcam"]);
  for (const job of jobs) {
    assert.equal(job.reason, "flag");
    assert.deepEqual(job.itemIds, [item.id]);
    assert.equal(job.stopAt, now + 30_000, "forward only: from the flag to 30 s after it");
    assert.equal(job.status, "requested");
  }
  assert.equal(clipsDue(f.store, SETTINGS, now + 1_000), false, "planned once");

  // Speech: the laptop microphone too.
  const speech = ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "SPEECH_DETECTED" }), now + 2_000);
  assert.equal(speech.item?.id, item.id, "folded into the open item");
  item.types.push("SPEECH_DETECTED");
  planClips(f.store, SETTINGS, now + 2_000);
  assert.ok(Object.values(f.store.clips.jobs).some((j) => j.trackSid === "TR_mic"));
  assert.ok(!Object.values(f.store.clips.jobs).some((j) => j.trackSid === "TR_screen" || j.trackSid === "TR_gone"));
});

test("planning: a second alert extends a running clip (capped), a stale alert gets none, and the hourly limit per session holds", () => {
  const f = fixture();
  const now = Date.now();
  const first = ingestFinding(f.store, f.exam.id, finding(f.session.id), now).item!;
  planClips(f.store, SETTINGS, now);
  first.status = "resolved"; first.resolvedAt = now + 1;
  const second = ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "SECOND_PERSON" }), now + 20_000).item!;
  assert.notEqual(second.id, first.id);
  planClips(f.store, SETTINGS, now + 20_000);
  const webcam = Object.values(f.store.clips.jobs).filter((j) => j.trackSid === "TR_webcam");
  assert.equal(webcam.length, 1, "one recording per track");
  assert.deepEqual(webcam[0].itemIds, [first.id, second.id]);
  assert.equal(webcam[0].stopAt, now + 50_000);
  // Many more flags cannot stretch it past the cap.
  for (let i = 1; i <= 6; i++) {
    const item = f.store.triageItems.get(second.id)!;
    item.status = "resolved"; item.resolvedAt = now + 20_000 + i * 20_000;
    const next = ingestFinding(f.store, f.exam.id, finding(f.session.id, { type: "SECOND_PERSON" }), now + 20_001 + i * 20_000).item!;
    planClips(f.store, SETTINGS, now + 20_001 + i * 20_000);
    Object.assign(second, { id: next.id });
  }
  assert.equal(webcam[0].stopAt, now + 120_000, "CLIP_MAX caps one recording");

  // Stale: an item first seen more than a minute after it opened.
  const g = fixture();
  const stale = ingestFinding(g.store, g.exam.id, finding(g.session.id), now).item!;
  assert.ok(stale);
  assert.equal(planClips(g.store, SETTINGS, now + 61_000), 0);

  // Hourly limit: two track clips per hour.
  const h = fixture();
  const item = ingestFinding(h.store, h.exam.id, finding(h.session.id), now).item!;
  planClips(h.store, { ...SETTINGS, perSessionHour: 2 }, now);
  assert.equal(Object.keys(h.store.clips.jobs).length, 2);
  assert.ok(h.store.audit.some((row) => row.action === "clips.skipped" && (row.payload as { item_id: string }).item_id === item.id));
  assert.equal(clipsDue(h.store, { ...SETTINGS, perSessionHour: 2 }, now + 1_000), false, "a skipped item is not retried every tick");
});

test("planning: recorded checks record the device camera while the check window is open, plus a short tail", () => {
  const f = fixture();
  const now = Date.now();
  const checks = { room_scan: { state: "in_progress", attempt: 1, startedAt: now, updatedAt: now }, id_face: { state: "in_progress", attempt: 2, startedAt: now, updatedAt: now },
    gaze_calibration: { state: "in_progress", attempt: 1, startedAt: now, updatedAt: now } };
  (f.session as unknown as { checks: unknown }).checks = checks;
  f.session.desired = f.session.observed = "READY";
  planClips(f.store, SETTINGS, now + 500);
  const jobs = Object.values(f.store.clips.jobs);
  const scan = jobs.filter((j) => j.step === "room_scan").map((j) => j.trackSid).sort();
  assert.deepEqual(scan, ["TR_back", "TR_front"], "the phone's cameras for a phone check");
  assert.deepEqual(jobs.filter((j) => j.step === "id_face").map((j) => j.trackSid), ["TR_webcam"], "the webcam for the ID check");
  assert.ok(!jobs.some((j) => j.step as string === "gaze_calibration"), "gaze calibration is not recorded");
  assert.ok(jobs.every((j) => j.reason === "check" && j.stopAt === now + 180_000));
  assert.equal(planClips(f.store, SETTINGS, now + 1_000), 0, "planned once per attempt and track");
  // The window closes: recording stops two seconds later.
  Object.assign(checks.room_scan, { state: "submitted", endedAt: now + 40_000 });
  planClips(f.store, SETTINGS, now + 41_000);
  for (const job of jobs.filter((j) => j.step === "room_scan")) assert.equal(job.stopAt, now + 40_000 + CHECK_TAIL_MS);
  assert.ok(jobs.filter((j) => j.step === "id_face").every((j) => j.stopAt === now + 180_000));
  // A redo is a new attempt: recorded again.
  Object.assign(checks.room_scan, { state: "in_progress", attempt: 2, startedAt: now + 60_000, endedAt: undefined });
  planClips(f.store, SETTINGS, now + 61_000);
  assert.equal(Object.values(f.store.clips.jobs).filter((j) => j.step === "room_scan" && j.attempt === 2).length, 2);
});

// ---------------------------------------------------------------- processing

test("processing: start → stop at the planned time → result → stored encrypted, linked to the item, plaintext deleted", async () => {
  const d = await dirs();
  try {
    const f = fixture();
    const clock = { now: Date.now() };
    const item = ingestFinding(f.store, f.exam.id, finding(f.session.id), clock.now).item!;
    planClips(f.store, SETTINGS, clock.now);
    const egress = new FakeEgress(d.output);
    const storage = new EvidenceStorage(d.evidence, f.store.keyring);
    const deps = { egress, storage, outputDir: d.output, filePrefix: "/out/" };
    await processClips(f.store, { ...deps, now: () => clock.now });
    assert.equal(egress.started.length, 3);
    for (const request of egress.started) {
      assert.equal(request.room, `exam-${f.exam.id}`);
      assert.match(request.filepath, /^\/out\/[0-9a-f-]{36}$/, "an egress-side path without extension, named after the clip");
    }
    assert.ok(Object.values(f.store.clips.jobs).every((j) => j.status === "recording" && j.egressId));
    // Nothing is stopped before the planned time.
    clock.now += 10_000;
    assert.equal(clipProcessDue(f.store, clock.now), false);
    clock.now += 21_000;
    await drain(f.store, deps, clock, 1_000, 10);
    const jobs = Object.values(f.store.clips.jobs);
    assert.ok(jobs.every((j) => j.status === "stored"), JSON.stringify(jobs.map((j) => [j.status, j.lastError])));
    for (const job of jobs) {
      const asset = f.store.media.get(job.assetId!) as unknown as { type: string; purpose: string; sha256: string; clipId: string };
      assert.equal(asset.purpose, "clip");
      assert.equal(asset.type, "video/mp4");
      assert.equal(asset.clipId, job.id);
      assert.equal(asset.sha256, createHash("sha256").update(MP4).digest("hex"));
      assert.deepEqual(await storage.get(job.assetId!, 1_000_000), MP4);
      const sealed = await readFile(path.join(d.evidence, `${job.assetId}.bin`));
      assert.ok(!sealed.includes(MP4.subarray(4, 40)), "encrypted at rest");
    }
    assert.deepEqual(await readdir(d.output), [], "no plaintext left on the shared volume");
    assert.ok(f.store.triageItems.get(item.id)!.updatedAt > item.createdAt, "the console re-reads the queue");
    assert.equal(f.store.audit.filter((row) => row.action === "clips.stored").length, 3);
    const view = listQueue(f.store, f.invigilator.ctx, f.exam.id).items[0];
    assert.equal(view.clips.length, 3);
    assert.ok(view.clips.every((c) => c.url === `/api/v1/media/${c.asset_id}/clip` && c.starts_at_trigger && c.content_type === "video/mp4"));
    // A flag clip never becomes the live tile thumbnail.
    assert.equal(f.store.snapshot(f.exam.id).sessions[0].thumbnail_available, false);
  } finally { await d.cleanup(); }
});

test("processing: egress results from the signed webhook; start failures retry, then fail once the clip window has passed", async () => {
  const d = await dirs();
  try {
    const f = fixture();
    const clock = { now: Date.now() };
    ingestFinding(f.store, f.exam.id, finding(f.session.id), clock.now);
    planClips(f.store, { ...SETTINGS, clipMs: 10_000 }, clock.now);
    for (const job of Object.values(f.store.clips.jobs)) if (job.trackSid !== "TR_webcam") delete f.store.clips.jobs[job.id];
    const egress = new FakeEgress(d.output);
    egress.failStarts = 2;
    const storage = new EvidenceStorage(d.evidence, f.store.keyring);
    const deps = { egress, storage, outputDir: d.output, filePrefix: "/out" };
    const job = Object.values(f.store.clips.jobs)[0];
    await processClips(f.store, { ...deps, now: () => clock.now });
    assert.equal(job.status, "requested");
    assert.equal(job.attempts, 1);
    assert.ok(job.nextAt > clock.now, "backs off");
    clock.now = job.nextAt;
    await processClips(f.store, { ...deps, now: () => clock.now });
    clock.now = job.nextAt;
    await processClips(f.store, { ...deps, now: () => clock.now });
    assert.equal(job.status, "recording", "third attempt started");

    // The webhook reports the result (no polling needed).
    clock.now = job.stopAt;
    await processClips(f.store, { ...deps, now: () => clock.now });
    assert.equal(job.status, "stopping");
    const calls = egress.calls.length;
    const file = (await readdir(d.output))[0];
    const result = applyEgressWebhook(f.store, { event: "egress_ended", egressInfo: { egressId: job.egressId, status: "EGRESS_COMPLETE",
      fileResults: [{ filename: `/out/${file}`, size: String(MP4.length) }] } }, clock.now);
    assert.deepEqual(result, { applied: true });
    assert.equal(applyEgressWebhook(f.store, { egressInfo: { egressId: "EG_unknown", status: "EGRESS_COMPLETE" } }).applied, false);
    await processClips(f.store, { ...deps, now: () => clock.now });
    assert.equal(job.status, "stored");
    assert.equal(egress.calls.slice(calls).length, 0, "no ListEgress poll when the webhook already reported");

    // Never started within its window: failed, audited.
    const g = fixture();
    ingestFinding(g.store, g.exam.id, finding(g.session.id), clock.now);
    planClips(g.store, { ...SETTINGS, clipMs: 2_000 }, clock.now);
    const down = new FakeEgress(d.output);
    down.failStarts = 1_000;
    await drain(g.store, { ...deps, egress: down }, clock, 1_000, 10);
    const failed = Object.values(g.store.clips.jobs);
    assert.ok(failed.every((j) => j.status === "failed" && /not_started: 503/.test(j.lastError ?? "")));
    assert.ok(g.store.audit.some((row) => row.action === "clips.failed"));
  } finally { await d.cleanup(); }
});

test("processing: refuses files that are not this clip's, not a known container, missing, or of a failed egress", async () => {
  const d = await dirs();
  try {
    for (const [name, setup, error] of [
      ["unknown container", (e: FakeEgress) => { e.output = Buffer.from("plain text, not a video"); }, "unknown_format"],
      ["no file written", (e: FakeEgress) => { e.output = undefined; }, "file_missing"],
      ["egress failed", (e: FakeEgress) => { e.status = "failed"; }, "egress_failed"],
    ] as const) {
      const f = fixture();
      const clock = { now: Date.now() };
      ingestFinding(f.store, f.exam.id, finding(f.session.id), clock.now);
      planClips(f.store, SETTINGS, clock.now);
      const egress = new FakeEgress(d.output);
      setup(egress);
      await drain(f.store, { egress, storage: new EvidenceStorage(d.evidence, f.store.keyring), outputDir: d.output, filePrefix: "/out" }, clock, 10_000, 10);
      const jobs = Object.values(f.store.clips.jobs);
      assert.ok(jobs.every((j) => j.status === "failed" && j.lastError?.startsWith(error)), `${name}: ${JSON.stringify(jobs.map((j) => j.lastError))}`);
      assert.equal([...f.store.media.values()].length, 0, name);
      assert.deepEqual(await readdir(d.output), [], `${name}: output discarded`);
    }
    // Names: only this clip's file, inside the output directory.
    const job = { id: "3b0c2a8e-5f7c-4d7a-9a51-1f2b3c4d5e6f" };
    assert.equal(outputFile(job, `/out/${job.id}.mp4`, d.output), path.join(d.output, `${job.id}.mp4`));
    assert.equal(outputFile(job, `C:\\out\\${job.id}.webm`, d.output), path.join(d.output, `${job.id}.webm`));
    assert.equal(outputFile(job, "/out/other-clip.mp4", d.output), undefined);
    assert.equal(outputFile(job, `/out/../${job.id}`, d.output), path.join(d.output, job.id), "only the base name is used");
    assert.equal(outputFile(job, `/out/${job.id} evil.mp4`, d.output), undefined);
    assert.equal(outputFile(job, undefined, d.output), undefined);
    assert.equal(sniffClip(MP4)?.type, "video/mp4");
    assert.equal(sniffClip(WEBM)?.type, "video/webm");
    assert.equal(sniffClip(OGG)?.type, "audio/ogg");
    assert.equal(sniffClip(Buffer.from("<html>")), undefined);
  } finally { await d.cleanup(); }
});

test("privacy: erasure and retention stop running recordings and discard their output; a clip of a purged session is never kept", async () => {
  const d = await dirs();
  try {
    const f = fixture();
    const clock = { now: Date.now() };
    ingestFinding(f.store, f.exam.id, finding(f.session.id), clock.now);
    planClips(f.store, SETTINGS, clock.now);
    const egress = new FakeEgress(d.output);
    const storage = new EvidenceStorage(d.evidence, f.store.keyring);
    const deps = { egress, storage, outputDir: d.output, filePrefix: "/out" };
    await processClips(f.store, { ...deps, now: () => clock.now });
    assert.equal(cancelClips(f.store, new Set([f.session.id])), 3);
    assert.ok(Object.values(f.store.clips.jobs).every((j) => j.status === "cancelled" && j.purge && !j.itemIds.length));
    assert.equal(clipProcessDue(f.store, clock.now), true);
    await processClips(f.store, { ...deps, now: () => clock.now });
    assert.equal(Object.keys(f.store.clips.jobs).length, 0);
    assert.equal(egress.calls.filter((c) => c.startsWith("stop")).length, 3, "every running egress is stopped");
    assert.deepEqual(await readdir(d.output), [], "and its output deleted");
    assert.equal(f.store.media.size, 0);

    // Purged while the file was being read: the encrypted copy is deleted again.
    const g = fixture();
    ingestFinding(g.store, g.exam.id, finding(g.session.id), clock.now);
    planClips(g.store, SETTINGS, clock.now);
    for (const job of Object.values(g.store.clips.jobs)) if (job.trackSid !== "TR_webcam") delete g.store.clips.jobs[job.id];
    const egress2 = new FakeEgress(d.output);
    await processClips(g.store, { ...deps, egress: egress2, now: () => clock.now });
    clock.now += 31_000;
    await processClips(g.store, { ...deps, egress: egress2, now: () => clock.now });
    g.store.privacy.purged[g.session.id] = { at: clock.now, batchId: "erasure" };
    await drain(g.store, { ...deps, egress: egress2 }, clock, 2_000, 5);
    assert.equal(g.store.media.size, 0);
    assert.deepEqual((await readdir(d.evidence)).filter((n) => n.endsWith(".bin")), [], "no encrypted clip of a purged session");
    assert.deepEqual(await readdir(d.output), []);
  } finally { await d.cleanup(); }
});

test("privacy: erasure removes clip files and jobs; export lists clips and includes the video files; retention purge drops them", async () => {
  const d = await dirs();
  try {
    const f = fixture();
    const clock = { now: Date.now() };
    ingestFinding(f.store, f.exam.id, finding(f.session.id), clock.now);
    planClips(f.store, SETTINGS, clock.now);
    const storage = new EvidenceStorage(d.evidence, f.store.keyring);
    await drain(f.store, { egress: new FakeEgress(d.output), storage, outputDir: d.output, filePrefix: "/out" }, clock, 10_000, 8);
    const stored = Object.values(f.store.clips.jobs).filter((j) => j.status === "stored");
    assert.equal(stored.length, 3);

    const exported = await buildCandidateExport(f.store, f.enrollment, true, storage);
    assert.equal(exported.included.length, 3);
    const zip = exported.zip.toString("latin1");
    for (const job of stored) assert.ok(zip.includes(`evidence/${job.assetId}.mp4`), "videos keep their container extension");
    assert.ok(zip.includes("clips.json"));

    f.session.desired = f.session.observed = "ENDED";
    const result = await eraseCandidate(f.store, f.ctx, f.enrollment, { enrollmentId: f.enrollment.id, orgId: f.orgId, actorId: f.ctx.userId, expires: clock.now + 1, reason: "verified_request" });
    assert.equal(result.counts.clip_jobs, 3);
    assert.deepEqual(result.files.sort(), stored.map((j) => j.assetId).sort(), "the clip files are deleted after commit");
    assert.equal(Object.keys(f.store.clips.jobs).length, 0);

    // Retention: an expired session's clip jobs go with its media.
    const g = fixture();
    ingestFinding(g.store, g.exam.id, finding(g.session.id), clock.now);
    planClips(g.store, SETTINGS, clock.now);
    const exam = g.store.exams.get(g.exam.id)!;
    exam.status = "CLOSED"; exam.closedAt = clock.now - 400 * 86_400_000;
    const purged = await purgeSessions(g.store, g.orgId, [g.session.id], clock.now);
    assert.deepEqual(purged.sessionIds, [g.session.id]);
    assert.ok(Object.values(g.store.clips.jobs).every((j) => j.status === "cancelled" && j.purge), "running recordings are stopped by the processor");
  } finally { await d.cleanup(); }
});

// ---------------------------------------------------------------- LiveKit implementation

test("LiveKit egress client: Twirp calls with a room-record token; results parsed from either JSON spelling", async () => {
  const calls: { url: string; auth: string; body: Record<string, unknown> }[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: { egress_id: "EG_abc", status: "EGRESS_STARTING" } };
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: String((init.headers as Record<string, string>).authorization), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }) as unknown as typeof fetch;
  const egress = liveKitEgress({ LIVEKIT_URL: "wss://media.example.edu", LIVEKIT_API_KEY: "key", LIVEKIT_API_SECRET: SECRET }, fetcher);
  const started = await egress.startTrack({ room: "exam-1", trackSid: "TR_x", filepath: "/out/clip-1" });
  assert.deepEqual(started, { ok: true, info: { egressId: "EG_abc", status: "starting" } });
  assert.equal(calls[0].url, "https://media.example.edu/twirp/livekit.Egress/StartTrackEgress");
  assert.deepEqual(calls[0].body, { room_name: "exam-1", track_id: "TR_x", file: { filepath: "/out/clip-1", disable_manifest: true } });
  const [, claims] = calls[0].auth.replace("Bearer ", "").split(".");
  const decoded = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.deepEqual(decoded.video, { room: "exam-1", roomRecord: true });
  assert.equal(decoded.iss, "key");
  assert.ok(decoded.exp - decoded.iat <= 60, "short-lived");

  reply = { status: 200, body: { items: [{ egressId: "EG_abc", status: 3, fileResults: [{ filename: "/out/clip-1.mp4", size: "1234" }] }] } };
  assert.deepEqual(await egress.info("EG_abc", "exam-1"), { ok: true, info: { egressId: "EG_abc", status: "complete", filename: "/out/clip-1.mp4", size: 1234 } });
  assert.deepEqual(calls[1].body, { room_name: "exam-1", egress_id: "EG_abc" });
  reply = { status: 200, body: { items: [] } };
  assert.deepEqual(await egress.info("EG_abc", "exam-1"), { ok: false, error: "not_found", gone: true });
  reply = { status: 404, body: { code: "not_found", msg: "egress not found" } };
  assert.deepEqual(await egress.stop("EG_abc", "exam-1"), { ok: false, error: "404 not_found", gone: true });
  reply = { status: 503, body: { code: "unavailable" } };
  assert.deepEqual(await egress.startTrack({ room: "exam-1", trackSid: "TR_x", filepath: "/out/c" }), { ok: false, error: "503 unavailable", gone: false });
  const offline = liveKitEgress({ LIVEKIT_URL: "ws://127.0.0.1:1", LIVEKIT_API_KEY: "key", LIVEKIT_API_SECRET: SECRET },
    (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch);
  assert.deepEqual(await offline.stop("EG_abc", "exam-1"), { ok: false, error: "unreachable" });
  assert.deepEqual(await liveKitEgress({}, fetcher).stop("EG", "r"), { ok: false, error: "unconfigured" });
});

test("egress info parsing: snake_case, camelCase, legacy file field, numeric status, bad ids", () => {
  assert.deepEqual(parseEgressInfo({ egress_id: "EG_1", status: "EGRESS_ACTIVE" }), { egressId: "EG_1", status: "active" });
  assert.deepEqual(parseEgressInfo({ egressId: "EG_1", status: 4, error: "track ended" }), { egressId: "EG_1", status: "failed", error: "track ended" });
  assert.deepEqual(parseEgressInfo({ egressId: "EG_1", status: "EGRESS_COMPLETE", file: { filename: "/out/a.webm", size: 10 } }),
    { egressId: "EG_1", status: "complete", filename: "/out/a.webm", size: 10 });
  assert.deepEqual(parseEgressInfo({ egressId: "EG_1", status: "EGRESS_LIMIT_REACHED", file_results: [{ location: "/out/a.ogg" }] }),
    { egressId: "EG_1", status: "limit_reached", filename: "/out/a.ogg" });
  assert.equal(parseEgressInfo({ egressId: "../etc", status: 3 }), undefined);
  assert.equal(parseEgressInfo(null), undefined);
  assert.equal(parseEgressInfo({ egressId: "EG_1", status: "NEW_STATUS" })?.status, "unknown");
});

test("settings: clips need CLIPS_ENABLED, live media, an egress output directory and evidence storage", () => {
  const previous = process.env.EVIDENCE_DIR;
  try {
    process.env.EVIDENCE_DIR = path.join(os.tmpdir(), "x");
    const base = { ...ENV, CLIPS_ENABLED: "true", EGRESS_OUTPUT_DIR: path.join(os.tmpdir(), "egress") } as const;
    assert.equal(clipSettings(loadConfig(base)).enabled, true);
    assert.equal(clipSettings(loadConfig(base)).clipMs, 30_000);
    assert.equal(clipSettings(loadConfig({ ...base, CLIP_SECONDS: "20" })).clipMs, 20_000);
    assert.equal(clipSettings(loadConfig({ ...base, CLIPS_ENABLED: "false" })).enabled, false);
    delete process.env.EVIDENCE_DIR;
    assert.equal(clipSettings(loadConfig(base)).enabled, false);
    assert.throws(() => loadConfig({ ...base, EGRESS_OUTPUT_DIR: "relative/dir" }), /absolute EGRESS_OUTPUT_DIR/);
    assert.throws(() => loadConfig({ NODE_ENV: "test", CLIPS_ENABLED: "true", EGRESS_OUTPUT_DIR: path.join(os.tmpdir(), "egress") }), /LIVEKIT/);
  } finally { if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous; }
});

// ---------------------------------------------------------------- HTTP: playback, webhook, drawer

test("clip playback: live-view staff of the open exam, media.read with step-up after; Range for seeking; one access-log entry per play", async () => {
  const d = await dirs();
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = d.evidence;
  try {
    const f = fixture();
    const clock = { now: Date.now() };
    const item = ingestFinding(f.store, f.exam.id, finding(f.session.id), clock.now).item!;
    planClips(f.store, SETTINGS, clock.now);
    for (const job of Object.values(f.store.clips.jobs)) if (job.trackSid !== "TR_webcam") delete f.store.clips.jobs[job.id];
    const storage = new EvidenceStorage(d.evidence, f.store.keyring);
    await drain(f.store, { egress: new FakeEgress(d.output), storage, outputDir: d.output, filePrefix: "/out" }, clock, 10_000, 8);
    const job = Object.values(f.store.clips.jobs)[0];
    assert.equal(job.status, "stored");

    const server = http.createServer(createApp(loadConfig({ ...ENV, CLIPS_ENABLED: "true", EGRESS_OUTPUT_DIR: d.output }), f.store));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
    try {
      const url = `${base}/media/${job.assetId}/clip`;
      const audits = () => f.store.audit.filter((row) => row.action === "evidence.clip_view").length;
      const full = await fetch(url, { headers: f.invigilator.headers });
      assert.equal(full.status, 200);
      assert.equal(full.headers.get("content-type"), "video/mp4");
      assert.equal(full.headers.get("accept-ranges"), "bytes");
      assert.equal(full.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), MP4);
      assert.equal(audits(), 1);
      const part = await fetch(url, { headers: { ...f.invigilator.headers, range: "bytes=10-19" } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get("content-range"), `bytes 10-19/${MP4.length}`);
      assert.deepEqual(Buffer.from(await part.arrayBuffer()), MP4.subarray(10, 20));
      assert.equal(audits(), 1, "seeking within one play is not another access-log entry");
      assert.equal((await fetch(url, { headers: { ...f.invigilator.headers, range: "bytes=9999-" } })).status, 416);
      assert.equal((await fetch(url, { headers: f.outsider.headers })).status, 404, "not assigned to the exam");
      assert.equal((await fetch(`${base}/media/${job.assetId}/content`, { headers: f.invigilator.headers })).status, 403, "the still route never serves clips to invigilators");

      // The queue and the drawer list it.
      const queue = await (await fetch(`${base}/exams/${f.exam.id}/queue`, { headers: f.invigilator.headers })).json();
      assert.equal(queue.items.find((i: { id: string }) => i.id === item.id).clips[0].url, `/api/v1/media/${job.assetId}/clip`);
      const evidence = await (await fetch(`${base}/sessions/${f.session.id}/evidence`, { headers: f.invigilator.headers })).json();
      assert.equal(evidence.clips_enabled, true);
      assert.equal(evidence.clips[0].status, "stored");
      assert.equal(evidence.clips[0].starts_at_trigger, true);
      assert.equal((await fetch(`${base}/sessions/${f.session.id}/evidence`, { headers: f.outsider.headers })).status, 404);

      // After the exam: reviewers with a recent step-up only.
      f.store.exams.get(f.exam.id)!.status = "CLOSED";
      assert.equal((await fetch(url, { headers: f.invigilator.headers })).status, 403);
      const reviewer = await fetch(url, { headers: f.reviewer.headers });
      assert.equal(reviewer.status, 403);
      assert.equal((await reviewer.json()).code, "STEP_UP_REQUIRED");
      f.store.markStepUp(f.reviewer.raw);
      assert.equal((await fetch(url, { headers: f.reviewer.headers })).status, 200);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  } finally {
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await d.cleanup();
  }
});

test("egress webhook: signed like every LiveKit webhook, applied to the clip job", async () => {
  const f = fixture();
  ingestFinding(f.store, f.exam.id, finding(f.session.id));
  planClips(f.store, SETTINGS, Date.now());
  const job = Object.values(f.store.clips.jobs)[0];
  job.status = "recording"; job.egressId = "EG_hook";
  const server = http.createServer(createApp(loadConfig(ENV), f.store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1/media/livekit-webhook`;
  try {
    const body = JSON.stringify({ event: "egress_ended", id: "EV_1", egressInfo: { egressId: "EG_hook", roomName: `exam-${f.exam.id}`, status: "EGRESS_COMPLETE",
      fileResults: [{ filename: `/out/${job.id}.mp4`, size: "100" }] } });
    const sign = (text: string) => signJwt(SECRET, { iss: "devkey", exp: Math.floor(Date.now() / 1000) + 60, sha256: createHash("sha256").update(text).digest("base64") });
    const forged = await fetch(url, { method: "POST", headers: { authorization: signJwt("another-secret-entirely-000000000000", { iss: "devkey", sha256: "x" }), "content-type": "application/webhook+json" }, body });
    assert.equal(forged.status, 401);
    assert.equal(job.egress, undefined);
    const ok = await fetch(url, { method: "POST", headers: { authorization: sign(body), "content-type": "application/webhook+json" }, body });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { applied: true });
    assert.equal(job.egress?.status, "complete");
    assert.equal(job.egress?.filename, `/out/${job.id}.mp4`);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("byte ranges", () => {
  assert.equal(byteRange(undefined, 100), undefined);
  assert.deepEqual(byteRange("bytes=0-", 100), { start: 0, end: 99 });
  assert.deepEqual(byteRange("bytes=10-200", 100), { start: 10, end: 99 });
  assert.deepEqual(byteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.equal(byteRange("bytes=100-", 100), "invalid");
  assert.equal(byteRange("bytes=5-1", 100), "invalid");
  assert.equal(byteRange("bytes=-", 100), "invalid");
  assert.equal(byteRange("items=0-1", 100), "invalid");
});

test("server worker: the tick plans clips for a new alert and the clip pass drives egress to a stored file", async () => {
  const d = await dirs();
  const keys = ["EVIDENCE_DIR", "CLIPS_ENABLED", "EGRESS_OUTPUT_DIR", "CLIP_SECONDS", "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "RETENTION_JOB_ENABLED"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { EVIDENCE_DIR: d.evidence, CLIPS_ENABLED: "true", EGRESS_OUTPUT_DIR: d.output, CLIP_SECONDS: "5",
    LIVEKIT_URL: ENV.LIVEKIT_URL, LIVEKIT_API_KEY: ENV.LIVEKIT_API_KEY, LIVEKIT_API_SECRET: SECRET, RETENTION_JOB_ENABLED: "false" });
  const { startWorker } = await import("../src/worker.js");
  const f = fixture();
  ingestFinding(f.store, f.exam.id, finding(f.session.id));
  for (const sid of ["TR_back", "TR_front", "TR_mic", "TR_screen"]) delete f.session.media!.tracks![sid];
  const egress = new FakeEgress(d.output);
  const worker = startWorker(f.store, { listen: false, egress });
  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !Object.values(f.store.clips.jobs).some((j) => j.status === "stored")) await new Promise((r) => setTimeout(r, 200));
    const job = Object.values(f.store.clips.jobs)[0];
    assert.equal(job?.status, "stored", JSON.stringify(job));
    assert.ok(job.endedAt! - job.startedAt! >= 4_000, "recorded for CLIP_SECONDS");
    // The plaintext goes right after the encrypted copy is committed.
    while (Date.now() < deadline && (await readdir(d.output)).length) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await readdir(d.output), []);
  } finally {
    await new Promise<void>((resolve) => worker.close(() => resolve()));
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    await d.cleanup();
  }
});
