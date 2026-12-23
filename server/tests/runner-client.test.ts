import assert from "node:assert/strict";
import test from "node:test";
import { HttpRunner, signRunnerRequest } from "../src/coding.js";
// The runner service's own verifier and HTTP server (runner/src), with stand-in handlers: this checks the
// wire protocol between the control plane and the runner, not the sandbox (runner/test/e2e.test.mjs does).
// @ts-expect-error plain JavaScript module without types
import { Verifier } from "../../runner/src/auth.mjs";
// @ts-expect-error plain JavaScript module without types
import { createRunner } from "../../runner/src/server.mjs";

const secret = "r".repeat(48);

test("the control plane's request signature is what the runner verifies (and nothing else is)", () => {
  const v = new Verifier(secret);
  const body = JSON.stringify({ kind: "program" });
  assert.equal(v.verify("POST", "/v1/run", body, signRunnerRequest(secret, "POST", "/v1/run", body)), true);
  assert.equal(v.verify("POST", "/v1/run", body, signRunnerRequest("x".repeat(48), "POST", "/v1/run", body)), false);
  assert.equal(v.verify("POST", "/v1/run", body + "x", signRunnerRequest(secret, "POST", "/v1/run", body)), false);
});

test("HttpRunner talks to the runner service: signed requests pass, a wrong secret gets 503 to the candidate, load gets 429", async () => {
  const seen: unknown[] = [];
  const server = createRunner({ secret, terminal: false, concurrency: 1, queueLimit: 0, handlers: {
    run: async (req: unknown) => { seen.push(req); await new Promise((r) => setTimeout(r, 200)); return { compile: { ok: true, output: "" }, results: [] }; },
    sql: async () => ({ status: "ok", output: "a\n1\n", timeMs: 1 }) } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  try {
    const client = new HttpRunner(url, secret);
    const request = { kind: "program" as const, language: "python" as const, files: [{ path: "a.py", content: "" }], entry: "a.py", tests: [], limits: { timeMs: 1000, memoryMb: 64, outputBytes: 100 } };
    const [first, second] = await Promise.allSettled([client.run(request), new Promise((r) => setTimeout(r, 50)).then(() => client.run(request))]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status, "rejected");
    assert.match(String((second as PromiseRejectedResult).reason.message), /busy/);
    assert.equal((await client.sql({ kind: "sql", engine: "sqlite", setup: "", query: "select 1 as a", readOnly: true, limits: { timeMs: 1000, rows: 10, outputBytes: 100 } })).output, "a\n1\n");
    await assert.rejects(new HttpRunner(url, "w".repeat(48)).run(request), /could not run/);
    assert.equal(seen.length, 1);
  } finally { server.close(); }
});
