import assert from "node:assert/strict";
import test from "node:test";
import { fixture, serve, type Staff } from "./helpers/security-116.js";

/** What the console needs to show only the actions #116's rules allow. */

test("#116 console: the drawer's permissions follow the exam roles", async () => {
  const f = fixture();
  const both = f.staff("both", ["lead_invigilator", "reviewer"], ["reviewer"]);
  const { call, close } = await serve(f.store);
  try {
    const drawer = await call(both, "GET", `/api/v1/sessions/${f.sessionId}`);
    assert.ok(drawer.json.my_permissions.includes("review.annotate"));
    assert.ok(!drawer.json.my_permissions.includes("session.command") && !drawer.json.my_permissions.includes("session.warn"));
    assert.ok((await call(f.admin, "GET", `/api/v1/sessions/${f.sessionId}`)).json.my_permissions.includes("session.command"));
  } finally { await close(); }
});

test("#116 console: findings say who may assign and decide; reviewer pickers list the exam's reviewers", async () => {
  const f = fixture({ camera: true });
  const { store, sessionId } = f;
  const author = f.staff("author", ["reviewer"], ["reviewer"]);
  const r1 = f.staff("r1", ["reviewer"], ["reviewer"]);
  const r2 = f.staff("r2", ["reviewer"], ["reviewer"]);
  const r3 = f.staff("r3", ["reviewer"], ["reviewer"]);
  const elsewhere = f.staff("elsewhere", ["reviewer"]);
  const finding = store.addFinding(author.ctx, sessionId, "Second person visible");
  const { call, close } = await serve(store);
  const row = async (who: Staff) => ((await call(who, "GET", "/api/v1/findings")).json.items as any[]).find((item) => item.id === finding.id);
  try {
    assert.equal((await row(f.admin)).can_assign_reviewers, true);
    assert.equal((await row(f.admin)).can_appeal, true);
    assert.equal((await row(r1)).can_assign_reviewers, false);
    assert.equal((await row(r1)).can_appeal, false);
    assert.equal((await row(r1)).can_decide, false, "not assigned yet");
    const offered = await call(f.admin, "GET", `/api/v1/staff?role=reviewer&exam_id=${f.exam.id}`);
    const ids = new Set(offered.json.items.map((item: { user_id: string }) => item.user_id));
    assert.ok([author.id, r1.id, r2.id, r3.id].every((id) => ids.has(id)) && !ids.has(elsewhere.id));
    assert.equal((await call(elsewhere, "GET", `/api/v1/staff?role=reviewer&exam_id=${f.exam.id}`)).status, 404);

    store.assignFindingReviewers(f.admin.ctx, finding.id, r1.id, r2.id);
    assert.equal((await row(r1)).can_decide, true);
    assert.equal((await row(r3)).can_decide, false);
    store.reviewAssign.push({ findingId: finding.id, reviewerId: author.id, role: "reviewer" });
    assert.equal((await row(author)).can_decide, false, "never the author");
  } finally { await close(); }
});
