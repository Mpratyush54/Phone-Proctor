import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store, type Role } from "../src/store.js";

type Staff = { id: string; raw: string; csrf: string };

function addStaff(store: Store, orgId: string, name: string, roles: Role[]): Staff {
  const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
  const session = store.createStaffSession(orgId, user.id);
  return { id: user.id, raw: session.raw, csrf: session.csrf };
}

function fixture() {
  const store = new Store("scope-pepper");
  const { orgId, userId } = store.seedDev();
  const adminSession = store.createStaffSession(orgId, userId);
  const admin: Staff = { id: userId, raw: adminSession.raw, csrf: adminSession.csrf };
  const ctx = store.lookupStaff(admin.raw)!;
  const exams = ["A", "B"].map((code) => {
    const exam = store.createExam(ctx, code, "Exam " + code, { camera: true });
    store.openExam(ctx, exam.id);
    store.importRoster(ctx, exam.id, [{ student_external_id: "s-" + code, display_name: "Candidate " + code }]);
    const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
    const device = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + code);
    const command = store.acceptCommand(ctx, device.session_id, "WARN", "warn-" + code, {});
    const finding = store.addFinding(ctx, device.session_id, "Review " + code);
    return { exam, sessionId: device.session_id, command, finding };
  });
  const invigilator = addStaff(store, orgId, "inv", ["invigilator"]);
  const lead = addStaff(store, orgId, "lead", ["lead_invigilator"]);
  const reviewer = addStaff(store, orgId, "rev", ["reviewer"]);
  return { store, orgId, admin, ctx, exams, invigilator, lead, reviewer };
}

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (staff: Staff, path: string, init: RequestInit = {}) => {
    const response = await fetch(base + path, { ...init, headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf,
      "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function readPaths(target: ReturnType<typeof fixture>["exams"][number]) {
  const { exam, sessionId, command } = target;
  return [
    `/api/v1/exams/${exam.id}`, `/api/v1/exams/${exam.id}/sessions`, `/api/v1/exams/${exam.id}/readiness`,
    `/api/v1/exams/${exam.id}/enrollments`, `/api/v1/console/snapshot?exam_id=${exam.id}`, `/api/v1/console/deltas?exam_id=${exam.id}`,
    `/api/v1/sessions/${sessionId}`, `/api/v1/sessions/${sessionId}/events`, `/api/v1/sessions/${sessionId}/thumbnail`,
    `/api/v1/commands/${command.id}`, `/api/v1/health/exams/${exam.id}`,
  ];
}

test("invigilators, leads and reviewers only read exams they are assigned to; exam_admin reads all", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    const [a, b] = f.exams;
    for (const staff of [f.invigilator, f.lead, f.reviewer]) {
      assert.deepEqual((await running.call(staff, "/api/v1/exams")).json.items, [], "no assignments, no exams");
      for (const path of readPaths(a)) assert.equal((await running.call(staff, path)).status, 404, path);
    }
    for (const staff of [f.invigilator, f.lead, f.reviewer]) {
      const role = f.store.lookupStaff(staff.raw)!.roles[0];
      assert.equal((await running.call(f.admin, `/api/v1/exams/${a.exam.id}/staff`, { method: "POST", body: JSON.stringify({ user_id: staff.id, role }) })).status, 200);
    }
    for (const staff of [f.invigilator, f.lead, f.reviewer]) {
      assert.deepEqual((await running.call(staff, "/api/v1/exams")).json.items.map((e: { id: string }) => e.id), [a.exam.id]);
      for (const path of readPaths(a)) assert.equal((await running.call(staff, path)).status, 200, path);
      for (const path of readPaths(b)) assert.equal((await running.call(staff, path)).status, 404, path);
    }
    // Reviewers see findings and appeals only for their exams.
    const findings = (await running.call(f.reviewer, "/api/v1/findings")).json.items.map((row: { id: string }) => row.id);
    assert.deepEqual(findings, [a.finding.id]);
    assert.equal((await running.call(f.reviewer, `/api/v1/findings/${b.finding.id}/decision`, { method: "POST", body: JSON.stringify({ decision: "cleared" }) })).status, 404);
    // Commands against an unassigned exam's sessions are refused.
    assert.equal((await running.call(f.lead, `/api/v1/sessions/${b.sessionId}/commands`, { method: "POST", body: JSON.stringify({ type: "WARN", idempotency_key: "x" }) })).status, 404);
    assert.equal((await running.call(f.lead, `/api/v1/exams/${a.exam.id}/commands/bulk`, { method: "POST", body: JSON.stringify({ type: "WARN", session_ids: [b.sessionId] }) })).status, 404);
    assert.equal((await running.call(f.lead, `/api/v1/exams/${b.exam.id}/live-desk`, { method: "POST", body: JSON.stringify({ sessionIds: [b.sessionId] }) })).status, 404);
    // exam_admin (and the development login, which holds every role) sees every exam in the organisation.
    assert.equal((await running.call(f.admin, "/api/v1/exams")).json.items.length, 2);
    for (const path of [...readPaths(a), ...readPaths(b)]) assert.equal((await running.call(f.admin, path)).status, 200, path);
    assert.ok(f.store.audit.some((row) => row.action === "deny:exam.scope"));
  } finally { await running.close(); }
});

test("assignment API validates roles, dedupes, lists and unassigns", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    const exam = f.exams[0].exam;
    const path = `/api/v1/exams/${exam.id}/staff`;
    const post = (body: unknown, staff = f.admin) => running.call(staff, path, { method: "POST", body: JSON.stringify(body) });
    assert.equal((await post({ user_id: f.invigilator.id, role: "superuser" })).status, 400);
    assert.equal((await post({ user_id: f.invigilator.id, role: "platform_ops" })).status, 400);
    assert.equal((await post({ user_id: f.invigilator.id, role: 7 })).status, 400);
    assert.equal((await post({ user_id: f.invigilator.id, role: "reviewer" })).status, 400, "user must hold the role");
    assert.equal((await post({ user_id: "not-a-member", role: "invigilator" })).status, 403);
    assert.equal((await post({ user_id: f.invigilator.id, role: "invigilator" }, f.reviewer)).status, 404, "unassigned exam is out of scope");
    f.store.assignStaff(f.ctx, exam.id, f.reviewer.id, "reviewer");
    assert.equal((await post({ user_id: f.invigilator.id, role: "invigilator" }, f.reviewer)).status, 403, "needs exam.write");
    f.store.unassignStaff(f.ctx, exam.id, f.reviewer.id, "reviewer");
    assert.equal((await post({ user_id: f.invigilator.id, role: "invigilator" })).status, 200);
    assert.equal((await post({ user_id: f.invigilator.id, role: "invigilator" })).status, 200);
    assert.equal(f.store.staffAssignments.filter((row) => row.userId === f.invigilator.id).length, 1, "assignment is deduplicated");
    assert.deepEqual((await running.call(f.admin, path)).json.items, [{ user_id: f.invigilator.id, role: "invigilator", name: "inv" }]);
    // A lead invigilator assigned to the exam can manage invigilators for that exam only.
    await post({ user_id: f.lead.id, role: "lead_invigilator" });
    assert.equal((await running.call(f.lead, `/api/v1/exams/${f.exams[1].exam.id}/staff`, { method: "POST", body: JSON.stringify({ user_id: f.invigilator.id, role: "invigilator" }) })).status, 404);
    assert.equal((await running.call(f.invigilator, `/api/v1/exams/${exam.id}`)).status, 200);
    const removed = await running.call(f.admin, `${path}/${f.invigilator.id}?role=invigilator`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal((await running.call(f.invigilator, `/api/v1/exams/${exam.id}`)).status, 404, "unassigning removes access");
    assert.equal((await running.call(f.admin, `${path}/${f.invigilator.id}?role=invigilator`, { method: "DELETE" })).status, 404);
    assert.equal((await running.call(f.admin, `${path}/${f.invigilator.id}?role=bogus`, { method: "DELETE" })).status, 400);
  } finally { await running.close(); }
});

test("a lead invigilator who creates an exam is assigned to it", async () => {
  const f = fixture();
  const running = await serve(f.store);
  try {
    const created = await running.call(f.lead, "/api/v1/exams", { method: "POST", body: JSON.stringify({ code: "LEAD1", title: "Lead exam" }) });
    assert.equal(created.status, 201);
    assert.deepEqual((await running.call(f.lead, "/api/v1/exams")).json.items.map((e: { id: string }) => e.id), [created.json.id]);
  } finally { await running.close(); }
});

test("the full question paper needs paper.read and recent step-up; lead invigilators see a redacted paper", async () => {
  const f = fixture();
  const exam = f.store.createExam(f.ctx, "PAPER", "Paper exam", { camera: true });
  f.store.assignStaff(f.ctx, exam.id, f.lead.id, "lead_invigilator");
  const running = await serve(f.store);
  const paper = { durationMinutes: 30, instructions: "", restrictClipboard: false,
    questions: [{ type: "choice", prompt: "2 + 2?", options: ["3", "4"], correct: 1 }] };
  try {
    const path = `/api/v1/exams/${exam.id}/assessment`;
    assert.equal((await running.call(f.lead, path, { method: "PUT", headers: { "if-match": "0" }, body: JSON.stringify(paper) })).status, 403);
    // Authoring needs paper.read but not step-up: the response only echoes what the author sent.
    assert.equal((await running.call(f.admin, path, { method: "PUT", headers: { "if-match": "0" }, body: JSON.stringify(paper) })).status, 200);
    const stepUp = await running.call(f.admin, path);
    assert.equal(stepUp.status, 403);
    assert.equal(stepUp.json.code, "STEP_UP_REQUIRED");
    f.store.markStepUp(f.admin.raw);
    const full = await running.call(f.admin, path);
    assert.equal(full.json.assessment.questions[0].correct, 1);
    // Without a recent step-up the exam admin cannot read the answers.
    f.store.staffSessions.get(f.store.lookupStaff(f.admin.raw)!.staffSessionId!)!.stepUpUntil = Date.now() - 1;
    assert.equal((await running.call(f.admin, path)).json.code, "STEP_UP_REQUIRED");
    const redacted = await running.call(f.lead, path);
    assert.equal(redacted.status, 200);
    assert.equal(redacted.json.redacted, true);
    assert.equal(redacted.json.assessment.questionCount, 1);
    assert.deepEqual(redacted.json.assessment.questions, []);
    assert.doesNotMatch(JSON.stringify(redacted.json), /2 \+ 2|correct/);
    // The lead still operates the exam.
    assert.equal((await running.call(f.lead, `/api/v1/exams/${exam.id}/open`, { method: "POST", body: "{}" })).status, 200);
  } finally { await running.close(); }
});
