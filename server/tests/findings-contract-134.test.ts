// #134 item 1: the findings route validated a whole batch at once, and details string values could not
// hold ':'. One finding with details.stream = "laptop:screen_share" (what the worker sends) turned a
// batch of up to 50 into a 400, and the worker outbox dropped all of them for good.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { findingSchema, mintWorkerCredential, WORKER_FINDING_TYPES, type FindingInput } from "../src/triage.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
type Row = { source: string; type: string; details: Record<string, string | number> };
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, "contracts/v1/fixtures/worker-finding-details.json"), "utf8")) as { details: Row[] };

const ENV = { NODE_ENV: "test", LIVEKIT_URL: "ws://127.0.0.1:17880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "test-livekit-secret-that-is-long-enough-000",
  WORKER_SERVICE_TOKEN: "w".repeat(20) + "-worker-service-token-0001" } as const;

let seq = 0;
function finding(sessionId: string, patch: Partial<FindingInput> = {}): FindingInput {
  const now = Date.now();
  return { finding_id: `f-${++seq}-${randomUUID().slice(0, 8)}`, episode_id: `ep-${seq}-${randomUUID().slice(0, 8)}`, session_id: sessionId,
    type: "STREAM_STALLED", phase: "start", confidence: 0.9, started_at: now - 5_000, evidence: [], detector: { name: "track_presence", version: "1" }, ...patch };
}

test("#134 every details shape the worker sends passes the server's finding schema", () => {
  assert.ok(FIXTURE.details.length >= 10);
  for (const row of FIXTURE.details) {
    assert.ok((WORKER_FINDING_TYPES as readonly string[]).includes(row.type), row.type);
    const parsed = findingSchema.safeParse(finding(randomUUID(), { type: row.type as FindingInput["type"], details: row.details }));
    assert.ok(parsed.success, `${row.source} ${JSON.stringify(row.details)}: ${parsed.success ? "" : parsed.error.issues[0]?.message}`);
  }
  // Stream names in details (laptop streams, phone views) are allowed values.
  const workerSource = readFileSync(path.join(ROOT, "ai_worker/desk_view.py"), "utf8");
  const streams = /LAPTOP_STREAMS = \(([^)]*)\)/.exec(workerSource)?.[1].match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? [];
  assert.deepEqual(streams.sort(), ["laptop:camera", "laptop:microphone", "laptop:screen_share"]);
  for (const stream of [...streams, "phone:camera", "phone:front"]) {
    assert.ok(findingSchema.safeParse(finding(randomUUID(), { details: { reason: "missing", stream } })).success, stream);
  }
});

test("#134 the fixture covers every details key and literal string value in the worker's source", () => {
  const keys = new Set(FIXTURE.details.flatMap((row) => Object.keys(row.details)));
  const values = new Set(FIXTURE.details.flatMap((row) => Object.values(row.details).filter((v) => typeof v === "string")));
  const dir = path.join(ROOT, "ai_worker");
  const found: Array<{ file: string; dict: string }> = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".py"))) {
    const text = readFileSync(path.join(dir, file), "utf8");
    // `details={...}`, `details = {...} if ... else {...}`, and `def _details(self) -> dict: return {...}`.
    for (const match of text.matchAll(/details\s*=\s*(\{[^{}]*\})(?:\s*if[^{}\n]*else\s*(\{[^{}]*\}))?/g)) {
      for (const dict of match.slice(1)) if (dict) found.push({ file, dict });
    }
    for (const match of text.matchAll(/def _details\(self\)[^:]*:\s*return\s*(\{[^{}]*\})/g)) found.push({ file, dict: match[1] });
  }
  assert.ok(found.length >= 10, `found ${found.length} details literals`);
  const schema = findingSchema.shape.details.unwrap();
  for (const { file, dict } of found) {
    for (const [, key, literal] of dict.matchAll(/"([A-Za-z0-9_]+)"\s*:\s*(?:"([^"]*)")?/g)) {
      assert.ok(keys.has(key), `${file}: details key "${key}" is missing from contracts/v1/fixtures/worker-finding-details.json`);
      assert.match(key, /^[a-z_]{1,32}$/, `${file}: details key "${key}"`);
      if (literal !== undefined) {
        assert.ok(values.has(literal), `${file}: details value "${literal}" is missing from the fixture`);
        assert.ok(schema.safeParse({ [key]: literal }).success, `${file}: details value "${literal}" is refused by the server`);
      }
    }
  }
});

test("#134 a batch is validated finding by finding: one malformed finding is rejected alone, the rest are stored", async () => {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "F134", "Findings", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "c1", display_name: "C" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const session = store.sessions.get(store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp").session_id)!;
  session.connectivity = "online";
  session.desired = session.observed = "IN_EXAM";
  const server = http.createServer(createApp(loadConfig(ENV), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1/exams/${exam.id}/worker/findings`;
  const headers = { authorization: `Bearer ${mintWorkerCredential(store, exam).credential}`, "content-type": "application/json" };
  const post = (body: unknown) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const screen = finding(session.id, { details: { reason: "missing", stream: "laptop:screen_share" } });
    const bad = finding(session.id, { confidence: 7 });
    const noId = { ...finding(session.id), finding_id: 42 };
    const camera = finding(session.id, { details: { reason: "missing", stream: "laptop:camera" } });
    const response = await post({ findings: [screen, bad, noId, camera] });
    assert.equal(response.status, 200);
    const { results } = await response.json() as { results: Array<Record<string, unknown>> };
    assert.deepEqual(results.map((r) => [r.index, r.finding_id, r.status, r.code ?? null, r.retryable ?? null]), [
      [0, screen.finding_id, "accepted", null, null],
      [1, bad.finding_id, "rejected", "VALIDATION", false],
      [2, undefined, "rejected", "VALIDATION", false],
      [3, camera.finding_id, "accepted", null, null],
    ]);
    assert.match(String(results[1].error), /confidence/);
    assert.deepEqual(session.ai?.episodes.map((e) => e.details?.stream).sort(), ["laptop:camera", "laptop:screen_share"]);
    // The envelope still fails as a whole; a single finding keeps its shape (400 when malformed).
    assert.equal((await post({ findings: [] })).status, 400);
    assert.equal((await post({ findings: Array.from({ length: 51 }, () => finding(session.id)) })).status, 400);
    assert.equal((await post({ findings: [camera], extra: 1 })).status, 400);
    assert.equal((await post(bad)).status, 400);
    const single = await post(finding(session.id, { details: { reason: "missing", stream: "laptop:microphone" } }));
    assert.equal(single.status, 200, await single.clone().text());
    assert.equal((await single.json() as { status: string }).status, "accepted");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
