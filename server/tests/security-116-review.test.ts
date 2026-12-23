import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ApiError, ROLE_PERMS } from "../src/store.js";
import { fixture, forgedContext, serve, type Staff } from "./helpers/security-116.js";

/** #116 finding 3: any reviewer could reassign a finding to themselves and decide it, or name themselves for an appeal. */

test("#116-3 only exam admins or leads assign reviewers; decisions come from assigned reviewers, never the author", async () => {
  const f = fixture({ camera: true });
  const { store, sessionId } = f;
  const author = f.staff("author", ["reviewer"], ["reviewer"]);
  const r1 = f.staff("r1", ["reviewer"], ["reviewer"]);
  const r2 = f.staff("r2", ["reviewer"], ["reviewer"]);
  const r3 = f.staff("r3", ["reviewer"], ["reviewer"]);
  const elsewhere = f.staff("elsewhere", ["reviewer"]);
  const lead = f.staff("lead", ["lead_invigilator"], ["lead_invigilator"]);
  const finding = store.addFinding(author.ctx, sessionId, "Second person visible");
  const unassigned = store.addFinding(author.ctx, sessionId, "Looked away");
  const { call, close } = await serve(store);
  const assign = (who: Staff, a: string, b: string, id = finding.id) => call(who, "POST", `/api/v1/findings/${id}/reviewers`, { a, b });
  const decide = (who: Staff, decision: string, id = finding.id) => call(who, "POST", `/api/v1/findings/${id}/decision`, { decision });
  try {
    // A reviewer cannot pick reviewers, least of all themselves.
    assert.equal((await assign(r1, r1.id, r2.id)).status, 403);
    assert.equal((await assign(r1, r2.id, r3.id)).status, 403);
    // Admins and leads cannot name themselves, the author, or someone not reviewing this exam.
    assert.equal((await assign(f.admin, f.admin.id, r2.id)).status, 403);
    assert.equal((await assign(lead, author.id, r2.id)).status, 400);
    assert.equal((await assign(lead, r1.id, elsewhere.id)).status, 403);
    assert.deepEqual(store.findingReviewers(finding.id).assigned, []);

    // No assigned reviewers yet: nobody decides, not even the author.
    assert.equal((await decide(author, "confirmed")).status, 403);
    const early = await decide(r1, "confirmed", unassigned.id);
    assert.equal(early.status, 403);
    assert.match(early.json.error, /Assign two reviewers/);

    assert.equal((await assign(lead, r1.id, r2.id)).status, 200);
    assert.ok(store.audit.some((row) => row.action === "finding.reviewers_assigned" && row.actorId === lead.id));
    assert.equal((await decide(r3, "confirmed")).status, 403);
    assert.equal((await decide(author, "confirmed")).status, 403);
    assert.equal((await decide(r1, "confirmed")).status, 200);
    assert.equal(store.findings.get(finding.id)!.decidedBy, r1.id);

    // Appeals: only an admin or lead opens one, never naming themselves or someone off the exam.
    const appeal = (who: Staff, reviewer: string) => call(who, "POST", `/api/v1/findings/${finding.id}/appeal`, { appeal_reviewer_id: reviewer });
    assert.equal((await appeal(r3, r3.id)).status, 403);
    assert.equal((await appeal(r2, r3.id)).status, 403, "a reviewer cannot open an appeal");
    assert.equal((await appeal(f.admin, f.admin.id)).status, 403);
    assert.equal((await appeal(lead, elsewhere.id)).status, 403);
    assert.equal(store.appeals.size, 0);
    const opened = await appeal(lead, r3.id);
    assert.equal(opened.status, 200);
    const appealId = opened.json.id;
    assert.equal((await call(r2, "POST", `/api/v1/appeals/${appealId}/decision`, { outcome: "overturned", rationale: "x" })).status, 403);
    assert.equal((await call(r3, "POST", `/api/v1/appeals/${appealId}/decision`, { outcome: "upheld", rationale: "Independent look." })).status, 200);
  } finally { await close(); }

  // Store level: even a tampered assignment never lets the author decide.
  const tampered = store.addFinding(author.ctx, sessionId, "Tampered");
  store.reviewAssign.push({ findingId: tampered.id, reviewerId: author.id, role: "reviewer" }, { findingId: tampered.id, reviewerId: r1.id, role: "reviewer" });
  assert.throws(() => store.decideFinding(author.ctx, tampered.id, "cleared", undefined), (e: ApiError) => e.status === 403);
});

test("#116-3 review store methods assert exam scope themselves (defence in depth)", () => {
  const f = fixture({ camera: true });
  const { store, sessionId } = f;
  const outsider = f.staff("outsider", ["lead_invigilator", "reviewer"]);
  const target = f.staff("target", ["reviewer"], ["reviewer"]);
  const forged = forgedContext(outsider.ctx, Object.values(ROLE_PERMS).flat());
  const finding = store.addFinding(f.admin.ctx, sessionId, "x");
  store.assignReviewers(finding.id, outsider.id, target.id);
  const appeal = { id: randomUUID(), findingId: finding.id, original: f.admin.id, appealReviewer: outsider.id, requestedAt: Date.now() };
  store.appeals.set(appeal.id, appeal as never);
  const calls: Record<string, () => unknown> = {
    decideFinding: () => store.decideFinding(forged, finding.id, "cleared", undefined),
    decideAppeal: () => store.decideAppeal(forged, appeal.id, "upheld", "forged"),
    assignFindingReviewers: () => store.assignFindingReviewers(forged, finding.id, target.id, f.admin.id),
    openAppeal: () => store.openAppeal(forged, finding.id, undefined, target.id),
  };
  for (const [name, run] of Object.entries(calls)) {
    assert.throws(run, (error: ApiError) => error.status === 404, `${name} refuses a caller outside the exam`);
  }
  assert.equal(store.findings.get(finding.id)!.status, "provisional");
});
