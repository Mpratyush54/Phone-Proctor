import http from "node:http";
import { randomUUID } from "node:crypto";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { Store, type Role, type StaffContext } from "../../src/store.js";
import type { ExamAttempt } from "../../src/assessment.js";

/** Shared fixtures for the regression tests of the security judge's findings in #116. */

export type Staff = { id: string; raw: string; csrf: string; ctx: StaffContext };

/** An open exam with one enrolled candidate; `staff()` adds organisation staff, optionally assigned with (possibly fewer) roles. */
export function fixture(policy: unknown = { camera: true, phone_evidence: true }) {
  const store = new Store("sec116-pepper");
  const { orgId, userId } = store.seedDev();
  const adminSession = store.createStaffSession(orgId, userId);
  const admin: Staff = { id: userId, raw: adminSession.raw, csrf: adminSession.csrf, ctx: store.lookupStaff(adminSession.raw)! };
  const exam = store.createExam(admin.ctx, "S116", "Exam", policy);
  store.openExam(admin.ctx, exam.id);
  store.importRoster(admin.ctx, exam.id, [{ student_external_id: "s1", display_name: "Alice Secret" }]);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const device = store.redeemEnrollment(store.issueToken(admin.ctx, enrollment.id).token, "fp");
  const sessionId = device.session_id;
  const staff = (name: string, roles: Role[], assigned: Role[] = []): Staff => {
    const user = store.upsertUser(`${name}@example.edu`, "https://idp.example.edu", name, name);
    store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
    for (const role of roles) store.roles.push({ orgId, userId: user.id, role });
    for (const role of assigned) store.staffAssignments.push({ examId: exam.id, userId: user.id, role });
    const session = store.createStaffSession(orgId, user.id);
    return { id: user.id, raw: session.raw, csrf: session.csrf, ctx: store.lookupStaff(session.raw)! };
  };
  return { store, orgId, admin, exam, enrollment, sessionId, staff };
}

/** The control API on a free port; `call` signs in as staff (cookie and CSRF) or sends a bearer credential. */
export async function serve(store: Store, env: Record<string, string> = {}) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test", ...env } as NodeJS.ProcessEnv), store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (who: Staff | { authorization: string }, method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if ("raw" in who) { headers.cookie = `pp_session=${who.raw}`; headers["x-csrf-token"] = who.csrf; }
    else headers.authorization = who.authorization;
    const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: response.status, json };
  };
  return { base, call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A submitted attempt with one written answer to a secret prompt. */
export function submitted(store: Store, examId: string, enrollmentId: string, sessionId: string) {
  store.assessments.set(examId, { durationMinutes: 30, instructions: "", restrictClipboard: false, version: 1,
    questions: [{ type: "written", prompt: "SECRET PROMPT" }] } as never);
  const attempt: ExamAttempt = { enrollmentId, sessionId, startedAt: Date.now() - 60_000, deadline: Date.now() + 60_000, version: 1,
    answers: { 0: "my written answer" }, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {},
    receipt: { id: randomUUID(), at: Date.now(), reason: "submitted" } };
  store.examAttempts.set(enrollmentId, attempt);
}

/** A context forged with every permission and a recent step-up but no exam assignment: only exam-scope checks stop it. */
export function forgedContext(ctx: StaffContext, permissions: Iterable<string>): StaffContext {
  return { ...ctx, stepUpUntil: Date.now() + 60_000, permissions: new Set(permissions) };
}
