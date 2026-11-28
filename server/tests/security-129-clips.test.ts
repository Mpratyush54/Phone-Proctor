// #129 (finding 2): an egress started while its clip job was being cancelled is stopped and its output discarded.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Store } from "../src/store.js";
import { ingestFinding } from "../src/triage.js";
import {
  applyEgressWebhook, cancelClips, clipProcessDue, EGRESS_ORPHAN_AGE_MS, planClips, processClips, sweepEgressOutput,
  type ClipSettings, type EgressResult, type EgressService,
} from "../src/clips.js";
import { grantConsent } from "./helpers/consent.js";

const SETTINGS: ClipSettings = { enabled: true, clipMs: 30_000, maxClipMs: 120_000, checkMaxMs: 180_000, perSessionHour: 30 };
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(64, 7)]);

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "CLIP", "Clip", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "c0", display_name: "C" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-1");
  grantConsent(store, laptop.session_id, laptop.device_credential_id);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online"; session.desired = session.observed = "IN_EXAM";
  session.media = { streams: {}, seen: [], tracks: { TR_webcam: { identity: "x", kind: "laptop", source: "camera", live: true, at: Date.now(), real: true } } } as never;
  const now = Date.now();
  ingestFinding(store, exam.id, { finding_id: "f-" + randomUUID(), episode_id: "ep-" + randomUUID(), session_id: session.id, type: "MULTIPLE_FACES",
    phase: "start", confidence: 0.9, started_at: now - 1000, evidence: [], detector: { name: "face_count", version: "1" } }, now);
  planClips(store, SETTINGS, now);
  return { store, exam, session, laptop, now };
}

/**
 * LiveKit egress double. `during` runs while StartTrackEgress is in flight. A stopped egress writes
 * its file only later (it lands when the egress finishes), and reports complete from then on.
 */
function egressDouble(outputDir: string, during: () => void) {
  const running = new Set<string>();
  const landing = new Map<string, string>();
  let n = 0;
  const service: EgressService = {
    async startTrack(request) {
      during();
      const id = `EG_${++n}`;
      running.add(id);
      landing.set(id, path.posix.basename(request.filepath) + ".mp4");
      return { ok: true, info: { egressId: id, status: "starting" } } as EgressResult;
    },
    async stop(id) { const was = running.delete(id); return was ? { ok: true, info: { egressId: id, status: "ending" } } as EgressResult : { ok: false, error: "412 failed_precondition" }; },
    async info(id) {
      if (running.has(id)) return { ok: true, info: { egressId: id, status: "active" } } as EgressResult;
      const file = landing.get(id);
      // First read after the stop: still ending, nothing written yet. The file lands after this pass.
      if (file) { landing.delete(id); pending.push(file); return { ok: true, info: { egressId: id, status: "ending" } } as EgressResult; }
      return { ok: true, info: { egressId: id, status: "complete", filename: `/out/${id}.mp4` } } as EgressResult;
    },
  };
  const pending: string[] = [];
  /** The egress finishes writing (between two passes of the processor). */
  const land = async () => { for (const file of pending.splice(0)) await writeFile(path.join(outputDir, file), MP4); };
  return { service, running, land };
}

async function run(store: Store, deps: Omit<Parameters<typeof processClips>[1], "now">, start: number, land: () => Promise<void>, rounds = 20) {
  let t = start;
  for (let i = 0; i < rounds; i++) {
    if (clipProcessDue(store, t)) await processClips(store, { ...deps, now: () => t });
    await land();
    t += 5000;
  }
}

test("judge3 repro: consent withdrawn while StartTrackEgress is in flight; the egress is stopped and its late file discarded", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-129-clips-"));
  try {
    const f = fixture();
    const egress = egressDouble(dir, () => grantConsent(f.store, f.session.id, f.laptop.device_credential_id, false, ["camera"]));
    await run(f.store, { egress: egress.service, outputDir: dir, filePrefix: "/out" }, f.now, egress.land);
    assert.deepEqual([...egress.running], [], "egress EG_1 was started after the withdrawal and never stopped");
    assert.deepEqual(await readdir(dir), [], "its file, written after the stop, is discarded");
    assert.deepEqual(Object.keys(f.store.clips.jobs), [], "and the cancelled job is gone once the egress ended");
    assert.equal(f.store.media.size, 0, "nothing recorded after the withdrawal is kept");
    assert.ok(f.store.audit.some((row) => row.action === "clips.cancelled_after_start"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("erasure while StartTrackEgress is in flight (the job row is removed): the egress is still stopped and its file discarded", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-129-clips-"));
  try {
    const f = fixture();
    const egress = egressDouble(dir, () => { cancelClips(f.store, new Set([f.session.id])); f.store.privacy.purged[f.session.id] = { at: Date.now(), batchId: "erasure" }; });
    assert.ok(Object.keys(f.store.clips.jobs).length > 0);
    await run(f.store, { egress: egress.service, outputDir: dir, filePrefix: "/out" }, f.now, egress.land);
    assert.deepEqual([...egress.running], []);
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(Object.keys(f.store.clips.jobs), []);
    assert.equal(f.store.media.size, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an unknown running egress of an exam room (lost start answer) is adopted from the signed webhook and stopped", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-129-clips-"));
  try {
    const f = fixture();
    for (const id of Object.keys(f.store.clips.jobs)) delete f.store.clips.jobs[id];
    const lostClip = randomUUID();
    const egress = egressDouble(dir, () => undefined);
    // The control plane restarted between StartTrackEgress and recording its answer: only LiveKit knows EG_1.
    const started = await egress.service.startTrack({ room: `exam-${f.exam.id}`, trackSid: "TR_webcam", filepath: `/out/${lostClip}` });
    assert.ok(started.ok);
    const webhook = { event: "egress_started", egressInfo: { egressId: "EG_1", roomName: `exam-${f.exam.id}`, status: "EGRESS_ACTIVE",
      track: { roomName: `exam-${f.exam.id}`, trackId: "TR_webcam", file: { filepath: `/out/${lostClip}` } } } };
    assert.equal(applyEgressWebhook(f.store, webhook).applied, true);
    assert.equal(f.store.clips.jobs[lostClip]?.status, "cancelled");
    // Another room's egress, or one not writing a clip path, is left alone.
    assert.equal(applyEgressWebhook(f.store, { egressInfo: { egressId: "EG_9", roomName: "other-room", status: "EGRESS_ACTIVE" } }).applied, false);
    assert.equal(applyEgressWebhook(f.store, { egressInfo: { egressId: "EG_8", roomName: `exam-${f.exam.id}`, status: "EGRESS_ACTIVE" } }).applied, false);
    await run(f.store, { egress: egress.service, outputDir: dir, filePrefix: "/out" }, f.now, egress.land);
    assert.deepEqual([...egress.running], []);
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(Object.keys(f.store.clips.jobs), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the egress output sweep deletes old files of no job, and keeps young files and files of live jobs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-129-clips-"));
  try {
    const live = randomUUID(), orphan = randomUUID(), young = randomUUID();
    const now = Date.now();
    const old = (now - EGRESS_ORPHAN_AGE_MS - 60_000) / 1000;
    for (const [name, at] of [[`${live}.mp4`, old], [`${orphan}.mp4`, old], [`${young}.mp4`, now / 1000], ["stray.tmp", old]] as const) {
      await writeFile(path.join(dir, name), MP4);
      await utimes(path.join(dir, name), at, at);
    }
    // Only egress-shaped names are swept (#132): `stray.tmp` is not egress output and stays.
    assert.equal(await sweepEgressOutput(new Set([live]), dir, now), 1);
    assert.deepEqual((await readdir(dir)).sort(), [`${live}.mp4`, `${young}.mp4`, "stray.tmp"].sort());
    assert.equal(await sweepEgressOutput(new Set(), path.join(dir, "missing"), now), 0, "a missing directory is not an error");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
