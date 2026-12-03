import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ApiError, ROLE_PERMS } from "../src/store.js";
import { fixture, forgedContext, serve, submitted, type Staff } from "./helpers/security-116.js";

/** #116 findings 1 and 2: case-variant paths skipped the exam scope; organisation roles applied on any assigned exam. */

/** `/api/v1/x` spelled so a case-insensitive or slash-tolerant router would still match it. */
const variants = (path: string) => {
  const [pathname, query] = path.split("?");
  const q = query ? "?" + query : "";
  return [pathname.replace("/api/v1/", "/API/v1/") + q, pathname.replace("/api/v1/", "/api/V1/") + q,
    pathname.replace(/^\/api\/v1\/([a-z])/, (_m, c: string) => "/api/v1/" + c.toUpperCase()) + q, pathname + "/" + q];
};

test("#116-1 case-variant and trailing-slash paths never reach a handler or skip the exam scope", async () => {
  const f = fixture();
  const { store, exam, sessionId, enrollment } = f;
  const finding = store.addFinding(f.admin.ctx, sessionId, "provisional");
  const phone = store.redeemPhonePairing(sessionId, store.issuePairingToken(f.admin.ctx, sessionId).token);
  submitted(store, exam.id, enrollment.id, sessionId);
  // Organisation staff with no assignment on this exam.
  const reviewer = f.staff("rev", ["reviewer"]);
  const lead = f.staff("lead", ["lead_invigilator"]);
  const invigilator = f.staff("inv", ["invigilator"]);
  const { call, close } = await serve(store);
  const requests: Array<[Staff, string, string, unknown?]> = [
    [reviewer, "POST", `/api/v1/findings/${finding.id}/decision`, { decision: "cleared" }],
    [reviewer, "POST", `/api/v1/sessions/${sessionId}/findings`, { label: "fake" }],
    [invigilator, "POST", `/api/v1/sessions/${sessionId}/claim`, {}],
    [lead, "POST", `/api/v1/sessions/${sessionId}/phone-pair/revoke`, {}],
    [lead, "POST", `/api/v1/sessions/${sessionId}/commands`, { type: "WARN", idempotency_key: "k" }],
    [lead, "POST", `/api/v1/sessions/${sessionId}/pairing-token`, {}],
    [lead, "GET", `/api/v1/exams/${exam.id}/submissions`],
    [lead, "GET", `/api/v1/exams/${exam.id}/submissions/${enrollment.id}`],
    [lead, "GET", `/api/v1/exams/${exam.id}/assessment`],
    [reviewer, "GET", `/api/v1/exams/${exam.id}/submissions/${enrollment.id}/verify`],
    [invigilator, "GET", `/api/v1/sessions/${sessionId}`],
    [invigilator, "GET", `/api/v1/console/snapshot?exam_id=${exam.id}`],
  ];
  const commands = store.commands.size;
  try {
    for (const [who, method, path, body] of requests) {
      assert.equal((await call(who, method, path, body)).status, 404, `${method} ${path} is outside the caller's exams`);
      for (const variant of variants(path)) {
        const result = await call(who, method, variant, body);
        assert.equal(result.status, 404, `${method} ${variant}: ${JSON.stringify(result.json)}`);
        assert.equal(result.json?.code, "NOT_FOUND", `${method} ${variant} answers as an API route, never the console page`);
      }
    }
    // For staff inside the exam the variants are simply not routes (exact, case-sensitive routing).
    for (const variant of variants(`/api/v1/exams/${exam.id}`)) assert.equal((await call(f.admin, "GET", variant)).status, 404, variant);
    for (const variant of variants(`/api/v1/sessions/${sessionId}`)) assert.equal((await call(f.admin, "GET", variant)).status, 404, variant);
    // And the exam-scope check still recognises every spelling (second line of defence): the denial is audited.
    const denials = () => store.audit.filter((row) => row.action === "deny:exam.scope").length;
    const before = denials();
    await call(reviewer, "POST", `/API/V1/FINDINGS/${finding.id}/decision`, { decision: "cleared" });
    assert.equal(denials(), before + 1);
    assert.equal(store.findings.get(finding.id)!.status, "provisional");
    assert.equal([...store.findings.values()].length, 1);
    assert.equal(store.sessions.get(sessionId)!.claimOwner, undefined);
    assert.equal(store.devices.get(phone.device_credential_id)!.revoked, undefined);
    assert.equal(store.commands.size, commands);
  } finally { await close(); }
});

test("#116-1 every exam-bound store method asserts exam scope itself (defence in depth)", () => {
  const f = fixture();
  const { store, exam, sessionId, enrollment } = f;
  const draft = store.createExam(f.admin.ctx, "DRAFT", "Draft", { camera: true });
  const outsider = f.staff("outsider", ["lead_invigilator"]);
  const target = f.staff("target", ["invigilator"], ["invigilator"]);
  // Every permission and a recent step-up, but no assignment on the exam.
  const forged = forgedContext(outsider.ctx, Object.values(ROLE_PERMS).flat());
  store.sessions.get(sessionId)!.claimOwner = outsider.id;
  store.sessions.get(sessionId)!.claimUntil = Date.now() + 30_000;
  const calls: Record<string, () => unknown> = {
    importRoster: () => store.importRoster(forged, exam.id, [{ student_external_id: "x", display_name: "X" }]),
    issueToken: () => store.issueToken(forged, enrollment.id),
    issuePairingToken: () => store.issuePairingToken(forged, sessionId),
    revokePhonePairing: () => store.revokePhonePairing(forged, sessionId),
    acceptCommand: () => store.acceptCommand(forged, sessionId, "WARN", "forged", {}),
    claim: () => store.claim(forged, sessionId),
    handoff: () => store.handoff(forged, sessionId, target.id),
    signedThumbnail: () => store.signedThumbnail(forged, sessionId),
    livekitToken: () => store.livekitToken(forged, sessionId, "subscribe"),
    addFinding: () => store.addFinding(forged, sessionId, "forged"),
    updatePolicy: () => store.updatePolicy(forged, draft.id, { camera: true }),
    openExam: () => store.openExam(forged, draft.id),
    closeExam: () => store.closeExam(forged, exam.id, true),
    assignStaff: () => store.assignStaff(forged, exam.id, target.id, "invigilator"),
  };
  for (const [name, run] of Object.entries(calls)) {
    assert.throws(run, (error: ApiError) => error.status === 404, `${name} refuses a caller outside the exam`);
  }
  assert.equal(exam.status, "OPEN");
  assert.equal(draft.status, "DRAFT");
  assert.equal(store.findings.size, 0);
});

test("#116-2 an organisation role does not apply on an exam assigned with a lesser role", async () => {
  const f = fixture();
  const { store, exam, sessionId } = f;
  // Lead invigilator and reviewer in the organisation, assigned to this exam only as reviewer.
  const both = f.staff("both", ["lead_invigilator", "reviewer"], ["reviewer"]);
  // Reviewer and invigilator in the organisation, assigned only as invigilator.
  const watcher = f.staff("watcher", ["reviewer", "invigilator"], ["invigilator"]);
  const colleague = f.staff("colleague", ["invigilator"], ["invigilator"]);
  const stranger = f.staff("stranger", ["invigilator"]);
  const phone = store.redeemPhonePairing(sessionId, store.issuePairingToken(f.admin.ctx, sessionId).token);
  const asset = { id: randomUUID(), orgId: f.orgId, sessionId, key: "k", type: "image/jpeg", bytes: 10, sha256: "0".repeat(64), status: "verified", attempts: 0 };
  store.media.set(asset.id, asset as never);
  store.addFinding(f.admin.ctx, sessionId, "visible to reviewers on the exam only");
  const { call, close } = await serve(store);
  const commands = store.commands.size;
  try {
    assert.equal((await call(both, "POST", `/api/v1/sessions/${sessionId}/commands`, { type: "WARN", idempotency_key: "k1" })).status, 403);
    assert.equal((await call(both, "POST", `/api/v1/sessions/${sessionId}/pairing-token`, {})).status, 403);
    assert.equal((await call(both, "POST", `/api/v1/sessions/${sessionId}/phone-pair/revoke`, {})).status, 403);
    assert.equal((await call(both, "POST", `/api/v1/sessions/${sessionId}/claim`, {})).status, 403);
    assert.equal((await call(both, "POST", `/api/v1/exams/${exam.id}/live-desk`, { sessionIds: [sessionId] })).status, 403);
    const bulk = await call(both, "POST", `/api/v1/exams/${exam.id}/commands/bulk`, { type: "WARN", session_ids: [sessionId] });
    assert.ok(bulk.status === 403 || bulk.json?.results?.[0]?.ok === false, "bulk commands use the exam roles too");
    assert.equal(store.commands.size, commands);
    assert.equal(store.devices.get(phone.device_credential_id)!.revoked, undefined);
    assert.equal((await call(both, "GET", "/api/v1/findings")).json.items.length, 1, "the reviewer assignment still reviews");

    assert.equal((await call(watcher, "POST", `/api/v1/sessions/${sessionId}/findings`, { label: "seen" })).status, 403);
    store.markStepUp(watcher.raw);
    const content = await call(watcher, "GET", `/api/v1/media/${asset.id}/content`);
    assert.equal(content.status, 403, "media.read comes from the exam role");
    assert.equal(content.json.code, "TENANT_DENIED");
    assert.equal((await call(watcher, "GET", "/api/v1/findings")).json.items.length, 0, "an invigilator assignment does not review");

    // Claim and handoff stay inside the exam's invigilators.
    assert.equal((await call(watcher, "POST", `/api/v1/sessions/${sessionId}/claim`, {})).status, 200);
    assert.equal((await call(watcher, "POST", `/api/v1/sessions/${sessionId}/handoff`, { to_user_id: stranger.id })).status, 403);
    assert.equal((await call(watcher, "POST", `/api/v1/sessions/${sessionId}/handoff`, { to_user_id: colleague.id })).status, 200);
    assert.equal(store.sessions.get(sessionId)!.claimOwner, colleague.id);
  } finally { await close(); }
});
