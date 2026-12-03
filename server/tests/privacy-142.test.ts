// #142 (round-9 privacy): staff free text stays out of the access log (F1), the enrollment list
// hides the guardian consent reference from roles that cannot manage it (F2), and the candidate
// export holds the exam page's leave timings (F3). The reproductions came from the round-9 judge.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { buildCandidateExport, eraseCandidate } from "../src/privacy.js";
import { Store } from "../src/store.js";
import { claimItem, ingestFinding, recordEpisode, resolveItem } from "../src/triage.js";
import { readZip } from "../src/zip.js";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

test("F1: a triage note is in the access log only as a fingerprint, and erasure removes the text", async () => {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const admin = store.createStaffSession(orgId, userId);
  store.markStepUp(admin.raw);
  const ctx = store.lookupStaff(admin.raw)!;
  const exam = store.createExam(ctx, "AU", "Audit", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Priya Sharma" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online"; session.desired = session.observed = "IN_EXAM";
  const now = Date.now();
  const item = ingestFinding(store, exam.id, { finding_id: "f-" + randomUUID(), episode_id: "ep-" + randomUUID(), session_id: session.id,
    type: "MULTIPLE_FACES", phase: "start", confidence: 0.9, started_at: now - 5000,
    evidence: [{ track_sid: "TR_a", stream: "laptop:camera", from: now - 5000, to: now }], detector: { name: "face_count", version: "1" } } as never).item!;
  claimItem(store, ctx, exam.id, item.id);
  const note = "Priya's mother came in with her insulin, diabetic episode";
  resolveItem(store, ctx, exam.id, item.id, { action: "dismiss", reason: note } as never);
  // The text stays on the item (exported, erased with it); the access log holds its fingerprint.
  assert.equal(store.triageItems.get(item.id)!.note, note);
  const entry = store.audit.find((r) => r.action === "queue.dismiss")!;
  assert.deepEqual(entry.payload, { itemId: item.id, sessionId: session.id, examId: exam.id, note_sha256: sha(note), note_length: note.length });
  session.desired = session.observed = "ENDED";
  await eraseCandidate(store, ctx, enrollment, { enrollmentId: enrollment.id, orgId, actorId: userId, expires: now + 60_000, reason: "verified_request" } as never);
  assert.equal(enrollment.displayName, "Erased candidate");
  assert.equal(store.triageItems.has(item.id), false);
  assert.ok(!JSON.stringify(store.audit).includes(note), "free-text note still in the access log after erasure");
});

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" }), store));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  return { base, close: () => { server.closeAllConnections(); server.close(); } };
}

test("F2: the enrollment list hides the guardian consent reference from an invigilator, not from an exam admin", async () => {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const adminSession = store.createStaffSession(orgId, userId);
  const admin = store.lookupStaff(adminSession.raw)!;
  const exam = store.createExam(admin, "G", "Guardian", { camera: true });
  const ref = "Father Rajesh Kumar, Aadhaar 1234-5678-9012, signed form #77";
  store.importRoster(admin, exam.id, [{ student_external_id: "m1", display_name: "Minor One", minor: true, guardian_consent_ref: ref },
    { student_external_id: "a1", display_name: "Adult One" }]);
  const user = store.upsertUser("inv@example.edu", "https://idp", "inv", "inv");
  store.memberships.set(`${orgId}:${user.id}`, { orgId, userId: user.id });
  store.roles.push({ orgId, userId: user.id, role: "invigilator" });
  store.assignStaff(admin, exam.id, user.id, "invigilator");
  const inv = store.createStaffSession(orgId, user.id);
  const { base, close } = await serve(store);
  try {
    const headers = { cookie: `pp_session=${inv.raw}` };
    const enrollment = [...store.enrollments.values()].find((e) => e.studentExternalId === "m1")!;
    const consents = await (await fetch(`${base}/enrollments/${enrollment.id}/consents`, { headers })).json();
    assert.equal(consents.guardian_consent_recorded, true);
    assert.ok(!JSON.stringify(consents).includes(ref), "consents route hides the reference");
    const list = await fetch(`${base}/exams/${exam.id}/enrollments`, { headers });
    assert.equal(list.status, 200);
    const body = await list.json();
    assert.ok(!JSON.stringify(body).includes(ref), "enrollment list leaks guardianConsentRef to an invigilator: " + JSON.stringify(body));
    const minor = body.items.find((e: { id: string }) => e.id === enrollment.id);
    // What the console reads (Privacy, Exam setup, Assessment setup): id, names, minor, erasure.
    assert.deepEqual(Object.keys(minor).sort(), ["displayName", "erasedAt", "examId", "guardian_consent_recorded", "id", "minor", "studentExternalId"]);
    assert.deepEqual([minor.displayName, minor.studentExternalId, minor.minor, minor.guardian_consent_recorded, minor.erasedAt], ["Minor One", "m1", true, true, null]);
    const adult = body.items.find((e: { studentExternalId: string }) => e.studentExternalId === "a1");
    assert.deepEqual([adult.minor, adult.guardian_consent_recorded], [false, false]);
    // An exam admin (roster.import, privacy.manage) still sees the reference it recorded.
    const asAdmin = await (await fetch(`${base}/exams/${exam.id}/enrollments`, { headers: { cookie: `pp_session=${adminSession.raw}` } })).json();
    const seen = asAdmin.items.find((e: { id: string }) => e.id === enrollment.id);
    assert.equal(seen.guardianConsentRef, ref);
    assert.equal(seen.guardian_consent_recorded, true);
    assert.equal(typeof seen.guardianConsentAt, "number");
  } finally { close(); }
});

test("F3: the export holds the exam page's leave timings and each finding's details", async () => {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "W142", "Window", { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "w1", display_name: "Window Candidate" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online"; session.desired = session.observed = "IN_EXAM";
  const t0 = Date.parse("2026-11-29T10:00:00.000Z");
  session.signals = { conditions: {}, window: { hidden: 2, fullscreen: 1, focus: 0,
    leaves: [{ from: t0, to: t0 + 4_000 }, { from: t0 + 60_000 }], total: { leaves: 1, awayMs: 4_000, first: t0 } } };
  recordEpisode(store, session, { findingKey: "k1", episodeId: "ep-1", type: "EXAM_WINDOW_LEFT" as never, phase: "start", confidence: 0.9,
    startedAt: t0, detector: "exam-page", detectorVersion: "1", details: { reason: "frequent", first_at: t0, away_s: 4 }, source: "exam_page" }, t0 + 1_000);
  const { zip } = await buildCandidateExport(store, enrollment, false, undefined);
  const files = readZip(zip);
  const read = (name: string) => { assert.ok(files.has(name), `${name} is in the export`); return JSON.parse(files.get(name)!.toString("utf8")); };
  assert.deepEqual(read("exam_page.json"), [{ session_id: session.id, hidden: 2, fullscreen: 1, focus: 0,
    total: { leaves: 1, away_ms: 4_000, first_at: "2026-11-29T10:00:00.000Z" },
    leaves: [{ from: "2026-11-29T10:00:00.000Z", to: "2026-11-29T10:00:04.000Z" }, { from: "2026-11-29T10:01:00.000Z", to: null }] }]);
  const ai = read("flags.json").ai_findings;
  assert.equal(ai.length, 1);
  assert.deepEqual(ai[0].details, { reason: "frequent", first_at: t0, away_s: 4 });
  assert.ok(read("manifest.json").files.some((row: { name: string }) => row.name === "exam_page.json"));
});
