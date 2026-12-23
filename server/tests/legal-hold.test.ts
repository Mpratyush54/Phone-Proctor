import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";

test("legal hold from the session page: exam admins and reviewers, step-up, audited once, status visible", async () => {
  const store = new Store("legal-hold-pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "HOLD", "Hold", {});
  store.importRoster(ctx, exam.id, [{ student_external_id: "h1", display_name: "H" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const sessionId = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp").session_id;
  const as = (name: string, roles: string[], stepUp = true) => {
    const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
    store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
    for (const role of roles) store.roles.push({ orgId, userId: user.id, role: role as "reviewer" });
    // Non-admin staff only see exams they are assigned to (per-exam scoping, #76).
    for (const role of roles) if (role !== "exam_admin") store.staffAssignments.push({ examId: exam.id, userId: user.id, role });
    const session = store.createStaffSession(orgId, user.id);
    if (stepUp) store.markStepUp(session.raw);
    return { cookie: `pp_session=${session.raw}`, "x-csrf-token": session.csrf, "content-type": "application/json" };
  };
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/api/v1/sessions/${sessionId}`;
  try {
    const reviewer = as("reviewer", ["reviewer"]);
    assert.deepEqual(await (await fetch(url + "/legal-hold", { headers: reviewer })).json(), { hold: false });
    assert.equal((await (await fetch(url, { headers: reviewer })).json()).legal_hold, false);
    assert.equal((await fetch(url + "/legal-hold", { method: "POST", headers: as("inv", ["invigilator"]), body: "{}" })).status, 403);
    const stale = await fetch(url + "/legal-hold", { method: "POST", headers: as("rev2", ["reviewer"], false), body: "{}" });
    assert.equal(stale.status, 403);
    assert.equal((await stale.json()).code, "STEP_UP_REQUIRED");
    assert.equal(store.legalHold.size, 0);

    assert.equal((await fetch(url + "/legal-hold", { method: "POST", headers: reviewer, body: "{}" })).status, 200);
    assert.equal((await fetch(url + "/legal-hold", { method: "POST", headers: as("admin", ["exam_admin"]), body: "{}" })).status, 200);
    assert.equal(store.retainOrDiscard(sessionId).action, "hold");
    assert.deepEqual(await (await fetch(url + "/legal-hold", { headers: reviewer })).json(), { hold: true });
    assert.equal((await (await fetch(url, { headers: reviewer })).json()).legal_hold, true);
    assert.equal(store.audit.filter((row) => row.action === "legal_hold.placed").length, 1, "placing an existing hold is not re-audited");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
