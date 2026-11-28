import assert from "node:assert/strict";
import test from "node:test";
import { fixture, serve, submitted, type Staff } from "./helpers/security-116.js";

/** #116 finding 5: submissions detail needed only exam.write, so lead invigilators read prompts and answers mid-exam. */

test("#116-5 written answers need results.mark; prompts need paper.read with step-up or a closed exam", async () => {
  const f = fixture({ camera: true });
  const { store, exam, enrollment, sessionId } = f;
  submitted(store, exam.id, enrollment.id, sessionId);
  const lead = f.staff("lead", ["lead_invigilator"], ["lead_invigilator"]);
  const reviewer = f.staff("rev", ["reviewer"], ["reviewer"]);
  const outsider = f.staff("out", ["reviewer"]);
  const { call, close } = await serve(store);
  const detail = (who: Staff) => call(who, "GET", `/api/v1/exams/${exam.id}/submissions/${enrollment.id}`);
  try {
    assert.equal((await detail(lead)).status, 403, "a lead invigilator cannot read answers mid-exam");
    assert.equal((await detail(outsider)).status, 404);
    const marker = await detail(reviewer);
    assert.equal(marker.status, 200);
    assert.equal(marker.json.written[0].answer, "my written answer");
    assert.equal(marker.json.written[0].question, 1);
    assert.equal(marker.json.written[0].prompt, undefined, "no prompt while the exam is open");
    assert.ok(!JSON.stringify(marker.json).includes("SECRET PROMPT"));
    assert.equal((await detail(f.admin)).json.written[0].prompt, undefined, "paper.read needs a recent step-up");
    store.markStepUp(f.admin.raw);
    assert.equal((await detail(f.admin)).json.written[0].prompt, "SECRET PROMPT");
    store.closeExam(store.lookupStaff(f.admin.raw)!, exam.id, true);
    assert.equal((await detail(reviewer)).json.written[0].prompt, "SECRET PROMPT", "prompts are readable once the exam closes");
    assert.equal((await detail(lead)).status, 403);
  } finally { await close(); }
});
