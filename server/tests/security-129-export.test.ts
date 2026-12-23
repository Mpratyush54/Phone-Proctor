// #129 (finding 7): the candidate export holds the managed-computer fingerprint, the exam clock's
// adjustments and credits with who approved them, the exam page's signal counts and the warnings sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Store } from "../src/store.js";
import { buildCandidateExport } from "../src/privacy.js";
import { DEFAULT_WARNING } from "../src/assessment.js";
import { readZip } from "../src/zip.js";

test("candidate export: devices with the managed fingerprint, exam clock credits and approvers, signal counts, WARN messages", async () => {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "EXP129", "Export", { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "e1", display_name: "Export Candidate" }, { student_external_id: "e2", display_name: "Other" }]);
  store.openExam(ctx, exam.id);
  const [enrollment, other] = [...store.enrollments.values()].filter((e) => e.examId === exam.id);
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-1");
  const otherLaptop = store.redeemEnrollment(store.issueToken(ctx, other.id).token, "fp-2");
  const fingerprint = "ab".repeat(32);
  store.devices.get(laptop.device_credential_id)!.managedFingerprint = fingerprint;
  store.devices.get(otherLaptop.device_credential_id)!.managedFingerprint = "cd".repeat(32);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  session.desired = session.observed = "IN_EXAM";

  const startedAt = Date.now() - 3_600_000;
  const approver = randomUUID();
  store.examAttempts.set(enrollment.id, {
    id: randomUUID(), enrollmentId: enrollment.id, sessionId: session.id, startedAt, deadline: startedAt + 5_400_000, version: 0, answers: {}, order: [0],
    signals: { hidden: 3, fullscreen_left: 2, clipboard_blocked: 1 }, lastSignal: {}, creditedMs: 120_000,
    adjustments: [
      { from: startedAt + 60_000, to: startedAt + 120_000, creditedMs: 60_000, reason: "paused_by_staff", capReached: false },
      { from: startedAt + 600_000, to: startedAt + 660_000, creditedMs: 60_000, reason: "device_offline", capReached: false, approvedBy: approver },
    ],
    pendingCredits: [{ from: startedAt + 900_000, to: startedAt + 930_000, ms: 30_000, reason: "device_interrupted" }],
  });
  store.recordServerEvent(session.id, "EXAM_CLOCK_ADJUSTED", { reason: "device_offline", approved_by: approver, credited_ms: 60_000 });
  store.recordServerEvent(session.id, "EXAM_CLOCK_CREDIT_DENIED", { denied_by: userId, pending_ms: 5_000 });
  const warned = store.acceptCommand(ctx, session.id, "WARN", "warn-1", { message: "Eyes on your own screen, please." });
  const plain = store.acceptCommand(ctx, session.id, "WARN", "warn-2", {});
  store.acceptCommand(ctx, otherLaptop.session_id, "WARN", "warn-3", { message: "NOT-THIS-CANDIDATE" });

  const { zip } = await buildCandidateExport(store, enrollment, false, undefined);
  const files = readZip(zip);
  const read = (name: string) => { assert.ok(files.has(name), `${name} is in the export`); return JSON.parse(files.get(name)!.toString("utf8")); };

  assert.deepEqual(read("devices.json"), [{ device_id: laptop.device_credential_id, kind: "laptop", revoked: false, managed_fingerprint: fingerprint }]);

  const clock = read("exam_clock.json");
  assert.equal(clock.credited_ms, 120_000);
  assert.deepEqual(clock.adjustments.map((a: { approved_by: string | null; credited_ms: number; reason: string }) => [a.reason, a.credited_ms, a.approved_by]),
    [["paused_by_staff", 60_000, null], ["device_offline", 60_000, approver]]);
  assert.deepEqual(clock.pending_credits.map((p: { ms: number; reason: string }) => [p.reason, p.ms]), [["device_interrupted", 30_000]]);
  assert.deepEqual(clock.decisions.map((d: { event_type: string; approved_by?: string; denied_by?: string }) => [d.event_type, d.approved_by ?? d.denied_by]),
    [["EXAM_CLOCK_ADJUSTED", approver], ["EXAM_CLOCK_CREDIT_DENIED", userId]]);

  assert.deepEqual(read("exam_window.json"), { signals: { hidden: 3, fullscreen_left: 2, clipboard_blocked: 1 } });

  const warnings = read("warnings.json");
  assert.deepEqual(warnings.map((w: { command_id: string; message: string | null; shown_text: string; sent_by: string | null }) =>
    [w.command_id, w.message, w.shown_text, w.sent_by]),
  [[warned.id, "Eyes on your own screen, please.", "Eyes on your own screen, please.", userId], [plain.id, null, DEFAULT_WARNING, userId]]);
  assert.doesNotMatch(files.get("warnings.json")!.toString("utf8"), /NOT-THIS-CANDIDATE/, "another candidate's warning is not exported");
  const manifest = read("manifest.json");
  for (const name of ["devices.json", "exam_clock.json", "exam_window.json", "warnings.json"]) {
    assert.ok(manifest.files.some((row: { name: string }) => row.name === name), `${name} is in the manifest`);
  }
});
