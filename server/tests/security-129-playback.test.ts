// #129 (finding 5): every play of an evidence clip has an access-log row, whatever its Range header.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { EvidenceStorage } from "../src/evidence.js";
import { Store, type Role } from "../src/store.js";
import { CLIP_PLAY_WINDOW_MS, ClipPlays } from "../src/clips.js";

const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "test-livekit-secret-that-is-long-enough-000" } as const;
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(4096, 7)]);

function staff(store: Store, orgId: string, name: string, roles: Role[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf } };
}

test("clip playback: a Range request that does not start at byte 0 is logged when it opens a play; seeks within that play are not", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pp-129-play-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = dir;
  try {
    const store = new Store();
    const { orgId, userId } = store.seedDev();
    const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
    const exam = store.createExam(ctx, "PLAY", "Playback", { camera: true, media_transport: "livekit" });
    store.importRoster(ctx, exam.id, [{ student_external_id: "p1", display_name: "P" }]);
    store.openExam(ctx, exam.id);
    const enrollment = [...store.enrollments.values()][0];
    const sessionId = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp").session_id;
    const a = staff(store, orgId, "invig-a", ["invigilator"]);
    const b = staff(store, orgId, "invig-b", ["invigilator"]);
    store.assignStaff(ctx, exam.id, a.id, "invigilator");
    store.assignStaff(ctx, exam.id, b.id, "invigilator");
    const assetId = randomUUID();
    await new EvidenceStorage(dir, store.keyring).put(assetId, MP4);
    store.media.set(assetId, Object.assign({ id: assetId, orgId, sessionId, key: `${orgId}/${sessionId}/${assetId}`, type: "video/mp4", bytes: MP4.length,
      sha256: createHash("sha256").update(MP4).digest("hex"), status: "verified", attempts: 0 }, { purpose: "clip", clipId: randomUUID() }) as never);

    const server = http.createServer(createApp(loadConfig(ENV), store));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1/media/${assetId}/clip`;
    const views = (user: string) => store.audit.filter((row) => row.action === "evidence.clip_view" && row.actorId === user).length;
    try {
      // The judge's request: Range: bytes=1- skipped the access log.
      const first = await fetch(url, { headers: { ...a.headers, range: "bytes=1-" } });
      assert.equal(first.status, 206);
      assert.deepEqual(Buffer.from(await first.arrayBuffer()), MP4.subarray(1));
      assert.equal(views(a.id), 1, "a play that starts with a Range request past byte 0 is logged");
      // Seeking within that play is not another row.
      for (const range of ["bytes=100-199", "bytes=1-", "bytes=-50"]) {
        assert.equal((await fetch(url, { headers: { ...a.headers, range } })).status, 206);
      }
      assert.equal(views(a.id), 1);
      // Another person's first request is theirs to log, Range or not.
      assert.equal((await fetch(url, { headers: { ...b.headers, range: "bytes=2048-" } })).status, 206);
      assert.equal(views(b.id), 1);
      // A new play from the start is logged as before.
      assert.equal((await fetch(url, { headers: a.headers })).status, 200);
      assert.equal(views(a.id), 2);
      const row = store.audit.filter((r) => r.action === "evidence.clip_view")[0].payload as { asset_id: string; range?: string };
      assert.equal(row.asset_id, assetId);
      assert.equal(row.range, `1-${MP4.length - 1}`);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  } finally {
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("clip plays: a logged play covers its window only; the record is bounded", () => {
  const plays = new ClipPlays(CLIP_PLAY_WINDOW_MS, 3);
  plays.note("u", "a", 0);
  assert.equal(plays.recent("u", "a", CLIP_PLAY_WINDOW_MS - 1), true);
  assert.equal(plays.recent("u", "a", CLIP_PLAY_WINDOW_MS), false, "after the window a seek opens a new logged play");
  assert.equal(plays.recent("v", "a", 1), false);
  assert.equal(plays.recent("u", "b", 1), false);
  for (const asset of ["b", "c", "d"]) plays.note("u", asset, 10);
  assert.equal(plays.recent("u", "a", 11), false, "the oldest entry made room");
  assert.equal(plays.recent("u", "d", 11), true);
});
