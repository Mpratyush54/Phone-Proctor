import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pausedMessage, receiptMessage, supervisionMessage } from "./candidate-copy";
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

test("#121 lost supervision is honest: our side, never submitted while waiting, and what happens past the limit", () => {
  const [title, body] = supervisionMessage({ clockCapMinutes: 30 });
  assert.equal(title, "Waiting for your invigilator");
  assert.match(body, /on our side/);
  assert.match(body, /not something you did/);
  assert.match(body, /clock is stopped/);
  assert.match(body, /won't be submitted while you wait/);
  assert.match(body, /up to 30 minutes in total/);
  const capped = supervisionMessage({ clockCapMinutes: 30, clockCapReached: true })[1];
  assert.match(capped, /won't be submitted while you wait/);
  assert.match(capped, /reached the 30 minutes limit/);
  assert.match(capped, /no more .*added back/);
  assert.match(capped, /If supervision returns after your time is used up, your saved answers are submitted/);
  assert.doesNotMatch(capped, /any time lost is added back/, "past the limit, time is not all added back");
  assert.match(supervisionMessage({ clockCapMinutes: 0 })[1], /not added back in this exam/);
  const before = supervisionMessage({ clockCapMinutes: 30, started: false })[1];
  assert.match(before, /time has not started/, "before the start there is no clock to stop");
  assert.doesNotMatch(before, /submitted|added back/);
  const page = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  assert.match(page, /view\.state === "awaiting_supervision" \? supervisionMessage\(\{ \.\.\.view, started: view\.deadline !== undefined \}\)/, "the page uses it");
  assert.doesNotMatch(page, /any time lost is added back/);
});

test("#121 interrupted laptops: the reconnecting copy and pending time say approval is needed", () => {
  const page = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  assert.match(page, /Time while disconnected or interrupted is added back only if your invigilator approves it/);
  assert.match(page, /offline or interrupted, added back only if your invigilator approves/);
});

test("#118 console exams default to phone evidence, the full checks and the beacon, matching the server", () => {
  assert.equal(SECURE_DEFAULT_POLICY.phone_evidence, true);
  assert.equal(SECURE_DEFAULT_POLICY.audio_beacon, true);
  assert.equal(SECURE_DEFAULT_POLICY.prechecks, true);
  assert.equal(SECURE_DEFAULT_POLICY.lockdown, true); // Windows exam lockdown, default on for new exams
  const server = readFileSync(new URL("../../server/src/validation.ts", import.meta.url), "utf8");
  const match = /SECURE_DEFAULT_POLICY = Object\.freeze\((\{[^}]*\})\)/.exec(server);
  assert.ok(match, "server default found");
  assert.deepEqual(JSON.parse(match[1].replace(/(\w+):/g, '"$1":')), { ...SECURE_DEFAULT_POLICY });
  const page = readFileSync(new URL("./pages/Exams.tsx", import.meta.url), "utf8");
  assert.match(page, /policy: \{ \.\.\.SECURE_DEFAULT_POLICY \}/, "the New exam form sends the secure default");
  assert.doesNotMatch(page, /phone_evidence: false/);
});
