// #117: losing live coverage after the start must not lock a candidate out while the clock runs.
import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { accrueClock, clockDue, effectiveDeadline } from "../src/assessment.js";
import { installSupervision, supervisionLapsedAt, SUPERVISION_GRACE_MS } from "../src/supervision.js";

function running(startedAt: number) {
  const store = new Store("pepper");
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "SUP", "Supervision", { camera: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "S1" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "device");
  const session = store.sessions.get(laptop.session_id)!;
  Object.assign(session, { connectivity: "online", desired: "IN_EXAM", observed: "IN_EXAM" });
  const attempt = { id: "a", enrollmentId: enrollment.id, sessionId: session.id, startedAt, deadline: startedAt + 3600_000, version: 0,
    answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {}, lastAccruedAt: startedAt };
  store.examAttempts.set(enrollment.id, attempt);
  return { store, session, attempt };
}

test("a coverage gap gets a grace period, then stops the clock as supervision_lost and credits it back", () => {
  const t0 = 1_000_000;
  const { store, session, attempt } = running(t0);
  let covered = true;
  installSupervision(store, () => covered, { now: t0 });
  accrueClock(store, attempt, t0 + 1000);
  covered = false; // the console dropped at t0 + 2 s
  assert.equal(supervisionLapsedAt(store, session.id, t0, t0 + 1000), undefined);
  accrueClock(store, attempt, t0 + 2000);
  assert.equal(attempt.hold, undefined, "inside the grace the clock runs and answering continues");
  assert.equal(clockDue(store, attempt, t0 + 1000 + SUPERVISION_GRACE_MS - 1), false);
  const lapse = t0 + 1000 + SUPERVISION_GRACE_MS;
  assert.equal(supervisionLapsedAt(store, session.id, t0, lapse), lapse, "grace measured from the last covered check");
  assert.equal(clockDue(store, attempt, lapse), true, "the worker tick notices the lapse");
  accrueClock(store, attempt, lapse);
  assert.equal(attempt.hold?.reason, "supervision_lost");
  covered = true;
  accrueClock(store, attempt, lapse + 30_000);
  assert.equal(attempt.hold, undefined);
  assert.equal(attempt.creditedMs, 30_000, "time without supervision is added back");
  assert.equal(effectiveDeadline(store, attempt, lapse + 30_000), t0 + 3600_000 + 30_000);
});

test("after a restart every candidate gets the grace again (leases are in memory)", () => {
  const t0 = 5_000_000;
  const { store, session, attempt } = running(t0);
  // The process restarts an hour into the exam; no console has reconnected yet.
  const restart = t0 + 3_000_000;
  installSupervision(store, () => false, { now: restart });
  assert.equal(supervisionLapsedAt(store, session.id, attempt.startedAt, restart + SUPERVISION_GRACE_MS - 1), undefined);
  assert.equal(supervisionLapsedAt(store, session.id, attempt.startedAt, restart + SUPERVISION_GRACE_MS), restart + SUPERVISION_GRACE_MS);
});

test("without an installed coverage probe supervision never lapses", () => {
  const { store, session } = running(0);
  assert.equal(supervisionLapsedAt(store, session.id, 0, Number.MAX_SAFE_INTEGER), undefined);
});
