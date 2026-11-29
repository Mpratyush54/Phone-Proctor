import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { ANSWER_GRACE_MS, sectionDeadline, settleAssessments } from "../src/assessment.js";
import { flatten } from "../src/questions/paper.js";
import { RunLimiter, type RunnerClient } from "../src/coding.js";
import { startedCandidate } from "./helpers/candidate.js";
import { FakeRunner } from "./helpers/fake-runner.js";
import { ALL_TYPES } from "./helpers/papers.js";

delete process.env.DATABASE_URL;

async function serve(store: Store, runner: RunnerClient | null, extra: Record<string, string> = {}) {
  const live = new LiveDesk(store);
  const app = createApp(loadConfig({ NODE_ENV: "test", ...extra } as NodeJS.ProcessEnv), store, live, { runner });
  const server = http.createServer(app);
  server.on("upgrade", (req, socket, head) => app.locals.terminalUpgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as import("node:net").AddressInfo;
  return { base: `http://127.0.0.1:${port}/api/v1`, port,
    close: async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

const paper = () => ({ ...structuredClone(ALL_TYPES), version: 1 });
const leafIndex = (id: string) => flatten(ALL_TYPES).leaves.find((l) => l.question.id === id)!.index;
/** Strings only marking may see: none may appear in anything the candidate receives. */
const SECRETS = ["count(e.id)", "'C'", "[[3,2,4],6]", "[[3,3],6]", "100000\\n", "2 a b c", "Paris", "cos(x)", "zero", "New Delhi\",\"pairs", "\"correct\"", "\"accepted\"", "\"hidden\"", "\"expected\":\"SELECT", "\"rubric\"", "\"criteria\""];
function assertNoSecrets(where: string, body: unknown) {
  const text = JSON.stringify(body);
  for (const s of SECRETS) assert.ok(!text.includes(s), `${where} leaks ${s}`);
}

async function setup(runner: RunnerClient | null = new FakeRunner()) {
  const store = new Store("question-types-pepper");
  const server = await serve(store, runner);
  const c = await startedCandidate(store, server.base, paper());
  const attempt = store.examAttempts.get(c.enrollment.id)!;
  const position = (id: string) => attempt.order.indexOf(leafIndex(id));
  const view = async (number?: number) => (await c.candidate(number === undefined ? "assessment" : `assessment?number=${number}`)).json;
  /** Open questions in order up to `number` (the server serves one ahead of the furthest reached). */
  const openTo = async (number: number) => {
    const start = attempt.layout![attempt.current ?? 0].start;
    let last;
    for (let n = Math.max(start, attempt.reached ?? start); n <= number; n++) last = await c.candidate("open", "POST", { number: n });
    return last!;
  };
  const save = (number: number, value: unknown) => c.candidate("answer", "PATCH", { number, version: store.examAttempts.get(c.enrollment.id)!.version, value });
  const section = (index: number) => c.candidate("section", "POST", { index, version: store.examAttempts.get(c.enrollment.id)!.version });
  return { store, server, c, attempt, position, view, openTo, save, section, runner: runner as FakeRunner };
}

test("a v2 paper saves through the contract schema; broken papers are refused with the problem named", async () => {
  const store = new Store("question-types-pepper");
  const server = await serve(store, null);
  try {
    const { orgId, userId } = store.seedDev();
    const staff = store.createStaffSession(orgId, userId);
    store.markStepUp(staff.raw);
    const exam = store.createExam(store.lookupStaff(staff.raw)!, "V2", "All types", { camera: true });
    const headers = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
    const put = async (body: unknown, version: number) => {
      const r = await fetch(`${server.base}/exams/${exam.id}/assessment`, { method: "PUT", headers: { ...headers, "if-match": String(version) }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    };
    const saved = await put(ALL_TYPES, 0);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.assessment.sections.length, 3);
    const bad = structuredClone(ALL_TYPES);
    (bad.sections[0].questions[0] as { correct: number[] }).correct = [9];
    let r = await put(bad, 1);
    assert.equal(r.status, 400);
    assert.match(r.json.error, /sections\.0\.questions\.0/);
    const unknown = structuredClone(ALL_TYPES) as unknown as { sections: { questions: Record<string, unknown>[] }[] };
    unknown.sections[0].questions[0].answerKeyForCandidates = true;
    r = await put(unknown, 1);
    assert.equal(r.status, 400);
    assert.match(r.json.error, /answerKeyForCandidates/);
    const nested = structuredClone(ALL_TYPES) as unknown as { sections: { questions: Record<string, unknown>[] }[] };
    (nested.sections[0].questions[8].questions as unknown[]).push({ id: "deep", type: "passage", content: [], questions: [] });
    r = await put(nested, 1);
    assert.equal(r.status, 400);
    // A big embedded image fits the paper route's own body limit.
    const pic = structuredClone(ALL_TYPES);
    (pic.sections[0].questions[0] as { content?: unknown[] }).content = [{ type: "image", alt: "chart", src: "data:image/png;base64," + "A".repeat(500_000) }];
    r = await put(pic, 1);
    assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  } finally { await server.close(); }
});

test("delivery: only the current section's questions, never a key; sections gate, no going back, per-section deadline", async () => {
  const t = await setup();
  try {
    const { store, c, attempt, position, view, openTo, save, section } = t;
    assert.deepEqual(attempt.layout!.map((l) => l.count), [10, 1, 6], "section B's pool gives each candidate one question");
    let v = await view();
    assert.equal(v.schemaVersion, 2);
    assert.equal(v.section, 0);
    assert.equal(v.sections[1].status, "not_started");
    assert.equal(v.sections[1].noGoingBack, true);
    assert.equal(v.question.number, 0);
    assertNoSecrets("first view", v);
    // Every question of section A, as served: none carries a key.
    for (let n = 0; n < 10; n++) { const opened = await openTo(n); assert.equal(opened.status, 200); assertNoSecrets(`question ${n}`, opened.json); }
    // Section B's question is not released before B starts, by read or by open.
    const b = attempt.layout![1].start;
    v = await view(b);
    assert.equal(v.question.number, 0, "a read for another section gets the current section's first question");
    assert.equal((await c.candidate("open", "POST", { number: b })).status, 409);
    assert.equal((await section(2)).status, 409, "sections open in order");
    // Answers of every auto type, with ids from the view.
    const mcq1 = (await c.candidate(`assessment?number=${position("mcq1")}`)).json.question;
    const wrong = mcq1.options.find((o: { text: string }) => o.text === "21").id;
    assert.equal((await save(position("mcq1"), { selected: [wrong] })).status, 200);
    assert.equal((await save(position("num1"), { value: "3.14" })).status, 200);
    assert.equal((await save(position("short1"), { text: "paris" })).status, 200);
    assert.equal((await save(position("num1"), "3.14")).status, 400, "v2 answers take the type's shape");
    // Into section B (no going back), then on to C: B is submitted on leaving it.
    let moved = await section(1);
    assert.equal(moved.status, 200);
    assert.equal(moved.json.question.number, b);
    assert.match(moved.json.question.type, /long_text/);
    assertNoSecrets("section B", moved.json);
    assert.ok(moved.json.sections[1].deadline > Date.now(), "a timed section has its own deadline");
    assert.equal((await save(b, { text: "Chaining puts colliding keys in a list." })).status, 200);
    moved = await section(2);
    assert.equal(moved.status, 200);
    assert.equal(store.examAttempts.get(c.enrollment.id)!.sections![1].closed, "submitted");
    const back = await section(1);
    assert.equal(back.status, 409);
    assert.match(back.json.error, /submitted/);
    assert.equal((await section(0)).status, 200, "a section without no-going-back can be revisited");
    assert.equal((await save(b, { text: "changed" })).status, 409, "a submitted section takes no answers");
    assert.equal((await section(2)).status, 200);
    v = await view();
    for (const q of [moved.json.question, v.question]) assertNoSecrets("section C", q);
  } finally { await t.server.close(); }
});

test("a timed section closes at its own deadline (plus the save grace), moves the candidate on and keeps its answers", async () => {
  const t = await setup();
  try {
    const { store, c, attempt, section, save } = t;
    await section(1);
    const b = attempt.layout![1].start;
    assert.equal((await save(b, { text: "draft" })).status, 200);
    const paper = store.assessments.get(c.exam.id)!;
    const deadline = sectionDeadline(store, attempt, paper, 1)!;
    assert.ok(Math.abs(deadline - (attempt.sections![1].startedAt! + 30 * 60_000)) < 1000);
    // Before the worker closes it, a section past its time (and grace) already refuses answers.
    const started = attempt.sections![1].startedAt!;
    attempt.sections![1].startedAt = started - 31 * 60_000;
    const late = await save(b, { text: "too late" });
    assert.equal(late.status, 409, "past the section's time and grace, no answer is taken");
    assert.equal((await c.candidate(`assessment?number=${b}`)).json.sectionClosing, true);
    attempt.sections![1].startedAt = started;
    settleAssessments(store, deadline + ANSWER_GRACE_MS - 1);
    assert.equal(attempt.sections![1].closed, undefined, "not before deadline + grace");
    settleAssessments(store, deadline + ANSWER_GRACE_MS);
    assert.equal(attempt.sections![1].closed, "time_limit");
    assert.equal(attempt.current, 2, "moved on to the next section");
    assert.equal(attempt.receipt, undefined, "the exam goes on");
    assert.match(String(Object.values(attempt.answers).find((a) => a.includes("draft"))), /draft/, "saved answers are kept");
  } finally { await t.server.close(); }
});

test("results: negative marking, partial credit, manual rubric marks, hidden-test grading; CSV per question", async () => {
  const runner = new FakeRunner();
  const t = await setup(runner);
  try {
    const { store, c, attempt, position, save, section, openTo } = t;
    const q = async (id: string) => (await c.candidate(`assessment?number=${position(id)}`)).json.question;
    await openTo(9);
    const mcq1 = await q("mcq1");
    await save(position("mcq1"), { selected: [mcq1.options.find((o: { text: string }) => o.text === "21").id] }); // wrong: -0.5
    const mcq2 = await q("mcq2");
    await save(position("mcq2"), { selected: mcq2.options.filter((o: { text: string }) => ["2", "4"].includes(o.text)).map((o: { id: string }) => o.id) }); // 2 of 3
    await save(position("num1"), { value: "3.141" }); // 1
    await section(1);
    await save(attempt.layout![1].start, { text: "An answer." });
    await section(2);
    const start = attempt.layout![2].start;
    await openTo(start + 5);
    const code = "function twoSum(nums, target) { const s = new Map(); for (let i = 0; i < nums.length; i++) { if (s.has(target - nums[i])) return [s.get(target - nums[i]), i]; s.set(nums[i], i); } }";
    assert.equal((await save(position("code1"), { language: "javascript", code })).status, 200);
    const sql = "SELECT d.name, count(e.id) AS n FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY d.name ORDER BY n DESC, d.name";
    assert.equal((await save(position("sql1"), { sql })).status, 200);
    const submitted = await c.candidate("submit", "POST", { version: store.examAttempts.get(c.enrollment.id)!.version });
    assert.equal(submitted.status, 200);
    const url = `${t.server.base}/exams/${c.exam.id}/results`;
    const staff = { ...c.staffHeaders };
    store.markStepUp(c.staff.raw);
    let detail = await (await fetch(`${url}/${c.enrollment.id}`, { headers: staff })).json();
    const byId = (id: string) => detail.answers.find((a: { index: number }) => a.index === leafIndex(id));
    assert.equal(byId("mcq1").points, -0.5, "negative marking");
    assert.equal(byId("mcq2").points, 2, "partial credit");
    assert.equal(byId("num1").points, 1);
    assert.equal(byId("code1").points, null, "waits for hidden tests");
    // Hidden tests run only on request, in the runner, after submission.
    runner.programs = [];
    const graded = await (await fetch(`${url}/grade`, { method: "POST", headers: staff, body: "{}" })).json();
    assert.ok(graded.graded >= 2, JSON.stringify(graded));
    assert.deepEqual(runner.programs.find((p) => p.language === "javascript")!.tests.map((x) => x.id), ["h1", "h2"]);
    detail = await (await fetch(`${url}/${c.enrollment.id}`, { headers: staff })).json();
    assert.equal(byId("code1").points, 4);
    assert.deepEqual(byId("code1").grading.tests.map((x: { passed: boolean }) => x.passed), [true, true]);
    assert.equal(byId("sql1").points, 2, "the SQL answer matches the expected query on the hidden variant");
    // Rubric marking: points per criterion add up.
    const long = detail.answers.find((a: { type: string; criteria?: unknown }) => a.type === "long_text");
    const markUrl = `${url}/${c.enrollment.id}/marks/${long.index}`;
    if (long.criteria) {
      let m = await fetch(markUrl, { method: "PUT", headers: staff, body: JSON.stringify({ criteria: { c1: 4 }, version: 0 }) });
      assert.equal(m.status, 400, "a criterion over its maximum");
      m = await fetch(markUrl, { method: "PUT", headers: staff, body: JSON.stringify({ criteria: { c1: 2, c2: 1.5 }, version: 0 }) });
      assert.equal(m.status, 200);
      assert.equal((await m.json()).mark.points, 3.5);
    } else {
      assert.equal((await fetch(markUrl, { method: "PUT", headers: staff, body: JSON.stringify({ points: 3.5, version: 0 }) })).status, 200);
    }
    assert.equal((await fetch(`${url}/${c.enrollment.id}/marks/${leafIndex("mcq1")}`, { method: "PUT", headers: staff, body: JSON.stringify({ points: 1, version: 0 }) })).status, 400, "auto-scored");
    const csv = await (await fetch(`${url}.csv`, { headers: staff })).text();
    const [header, row] = csv.trim().split("\r\n");
    assert.equal(header.split(",").length, 2 + flatten(ALL_TYPES).leaves.length + 4);
    assert.match(row, /-0\.5/);
  } finally { await t.server.close(); }
});

test("Run: visible samples only, never hidden tests or the expected query; limited per attempt, not per address", async () => {
  const runner = new FakeRunner();
  const t = await setup(runner);
  try {
    const { c, attempt, position, section, openTo } = t;
    // Not open yet: section C has not started.
    assert.equal((await c.candidate("run", "POST", { number: position("code1"), answer: { language: "javascript", code: "x" } })).status, 409);
    await section(1); await section(2);
    await openTo(attempt.layout![2].start + 5);
    const good = "function twoSum(nums, target) { console.log('hi'); for (let i = 0; i < nums.length; i++) for (let j = i + 1; j < nums.length; j++) if (nums[i] + nums[j] === target) return [i, j]; }";
    const run = await c.candidate("run", "POST", { number: position("code1"), answer: { language: "javascript", code: good } });
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.deepEqual(run.json.results.map((r: { id: string; passed: boolean }) => [r.id, r.passed]), [["s1", true]]);
    assert.equal(run.json.results[0].stdout.trim(), "hi");
    assertNoSecrets("run", run.json);
    assert.deepEqual(runner.programs.at(-1)!.tests.map((x) => x.id), ["s1"], "the runner got the sample only");
    const custom = await c.candidate("run", "POST", { number: position("code1"), answer: { language: "javascript", code: good }, stdin: "[[1,2],3]" });
    assert.equal(custom.json.results[0].returned, "[0,1]");
    assert.equal(custom.json.results[0].passed, undefined, "custom input has no verdict");
    const sql = await c.candidate("run", "POST", { number: position("sql1"), answer: { sql: "SELECT name, 1 AS n FROM dept" } });
    assert.equal(sql.status, 200);
    assert.equal(sql.json.matches, false);
    assert.deepEqual(sql.json.expected.columns, ["name", "n"]);
    assertNoSecrets("sql run", sql.json);
    assert.ok(t.runner.queries.every((q) => !q.setup.includes("'C'")), "hidden data variants never run for the candidate");
    assert.equal((await c.candidate("run", "POST", { number: position("sql1"), answer: { sql: "COPY dept TO '/tmp/x'" } })).status, 400);
    assert.equal((await c.candidate("run", "POST", { number: position("mcq1"), answer: { selected: [] } })).status, 409, "not a code question / other section");
    // Every run is logged for staff.
    const log = await (await fetch(`${t.server.base}/exams/${c.exam.id}/results/${c.enrollment.id}/runs`, { headers: c.staffHeaders })).json();
    assert.ok(log.items.length >= 3);
    assert.ok(log.items.some((r: { input?: string }) => r.input === "[[1,2],3]"));
  } finally { await t.server.close(); }
});

test("run limits are per attempt: one at a time and a few a minute; another candidate behind the same address is unaffected", async () => {
  const limiter = new RunLimiter({ perMinute: 3, perAttempt: 5 });
  const release = limiter.acquire("a", 0);
  assert.throws(() => limiter.acquire("a", 1), /still going/);
  limiter.acquire("b", 1)();
  release();
  limiter.acquire("a", 2)(); limiter.acquire("a", 3)();
  assert.throws(() => limiter.acquire("a", 4), /last minute/);
  limiter.acquire("a", 61_000)(); limiter.acquire("a", 61_001)();
  assert.throws(() => limiter.acquire("a", 200_000), /all the runs/);
  limiter.acquire("c", 200_000)();
  // Through the API: a slow run holds the attempt's one slot.
  const runner = new FakeRunner();
  runner.delayMs = 400;
  const t = await setup(runner);
  try {
    const { c, attempt, position, section, openTo } = t;
    await section(1); await section(2);
    await openTo(attempt.layout![2].start + 5);
    const body = { number: position("code1"), answer: { language: "javascript", code: "function twoSum(){ return [0,1]; }" } };
    const [first, second] = await Promise.all([c.candidate("run", "POST", body), new Promise((r) => setTimeout(r, 100)).then(() => c.candidate("run", "POST", body))]);
    assert.deepEqual([first.status, second.status].sort(), [200, 429]);
    let statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await c.candidate("run", "POST", body)).status);
    assert.ok(statuses.includes(429), "the per-minute limit applies");
    statuses = statuses.filter((s) => s === 200);
    assert.ok(statuses.length <= 9);
    // Another candidate behind the same address (the whole college shares one) runs while this one is busy.
    const other = await startedCandidate(t.store, t.server.base, paper());
    const otherAttempt = t.store.examAttempts.get(other.enrollment.id)!;
    for (const index of [1, 2]) await other.candidate("section", "POST", { index, version: otherAttempt.version });
    for (let n = otherAttempt.layout![2].start; n <= otherAttempt.layout![2].start + 5; n++) await other.candidate("open", "POST", { number: n });
    const otherBody = { number: otherAttempt.order.indexOf(flatten(ALL_TYPES).leaves.find((l) => l.question.id === "code1")!.index), answer: body.answer };
    await new Promise((r) => setTimeout(r, 61_000 / 60));
    const [mine, theirs] = await Promise.all([c.candidate("run", "POST", body), new Promise((r) => setTimeout(r, 50)).then(() => other.candidate("run", "POST", otherBody))]);
    assert.equal(theirs.status, 200, `another attempt is never limited by this one (${mine.status})`);
  } finally { await t.server.close(); }
});

test("terminal: one-time ticket, start message, streamed stdin/stdout, logged; refused after use", async () => {
  const t = await setup();
  try {
    const { c, attempt, position, section, openTo } = t;
    await section(1); await section(2);
    await openTo(attempt.layout![2].start + 5);
    const issued = await c.candidate("terminal", "POST", { number: position("code2") });
    assert.equal(issued.status, 201);
    const url = `ws://127.0.0.1:${t.server.port}${issued.json.url}`;
    const ws = new WebSocket(url);
    const got: { type: string; data?: string }[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "start", language: "python", code: "print(input().upper())" }));
        ws.send(JSON.stringify({ type: "stdin", data: "hello\n" }));
        setTimeout(() => ws.send(JSON.stringify({ type: "eof" })), 100);
      });
      ws.on("message", (m) => { got.push(JSON.parse(String(m))); });
      ws.on("close", () => resolve());
      ws.on("error", reject);
    });
    assert.ok(got.some((m) => m.type === "stdout" && m.data === "HELLO\n"), JSON.stringify(got));
    assert.ok(got.some((m) => m.type === "exit"));
    const again = new WebSocket(url);
    const refused = await new Promise((resolve) => { again.on("error", () => resolve(true)); again.on("open", () => resolve(false)); });
    assert.equal(refused, true, "a ticket works once");
    await new Promise((r) => setTimeout(r, 50));
    const log = await (await fetch(`${t.server.base}/exams/${c.exam.id}/results/${c.enrollment.id}/runs`, { headers: c.staffHeaders })).json();
    const session = log.items.find((r: { kind: string }) => r.kind === "terminal");
    assert.ok(session, "the terminal session is logged");
    assert.match(session.transcript, /hello\nHELLO/);
  } finally { await t.server.close(); }
});

test("code similarity raises review items and never changes a mark", async () => {
  const runner = new FakeRunner();
  const store = new Store("question-types-pepper");
  const server = await serve(store, runner);
  try {
    const code = "function twoSum(nums, target) {\n  const seen = new Map();\n  for (let i = 0; i < nums.length; i++) {\n    const want = target - nums[i];\n    if (seen.has(want)) return [seen.get(want), i];\n    seen.set(nums[i], i);\n  }\n  return [];\n}\n";
    const renamed = code.replace(/seen/g, "memo").replace(/want/g, "need");
    const candidates = [];
    for (const answer of [code, renamed]) {
      const c = await startedCandidate(store, server.base, paper());
      const attempt = store.examAttempts.get(c.enrollment.id)!;
      const move = (index: number) => c.candidate("section", "POST", { index, version: store.examAttempts.get(c.enrollment.id)!.version });
      await move(1); await move(2);
      const start = attempt.layout![2].start;
      for (let n = start; n <= start + 5; n++) await c.candidate("open", "POST", { number: n });
      await c.answer(attempt.order.indexOf(leafIndex("code1")), "x").catch(() => undefined);
      const r = await c.candidate("answer", "PATCH", { number: attempt.order.indexOf(leafIndex("code1")), version: attempt.version, value: { language: "javascript", code: answer } });
      assert.equal(r.status, 200);
      assert.equal((await c.candidate("submit", "POST", { version: attempt.version })).status, 200);
      candidates.push(c);
    }
    // Both candidates are in different exams here; put the second on the first one's exam for the check.
    const [a, b] = candidates;
    store.enrollments.get(b.enrollment.id)!.examId = a.exam.id;
    store.sessions.get(b.session.id)!.examId = a.exam.id;
    const url = `${server.base}/exams/${a.exam.id}/results`;
    await fetch(`${url}/grade`, { method: "POST", headers: a.staffHeaders, body: "{}" });
    const before = await (await fetch(url, { headers: a.staffHeaders })).json();
    const report = await fetch(`${url}/similarity`, { method: "POST", headers: a.staffHeaders, body: "{}" });
    assert.equal(report.status, 200);
    const pairs = (await report.json()).pairs;
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].question, leafIndex("code1"));
    const items = [...store.triageItems.values()].filter((i) => i.types.includes("CODE_SIMILARITY"));
    assert.equal(items.length, 2, "one review item per candidate");
    assert.ok(items.every((i) => i.severity === "low" && i.status === "open"));
    const after = await (await fetch(url, { headers: a.staffHeaders })).json();
    assert.deepEqual(after.items.map((r: { points: number; status: string }) => [r.points, r.status]), before.items.map((r: { points: number; status: string }) => [r.points, r.status]),
      "similarity never changes a mark or a status");
    const detail = await (await fetch(`${url}/${a.enrollment.id}`, { headers: a.staffHeaders })).json();
    assert.equal(detail.answers.find((x: { index: number }) => x.index === leafIndex("code1")).similarity[0].other, b.enrollment.id);
  } finally { await server.close(); }
});

test("handwritten: the paired phone uploads answer-sheet photos; the laptop sees the count; markers see the photos", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pp-sheets-"));
  const previous = process.env.EVIDENCE_DIR;
  process.env.EVIDENCE_DIR = directory;
  const store = new Store("question-types-pepper");
  const server = await serve(store, null, { EVIDENCE_DIR: directory });
  try {
    const c = await startedCandidate(store, server.base, paper());
    const attempt = store.examAttempts.get(c.enrollment.id)!;
    const move = (index: number) => c.candidate("section", "POST", { index, version: store.examAttempts.get(c.enrollment.id)!.version });
    const phone = store.redeemPhonePairing(c.session.id, store.issuePairingToken(c.ctx, c.session.id).token);
    const headers = { "content-type": "application/json", authorization: `Bearer ${phone.refresh_token}`, "x-device-credential-id": phone.device_credential_id };
    const sheets = `${server.base}/sessions/${c.session.id}/answer-sheets`;
    const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#fff" } }).jpeg().toBuffer();
    const photo = (number: number) => ({ number, content_type: "image/jpeg", data_base64: jpeg.toString("base64"), sha256: createHash("sha256").update(jpeg).digest("hex") });
    const hand = attempt.order.indexOf(leafIndex("hand1"));
    assert.deepEqual((await (await fetch(sheets, { headers })).json()).items, [], "not open before its section and question");
    assert.equal((await fetch(sheets, { method: "POST", headers, body: JSON.stringify(photo(hand)) })).status, 409);
    await move(1); await move(2);
    for (let n = attempt.layout![2].start; n <= hand; n++) await c.candidate("open", "POST", { number: n });
    const open = (await (await fetch(sheets, { headers })).json()).items;
    assert.deepEqual(open.map((i: { number: number; max_images: number }) => [i.number, i.max_images]), [[hand, 3]]);
    const versionBefore = attempt.version;
    const up = await fetch(sheets, { method: "POST", headers, body: JSON.stringify(photo(hand)) });
    assert.equal(up.status, 201, await up.clone().text());
    const asset = (await up.json()).asset_id;
    assert.equal(attempt.version, versionBefore + 1, "a new answer version");
    assert.equal(attempt.chain!.length, versionBefore + 1, "and an answer-chain entry");
    const laptop = (await c.candidate(`assessment?number=${hand}`)).json.question;
    assert.equal(laptop.images, 1);
    assert.equal((await c.candidate("answer", "PATCH", { number: hand, version: attempt.version, value: { images: ["x"] } })).status, 400, "the laptop cannot set it");
    assert.equal((await fetch(sheets, { method: "POST", headers: { ...headers, authorization: "Bearer wrong" }, body: JSON.stringify(photo(hand)) })).status, 401);
    assert.equal((await c.candidate("submit", "POST", { version: attempt.version })).status, 200);
    store.markStepUp(c.staff.raw);
    const detail = await (await fetch(`${server.base}/exams/${c.exam.id}/results/${c.enrollment.id}`, { headers: c.staffHeaders })).json();
    const answer = detail.answers.find((a: { type: string }) => a.type === "handwritten").answer;
    assert.equal(answer.images[0].id, asset);
    const image = await fetch(`http://127.0.0.1:${new URL(server.base).port}${answer.images[0].url}`, { headers: c.staffHeaders });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/jpeg");
  } finally {
    await server.close();
    if (previous === undefined) delete process.env.EVIDENCE_DIR; else process.env.EVIDENCE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("shuffle differs between candidates and stays the same for one candidate (keyed by the server secret and the attempt)", async () => {
  const store = new Store("question-types-pepper");
  const server = await serve(store, null);
  try {
    const orders = new Set<string>(), options = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const c = await startedCandidate(store, server.base, paper());
      const attempt = store.examAttempts.get(c.enrollment.id)!;
      orders.add(attempt.order.slice(0, 10).join(","));
      const first = (await c.candidate("assessment")).json.question;
      const again = (await c.candidate("assessment")).json.question;
      assert.deepEqual(again, first, "the same candidate sees the same question and option order on every read");
      // The same question (mcq1) for every candidate: its option ids and order are the candidate's own.
      const pos = attempt.order.indexOf(flatten(ALL_TYPES).leaves.find((l) => l.question.id === "mcq1")!.index);
      for (let n = 1; n <= pos; n++) await c.candidate("open", "POST", { number: n });
      const mcq = (await c.candidate(`assessment?number=${pos}`)).json.question;
      options.add(mcq.options.map((o: { id: string }) => o.id).join(","));
    }
    assert.ok(orders.size >= 4, "question order differs between candidates");
    assert.equal(options.size, 6, "option ids differ between candidates");
  } finally { await server.close(); }
});

test("v1 papers and their attempts work exactly as before (no sections in the view)", async () => {
  const store = new Store("question-types-pepper");
  const server = await serve(store, null);
  try {
    const c = await startedCandidate(store, server.base);
    const v = (await c.candidate("assessment")).json;
    assert.equal(v.schemaVersion, undefined);
    assert.equal(v.sections, undefined);
    assert.deepEqual(Object.keys(v.question).sort(), ["answer", "number", "prompt", "type"]);
    await c.answer(0, "My answer");
    assert.equal(store.examAttempts.get(c.enrollment.id)!.answers[store.examAttempts.get(c.enrollment.id)!.order[0]], "My answer");
  } finally { await server.close(); }
});
