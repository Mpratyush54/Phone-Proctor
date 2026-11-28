import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pausedMessage, receiptMessage } from "./candidate-copy";
import { SECURE_DEFAULT_POLICY } from "./exam-defaults";

test("#118 a removed candidate is told they were removed and that their saved answers were recorded", () => {
  const [title, body] = receiptMessage("removed", 2, 3);
  assert.equal(title, "You were removed from the exam");
  assert.match(body, /2 of 3 answers saved until then were recorded/);
  assert.doesNotMatch(body, /submitted|no answers/i);
  assert.equal(receiptMessage("time_limit", 1, 3)[0], "Your exam has been submitted");
  assert.match(receiptMessage("exam_closed", 1, 3)[1], /exam was closed/);
});

test("#118 the paused page is truthful about the time-back limit and why it is paused", () => {
  assert.match(pausedMessage({ pauseReason: "staff", clockCapMinutes: 30 })[1], /up to 30 minutes in total/);
  assert.match(pausedMessage({ pauseReason: "staff", clockCapMinutes: 0 })[1], /not added back/);
  const capped = pausedMessage({ pauseReason: "staff", clockCapMinutes: 30, clockCapReached: true })[1];
  assert.match(capped, /reached the 30 minutes limit/);
  assert.doesNotMatch(capped, /clock is stopped/, "past the cap the clock is not 'stopped' for the candidate's benefit");
  assert.match(pausedMessage({ pauseReason: "phone_lost", clockCapMinutes: 30 })[0], /phone/);
  assert.match(pausedMessage({ pauseReason: "rescan_required", clockCapMinutes: 30 })[0], /scan your room/);
});

test("#118 console exams default to phone evidence, the full checks and the beacon, matching the server", () => {
  assert.equal(SECURE_DEFAULT_POLICY.phone_evidence, true);
  assert.equal(SECURE_DEFAULT_POLICY.audio_beacon, true);
  assert.equal(SECURE_DEFAULT_POLICY.prechecks, true);
  const server = readFileSync(new URL("../../server/src/validation.ts", import.meta.url), "utf8");
  const match = /SECURE_DEFAULT_POLICY = Object\.freeze\((\{[^}]*\})\)/.exec(server);
  assert.ok(match, "server default found");
  assert.deepEqual(JSON.parse(match[1].replace(/(\w+):/g, '"$1":')), { ...SECURE_DEFAULT_POLICY });
  const page = readFileSync(new URL("./pages/Exams.tsx", import.meta.url), "utf8");
  assert.match(page, /policy: \{ \.\.\.SECURE_DEFAULT_POLICY \}/, "the New exam form sends the secure default");
  assert.doesNotMatch(page, /phone_evidence: false/);
});
