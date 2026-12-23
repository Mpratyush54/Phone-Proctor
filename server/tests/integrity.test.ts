import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { answerEntryHash, answerGenesis, canonicalJson, computeReceipt, receiptBody } from "../src/integrity.js";
import { verifySubmission } from "../src/assessment.js";
import { startedCandidate } from "./helpers/candidate.js";

delete process.env.DATABASE_URL;

async function serve(store: Store) {
  const live = new LiveDesk(store);
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, live));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    base: `http://127.0.0.1:${address.port}/api/v1`,
    close: async () => { live.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

function staffWith(store: Store, orgId: string, name: string, roles: string[]) {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role: role as "reviewer" });
  // Non-admin staff only see exams they are assigned to (per-exam scoping, #76).
  for (const exam of store.exams.values()) {
    if (exam.orgId !== orgId) continue;
    for (const role of roles) if (role !== "exam_admin") store.staffAssignments.push({ examId: exam.id, userId: user.id, role });
  }
  const session = store.createStaffSession(orgId, user.id);
  return { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" };
}

test("canonical JSON sorts keys and is stable", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: null, c: "x" }] }), '{"a":[2,{"c":"x","d":null}],"b":1}');
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
});

test("every accepted answer save appends a linked revision; the receipt binds content and chain head", async () => {
  const store = new Store("integrity-pepper");
  const server = await serve(store);
  try {
    const c = await startedCandidate(store, server.base);
    await c.answer(0, "first draft");
    await c.answer(0, "final answer");
    await c.answer(1, "second");
    await c.answer(1, "");
    const attempt = store.examAttempts.get(c.enrollment.id)!;
    const rows = store.answerRevisions.get(attempt.id!)!;
    assert.equal(rows.length, 4);
    const [q0, q1] = attempt.order;
    assert.deepEqual(rows.map((r) => [r.questionIndex, r.version]), [[q0, 1], [q0, 2], [q1, 3], [q1, 4]]);
    assert.deepEqual(attempt.answers, { [q0]: "final answer" });
    assert.equal(rows[0].prevHash, answerGenesis(attempt.id!));
    for (let i = 1; i < rows.length; i++) assert.equal(rows[i].prevHash, rows[i - 1].entryHash, "each entry links to the previous");
    for (const row of rows) {
      const { entryHash, ...fields } = row;
      assert.equal(answerEntryHash(fields), entryHash);
      assert.ok(row.recordedAt > 0 && row.orgId === c.orgId && row.examId === c.exam.id && row.enrollmentId === c.enrollment.id);
    }
    assert.deepEqual(attempt.chain, { head: rows[3].entryHash, length: 4 });

    const submitted = await c.candidate("submit", "POST", { version: attempt.version });
    assert.equal(submitted.status, 200);
    const receipt = submitted.json.receipt;
    assert.match(receipt.digest, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(receipt.chainHead, rows[3].entryHash);
    assert.ok(receipt.id, "the random display reference is kept for the candidate page");
    const expected = computeReceipt(store.keyring, { attemptId: attempt.id!, enrollmentId: c.enrollment.id, examId: c.exam.id,
      answers: { [q0]: "final answer" }, chainHead: rows[3].entryHash, submittedAt: receipt.at });
    assert.equal(receipt.digest, expected!.digest);

    const verify = await fetch(`${server.base}/exams/${c.exam.id}/submissions/${c.enrollment.id}/verify`, { headers: staffWith(store, c.orgId, "rev", ["reviewer"]) });
    assert.equal(verify.status, 200);
    const report = await verify.json();
    assert.equal(report.status, "ok");
    assert.equal(report.receipt, "ok");
    assert.equal(report.chain.length, 4);
  } finally { await server.close(); }
});

test("the receipt changes when any answer, the chain head or the submission time changes", () => {
  const store = new Store("p");
  const input = { attemptId: "a", enrollmentId: "e", examId: "x", answers: { 0: "one", 2: "three" }, chainHead: "0".repeat(64), submittedAt: 1_700_000_000_000 };
  const base = computeReceipt(store.keyring, input)!.digest;
  assert.equal(computeReceipt(store.keyring, { ...input, answers: { 2: "three", 0: "one" } })!.digest, base, "answer order does not matter");
  assert.notEqual(computeReceipt(store.keyring, { ...input, answers: { 0: "one", 2: "three!" } })!.digest, base);
  assert.notEqual(computeReceipt(store.keyring, { ...input, answers: { 0: "one" } })!.digest, base);
  assert.notEqual(computeReceipt(store.keyring, { ...input, chainHead: "1".repeat(64) })!.digest, base);
  assert.notEqual(computeReceipt(store.keyring, { ...input, submittedAt: input.submittedAt + 1 })!.digest, base);
  assert.match(receiptBody(input), /"answers":\[\[0,"one"\],\[2,"three"\]\]/);
});

test("verify detects a tampered revision, a tampered stored answer and a removed entry", async () => {
  const store = new Store("integrity-pepper");
  const server = await serve(store);
  try {
    const c = await startedCandidate(store, server.base);
    await c.answer(0, "a");
    await c.answer(1, "b");
    await c.answer(0, "c");
    const attempt = store.examAttempts.get(c.enrollment.id)!;
    assert.equal((await c.candidate("submit", "POST", { version: attempt.version })).status, 200);
    const enrollment = c.enrollment;
    assert.equal((await verifySubmission(store, attempt, enrollment)).status, "ok");

    const rows = store.answerRevisions.get(attempt.id!)!;
    const original = { ...rows[1] };
    rows[1].valueSha256 = "f".repeat(64);
    let report = await verifySubmission(store, attempt, enrollment);
    assert.equal(report.status, "broken");
    assert.equal(report.firstBad?.position, 1);
    assert.equal(report.firstBad?.version, 2);
    assert.match(report.firstBad!.reason, /entry_hash/);
    rows[1] = original;

    // Rewriting a row and its hash still breaks the link from the next row.
    const forged = { ...rows[1], valueSha256: "e".repeat(64) };
    const { entryHash: _ignored, ...fields } = forged;
    rows[1] = { ...forged, entryHash: answerEntryHash(fields) };
    report = await verifySubmission(store, attempt, enrollment);
    assert.equal(report.firstBad?.position, 2);
    assert.match(report.firstBad!.reason, /prev_hash/);
    rows[1] = original;

    const q = attempt.order[1];
    const saved = attempt.answers[q];
    attempt.answers[q] = "changed after submission";
    report = await verifySubmission(store, attempt, enrollment);
    assert.equal(report.answers, "mismatch");
    assert.equal(report.receipt, "mismatch");
    assert.equal(report.ok, false);
    attempt.answers[q] = saved;

    const last = rows.pop()!;
    report = await verifySubmission(store, attempt, enrollment);
    assert.equal(report.status, "broken");
    assert.match(report.firstBad!.reason, /missing/);
    rows.push(last);
    assert.equal((await verifySubmission(store, attempt, enrollment)).status, "ok");
  } finally { await server.close(); }
});

test("verify endpoint: reviewers and exam admins only, same organisation only", async () => {
  const store = new Store("integrity-pepper");
  const server = await serve(store);
  try {
    const c = await startedCandidate(store, server.base);
    await c.answer(0, "x");
    const url = `${server.base}/exams/${c.exam.id}/submissions/${c.enrollment.id}/verify`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: staffWith(store, c.orgId, "inv", ["invigilator"]) })).status, 403);
    assert.equal((await fetch(url, { headers: staffWith(store, c.orgId, "lead", ["lead_invigilator"]) })).status, 403);
    assert.equal((await fetch(url, { headers: staffWith(store, c.orgId, "admin", ["exam_admin"]) })).status, 200);
    const inProgress = await (await fetch(url, { headers: staffWith(store, c.orgId, "rev", ["reviewer"]) })).json();
    assert.equal(inProgress.status, "ok", "an attempt in progress verifies without a receipt");
    assert.equal(inProgress.receipt, "absent");
    const otherOrg = "00000000-0000-0000-0000-0000000000aa";
    store.orgs.set(otherOrg, { id: otherOrg, name: "Other", slug: "other" });
    // Another organisation sees the uniform not-found answer.
    assert.equal((await fetch(url, { headers: staffWith(store, otherOrg, "outsider", ["reviewer"]) })).status, 404);
    assert.equal((await fetch(`${server.base}/exams/${c.exam.id}/submissions/00000000-0000-0000-0000-000000000999/verify`,
      { headers: staffWith(store, c.orgId, "rev2", ["reviewer"]) })).status, 404);
  } finally { await server.close(); }
});

test("grace window: a candidate who lost supervision or connection cannot write after the deadline", async () => {
  const store = new Store("integrity-pepper");
  const server = await serve(store);
  try {
    const c = await startedCandidate(store, server.base);
    await c.answer(0, "on time");
    const attempt = store.examAttempts.get(c.enrollment.id)!;
    // Deadline just passed: an in-flight save from an active candidate is still accepted.
    attempt.deadline = Date.now() - 100;
    assert.equal((await c.candidate("answer", "PATCH", { number: 0, version: attempt.version, value: "in flight" })).status, 200);
    // Laptop went offline: no grace even though the display state is "closing".
    c.session.connectivity = "offline";
    attempt.hold = undefined;
    attempt.deadline = Date.now() - 100;
    const late = await c.candidate("answer", "PATCH", { number: 0, version: attempt.version, value: "late edit" });
    assert.equal(late.status, 409);
    assert.equal(attempt.answers[attempt.order[0]], "in flight");
    c.session.connectivity = "online";
    c.session.desired = "PAUSED";
    attempt.hold = undefined;
    attempt.deadline = Date.now() - 100;
    assert.equal((await c.candidate("answer", "PATCH", { number: 0, version: attempt.version, value: "paused edit" })).status, 409);
  } finally { await server.close(); }
});

test("after the session ends the candidate can still read the receipt, but nothing else", async () => {
  const store = new Store("integrity-pepper");
  const server = await serve(store);
  try {
    const c = await startedCandidate(store, server.base);
    await c.answer(0, "kept");
    const attempt = store.examAttempts.get(c.enrollment.id)!;
    const submitted = await c.candidate("submit", "POST", { version: attempt.version });
    assert.equal(submitted.status, 200);
    assert.equal(c.session.desired, "ENDED");
    const view = await c.candidate("assessment");
    assert.equal(view.status, 200);
    assert.equal(view.json.state, "submitted");
    assert.equal(view.json.receipt.id, submitted.json.receipt.id);
    assert.equal(view.json.receipt.digest, submitted.json.receipt.digest);
    assert.equal(view.json.question, undefined);
    assert.equal(view.json.csrf, undefined);
    assert.equal((await c.candidate("assessment?number=0")).json.question, undefined);
    assert.equal((await c.candidate("answer", "PATCH", { number: 0, version: attempt.version, value: "x" })).status, 403);
    assert.equal((await c.candidate("signal", "POST", { kind: "hidden" })).status, 403);
    // A retried submit (first response lost) gets the same stored receipt back and changes nothing.
    const retried = await c.candidate("submit", "POST", { version: attempt.version });
    assert.equal(retried.status, 200);
    assert.equal(retried.json.receipt.id, submitted.json.receipt.id);
    assert.equal(retried.json.receipt.digest, submitted.json.receipt.digest);
    assert.equal((await c.candidate("submit", "POST", { version: attempt.version + 7 })).json.receipt.id, submitted.json.receipt.id,
      "a stale version cannot produce a new receipt after the end");
    // Another device's proof never reads this receipt.
    const forged = await fetch(`${server.base}/candidate/assessment`, { headers: { "x-exam-desktop": c.proof.replace(/.$/, (ch) => ch === "A" ? "B" : "A") } });
    assert.equal(forged.status, 403);
  } finally { await server.close(); }
});
