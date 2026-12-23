import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";

async function fixture() {
  const store = new Store("validation-pepper");
  const { orgId, userId } = store.seedDev();
  const session = store.createStaffSession(orgId, userId);
  store.markStepUp(session.raw);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, { method, body: JSON.stringify(body),
      headers: { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json", ...headers } });
    return { status: response.status, json: await response.json() as { code?: string; error?: string; id?: string; version?: number } };
  };
  return { store, call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("exam create accepts the console payload and rejects unknown keys, wrong types and out-of-range values", async () => {
  const f = await fixture();
  try {
    const cases: [unknown, RegExp][] = [
      [{ code: "A", title: "T", extra: 1 }, /Unrecognized key.*extra/],
      [{ code: 7, title: "T" }, /code:/],
      [{ code: "A", title: "x".repeat(201) }, /title:/],
      [{ code: "  ", title: "T" }, /code:/],
      [{ code: "A", title: "T", policy: { camera: "yes" } }, /policy\.camera:/],
      [{ code: "A", title: "T", policy: { camera: true, record_everything: true } }, /policy: Unrecognized key.*record_everything/],
      [{ code: "A", title: "T", policy: { capabilities: { webcam: true } } }, /policy\.capabilities: Unrecognized key.*webcam/],
      [{ code: "A", title: "T", policy: { max_clock_extension_minutes: 1000 } }, /policy\.max_clock_extension_minutes:/],
      [{ code: "A", title: "T", policy: [] }, /policy:/],
      [[], /body:/],
    ];
    for (const [body, message] of cases) {
      const response = await f.call("POST", "/api/v1/exams", body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(response.json.code, "VALIDATION");
      assert.match(response.json.error!, message);
    }
    assert.equal(f.store.exams.size, 0);
    const created = await f.call("POST", "/api/v1/exams", { code: " CS101 ", title: "Intro", policy: { camera: true, screen: true, phone_evidence: false } });
    assert.equal(created.status, 201);
    assert.equal(f.store.exams.get(created.json.id!)?.code, "CS101");
  } finally { await f.close(); }
});

test("policy updates accept the console's nested capabilities and reject unknown keys", async () => {
  const f = await fixture();
  try {
    const exam = (await f.call("POST", "/api/v1/exams", { code: "P", title: "Policy" })).json;
    const path = `/api/v1/exams/${exam.id}/policy`;
    const rejected = await f.call("PATCH", path, { camera: true, foo: { nested: "x".repeat(1000) } }, { "if-match": "1" });
    assert.equal(rejected.status, 400);
    assert.match(rejected.json.error!, /Invalid policy: body: Unrecognized key.*foo/);
    assert.equal((await f.call("PATCH", path, { capabilities: { camera: 1 } }, { "if-match": "1" })).status, 400);
    const accepted = await f.call("PATCH", path, { camera: true, capabilities: { camera: true, screen: true, microphone: false, keystrokes: false,
      network_monitor: false, phone_evidence: true }, max_clock_extension_minutes: 15 }, { "if-match": "1" });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.version, 2);
  } finally { await f.close(); }
});

test("question papers are bounded: 2-8 options, prompt length, question count, strict keys", async () => {
  const f = await fixture();
  try {
    const exam = (await f.call("POST", "/api/v1/exams", { code: "Q", title: "Paper" })).json;
    const path = `/api/v1/exams/${exam.id}/assessment`;
    const choice = (options: string[], extra: Record<string, unknown> = {}) => ({ type: "choice", prompt: "Pick", options, correct: 0, ...extra });
    const paper = (questions: unknown[], extra: Record<string, unknown> = {}) => ({ durationMinutes: 30, instructions: "", restrictClipboard: false, questions, ...extra });
    const cases: [unknown, RegExp][] = [
      [paper([choice(["only"])]), /questions\.0\.options/],
      [paper([choice(Array.from({ length: 9 }, (_, i) => "o" + i))]), /questions\.0\.options/],
      [paper([choice(["a", "b"], { prompt: "x".repeat(3001) })]), /questions\.0\.prompt/],
      [paper([choice(["a", "b"], { correct: 5 })]), /questions\.0/],
      [paper([choice(["a", "a"])]), /questions\.0/],
      [paper([choice(["a", "b"], { hint: "free answers" })]), /Unrecognized key.*hint/],
      [paper(Array.from({ length: 61 }, () => choice(["a", "b"]))), /questions:/],
      [paper([]), /questions:/],
      [paper([choice(["a", "b"])], { durationMinutes: 0 }), /durationMinutes/],
      [paper([choice(["a", "b"])], { answers_visible: true }), /Unrecognized key.*answers_visible/],
    ];
    for (const [body, message] of cases) {
      const response = await f.call("PUT", path, body, { "if-match": "0" });
      assert.equal(response.status, 400, JSON.stringify(body).slice(0, 120));
      assert.match(response.json.error!, message);
    }
    const saved = await f.call("PUT", path, paper([choice(["a", "b", "c", "d", "e", "f", "g", "h"]), { type: "written", prompt: "Explain" }]), { "if-match": "0" });
    assert.equal(saved.status, 200);
  } finally { await f.close(); }
});
