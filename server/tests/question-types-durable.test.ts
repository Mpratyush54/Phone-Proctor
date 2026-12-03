// A schemaVersion 2 exam through the production wiring (durable write queue, checkpoint, self-managed
// runner routes): sections, answers, a code run, submit, hidden-test grading, similarity and a rubric
// mark, then a restart from the checkpoint. With TEST_DATABASE_URL (and CHECKPOINT_VERIFY=1) every
// change must happen inside a store write; without it, a stub client.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { createApp, createAttemptGuard } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { DurableStore } from "../src/db/checkpoint.js";
import { runMigrations } from "../src/db/migrate.js";
import { admitMutation } from "../src/admission.js";
import { startAssessmentForSession } from "../src/assessment.js";
import { flatten } from "../src/questions/paper.js";
import { FakeRunner } from "./helpers/fake-runner.js";
import { ALL_TYPES } from "./helpers/papers.js";

async function durableFor(store: Store) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const client = { connect: async () => undefined, end: async () => undefined, on: () => client, query: async () => ({ rows: [] }) };
    const durable = new DurableStore(store, "postgres://unused@127.0.0.1:1/none", "secret", { client: () => client as never, groupCommitMs: 0 });
    (durable as unknown as { owned: boolean }).owned = true;
    return durable;
  }
  await runMigrations(url);
  for (let attempt = 0; ; attempt++) {
    const durable = new DurableStore(store, url, "test-encryption-key", { watchdogMs: 0 });
    try { await durable.initialize(); return durable; } catch (error) {
      if (attempt > 150 || !/Another control-plane/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function serve(store: Store, durable: DurableStore, runner: FakeRunner) {
  const live = new LiveDesk(store);
  const attemptGuard = createAttemptGuard(store);
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  app.use(attemptGuard);
  app.use(durable.middleware(admitMutation(store)));
  app.use(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, live, {
    mutate: (work, lane, options) => durable.run(work, lane, options), inspect: (work) => durable.read(work), attemptGuard, runner }));
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

test("a v2 exam (sections, code runs, grading, similarity, rubric marks) runs through the write queue and survives a restart", { timeout: 120_000 }, async () => {
  const store = new Store("durable-v2");
  const durable = await durableFor(store);
  const runner = new FakeRunner();
  let running = await serve(store, durable, runner);
  let next: DurableStore | undefined;
  try {
    const setup = await durable.run(() => {
      const seeded = store.seedDev();
      const staff = store.createStaffSession(seeded.orgId, seeded.userId);
      store.markStepUp(staff.raw);
      const ctx = store.lookupStaff(staff.raw)!;
      const exam = store.createExam(ctx, "V2D" + Date.now(), "Durable v2", { camera: true });
      return { ...seeded, staff, exam };
    });
    const staffHeaders = { cookie: `pp_session=${setup.staff.raw}`, "x-csrf-token": setup.staff.csrf, "content-type": "application/json" };
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = staffHeaders) => {
      const response = await fetch(running.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      return { status: response.status, json: text ? JSON.parse(text) : null };
    };
    const saved = await call("PUT", `/exams/${setup.exam.id}/assessment`, ALL_TYPES, { ...staffHeaders, "if-match": "0" });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const ids = await durable.run(() => {
      const ctx = store.lookupStaff(setup.staff.raw)!;
      store.importRoster(ctx, setup.exam.id, [{ student_external_id: "V2-1", display_name: "Durable v2 candidate" }]);
      store.openExam(ctx, setup.exam.id);
      const enrollment = [...store.enrollments.values()].find((e) => e.examId === setup.exam.id)!;
      const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "durable-device");
      const session = store.sessions.get(laptop.session_id)!;
      session.connectivity = "online";
      store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id });
      return { enrollmentId: enrollment.id, sessionId: session.id, laptop };
    });
    const code = await call("POST", `/exams/${setup.exam.id}/candidate-codes`, { enrollmentId: ids.enrollmentId });
    assert.equal(code.status, 201);
    const proof = (await call("POST", `/desktop/${ids.sessionId}/open`, {}, { authorization: `Bearer ${ids.laptop.refresh_token}`, "x-device-credential-id": ids.laptop.device_credential_id, "content-type": "application/json" })).json.desktop_proof;
    const joinResponse = await fetch(running.base + "/candidate/join", { method: "POST", headers: { "x-exam-desktop": proof, "content-type": "application/json" }, body: JSON.stringify({ code: code.json.code }) });
    assert.equal(joinResponse.status, 200);
    const cookie = joinResponse.headers.get("set-cookie")!.split(";")[0];
    const csrf = (await joinResponse.json()).csrf as string;
    await durable.run(() => {
      const session = store.sessions.get(ids.sessionId)!;
      session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
      startAssessmentForSession(store, session.id, true);
    });
    const candidateHeaders = { "x-exam-desktop": proof, cookie, "x-candidate-csrf": csrf, "content-type": "application/json" };
    const cand = (method: string, path: string, body?: unknown) => call(method, `/candidate/${path}`, body, candidateHeaders);
    const attempt = () => store.examAttempts.get(ids.enrollmentId)!;
    const leaf = (id: string) => attempt().order.indexOf(flatten(ALL_TYPES).leaves.find((l) => l.question.id === id)!.index);
    for (const index of [1, 2]) assert.equal((await cand("POST", "section", { index, version: attempt().version })).status, 200);
    const start = attempt().layout![2].start;
    for (let n = start; n <= start + 5; n++) assert.equal((await cand("POST", "open", { number: n })).status, 200);
    const js = "function twoSum(nums, target) { for (let i = 0; i < nums.length; i++) for (let j = i + 1; j < nums.length; j++) if (nums[i] + nums[j] === target) return [i, j]; }";
    assert.equal((await cand("PATCH", "answer", { number: leaf("code1"), version: attempt().version, value: { language: "javascript", code: js } })).status, 200);
    const run = await cand("POST", "run", { number: leaf("code1"), answer: { language: "javascript", code: js } });
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.equal(run.json.results[0].passed, true);
    const design = { diagram: { nodes: [{ id: "a", type: "client", label: "Browser" }], edges: [] }, sections: { apis: "POST /links" } };
    assert.equal((await cand("PATCH", "answer", { number: leaf("hld1"), version: attempt().version, value: design })).status, 200);
    assert.equal((await cand("POST", "submit", { version: attempt().version })).status, 200);
    const graded = await call("POST", `/exams/${setup.exam.id}/results/grade`, {});
    assert.equal(graded.status, 200, JSON.stringify(graded.json));
    assert.ok(graded.json.graded >= 1);
    assert.equal((await call("POST", `/exams/${setup.exam.id}/results/similarity`, {})).status, 200);
    const hld = flatten(ALL_TYPES).leaves.find((l) => l.question.id === "hld1")!.index;
    const marked = await call("PUT", `/exams/${setup.exam.id}/results/${ids.enrollmentId}/marks/${hld}`, { criteria: { arch: 3, data: 2, scale: 1.5 }, version: 0 });
    assert.equal(marked.status, 200, JSON.stringify(marked.json));
    assert.equal(marked.json.mark.points, 6.5);
    const before = (await call("GET", `/exams/${setup.exam.id}/results/${ids.enrollmentId}`)).json;
    if (!process.env.TEST_DATABASE_URL) return;
    // Restart from the checkpoint: sections, gradings, runs, rubric marks are durable.
    await running.close();
    await durable.close();
    const fresh = new Store("durable-v2");
    next = await durableFor(fresh);
    running = await serve(fresh, next, runner);
    const again = fresh.examAttempts.get(ids.enrollmentId)!;
    assert.deepEqual(again.layout, attempt().layout);
    assert.equal(again.sections![1].closed, "submitted");
    assert.ok(Object.keys(fresh.codeGrades.get(ids.enrollmentId) ?? {}).length >= 1);
    assert.ok((fresh.codeRuns.get(ids.enrollmentId) ?? []).length >= 1);
    assert.deepEqual(fresh.resultMarks.get(ids.enrollmentId)![hld].criteria, { arch: 3, data: 2, scale: 1.5 });
    const after = (await call("GET", `/exams/${setup.exam.id}/results/${ids.enrollmentId}`)).json;
    assert.equal(after.points, before.points);
  } finally {
    await running.close();
    if (next) await next.close(); else await durable.close();
  }
});
