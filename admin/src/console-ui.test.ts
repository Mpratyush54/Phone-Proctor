import assert from "node:assert/strict";
import test from "node:test";
import { examCrumb, isExamsSection, isLiveDeskSection } from "./navigation.ts";
import { joinedLabel, liveIndicatorLabel, messageUnavailableReason, readinessReason, resumeUnavailableReason, startUnavailableReason, whoIsUnsettled } from "./desk-status.ts";
import { formatDuration, nameList, parseReference } from "./labels.ts";
import { seatState } from "./desk-status.ts";
import { parseRosterCsv, ROSTER_HEADER, rosterRowErrors } from "./roster.ts";
import { serviceRows } from "./platform.ts";
import { lastRunLine, PRIVACY_GUIDE_URL, RETENTION_FIELDS, type RetentionRun } from "./privacy.ts";

test("the sidebar highlights Live desk on an exam's Checks and Queue, and Exams on its setup pages", () => {
  for (const path of ["/live", "/exams/e1", "/exams/e1/checks", "/exams/e1/queue", "/sessions/s1"]) assert.ok(isLiveDeskSection(path), path);
  for (const path of ["/exams", "/exams/e1/setup", "/exams/e1/assessment", "/exams/e1/results"]) {
    assert.ok(isExamsSection(path), path);
    assert.ok(!isLiveDeskSection(path), path);
  }
  assert.ok(!isExamsSection("/exams/e1/checks"));
  assert.ok(!isExamsSection("/exams/e1"));
});

test("exam sub-pages get an exam crumb; drafts link to setup, open exams to the live desk", () => {
  const exams = [{ id: "e1", title: "Statistics", status: "OPEN" }, { id: "e2", title: "Chemistry", status: "DRAFT" }];
  for (const page of ["checks", "queue", "assessment", "results"]) assert.deepEqual(examCrumb(`/exams/e1/${page}`, exams), { label: "Statistics", to: "/exams/e1" });
  assert.deepEqual(examCrumb("/exams/e2/assessment", exams), { label: "Chemistry", to: "/exams/e2/setup" });
  assert.equal(examCrumb("/exams/e1/setup", exams), null, "setup is already titled with the exam");
  assert.equal(examCrumb("/exams/e1", exams), null);
  assert.equal(examCrumb("/exams/unknown/queue", exams), null);
});

test("the live desk counts joined candidates against the roster", () => {
  assert.equal(joinedLabel(0, 3), "0 of 3 joined");
  assert.equal(joinedLabel(2, 1200), "2 of 1,200 joined");
  assert.equal(joinedLabel(2), "2 candidates");
  assert.equal(liveIndicatorLabel("connected"), "Updating live");
  assert.equal(liveIndicatorLabel("reconnecting"), "Reconnecting…");
});

test("readiness always comes with a reason", () => {
  const base = { joined: 0, roster: 3, blocked: 0, unsettled: 0 };
  assert.match(readinessReason({ ...base, examStatus: "DRAFT", readiness: "Blocked" })!, /Open enrollment/);
  assert.match(readinessReason({ ...base, examStatus: "OPEN", readiness: "Blocked" })!, /No candidate has joined yet/);
  assert.match(readinessReason({ ...base, roster: 0, examStatus: "OPEN", readiness: "Blocked" })!, /No candidates are on the roster/);
  assert.equal(readinessReason({ ...base, joined: 3, blocked: 1, examStatus: "OPEN", readiness: "Blocked" }), "1 candidate is blocked before starting. Open a candidate to see why.");
  assert.equal(readinessReason({ ...base, joined: 3, unsettled: 2, examStatus: "OPEN", readiness: "Degraded" }), "2 candidates are offline, interrupted or not yet on the exam page.");
  assert.match(readinessReason({ ...base, joined: 3, examStatus: "OPEN", readiness: "Incident" })!, /queue/);
  assert.equal(readinessReason({ ...base, joined: 3, examStatus: "OPEN", readiness: "Ready" }), null);
});

test("#125 an interrupted exam says who is offline or interrupted, and the tile agrees", () => {
  const base = { joined: 8, roster: 8, blocked: 0, unsettled: 2, examStatus: "OPEN", readiness: "Degraded" };
  assert.equal(readinessReason({ ...base, offlineNames: ["Fatima Zahra", "Hana Kobayashi"], interruptedNames: [] }), "Fatima Zahra and Hana Kobayashi are offline.");
  assert.equal(readinessReason({ ...base, offlineNames: ["Fatima Zahra"], interruptedNames: ["Aarav Sharma"] }), "Fatima Zahra is offline. Aarav Sharma's exam is interrupted.");
  assert.equal(whoIsUnsettled([], ["A", "B", "C", "D"]), "Exams interrupted: A, B and 2 others.");
  assert.match(readinessReason({ ...base, joined: 3, examStatus: "OPEN", readiness: "Incident" })!, /A flag is open/);
  // An offline laptop's tile leads with that, not with its last state alone.
  assert.equal(seatState({ state: "Ready", connection: "offline" }), "Laptop offline · last reported ready");
  assert.equal(seatState({ state: "In progress", connection: "online" }), "In progress");
});

test("#125 durations share one format; names and references read naturally", () => {
  assert.deepEqual([45_000, 59_400, 60_000, 12 * 60_000, 6_094_000, 3 * 3600_000].map(formatDuration), ["45 s", "59 s", "1 min", "12 min", "1 h 42 min", "3 h"]);
  assert.equal(nameList(["Ana"]), "Ana");
  assert.equal(nameList(["Ana", "Ben", "Cy"]), "Ana, Ben and Cy");
  assert.equal(parseReference("c259 9f2d"), "C2599F2D");
  assert.equal(parseReference("not-a-ref"), null);
});

test("disabled bulk actions explain why", () => {
  const start = { connected: true, examStatus: "OPEN", joined: 2, ready: 0, startable: 0, liveRequired: false };
  assert.equal(startUnavailableReason({ ...start, ready: 2, startable: 2 }), null);
  assert.match(startUnavailableReason({ ...start, examStatus: "DRAFT" })!, /Open enrollment/);
  assert.match(startUnavailableReason({ ...start, joined: 0 })!, /No candidate has joined/);
  assert.match(startUnavailableReason({ ...start, connected: false })!, /connect/);
  assert.equal(startUnavailableReason({ ...start, ready: 2, liveRequired: true }), "Start live viewing first.");
  assert.match(startUnavailableReason(start)!, /No candidate is ready/);
  assert.equal(resumeUnavailableReason({ connected: true, interrupted: 1, recoverable: 1 }), null);
  assert.equal(resumeUnavailableReason({ connected: true, interrupted: 0, recoverable: 0 }), "No candidate's exam is interrupted.");
  assert.equal(messageUnavailableReason({ connected: true, active: 0 }), "No active candidates to message.");
  assert.equal(messageUnavailableReason({ connected: true, active: 4 }), null);
});

test("roster CSV accepts the friendly header and the server's field names", () => {
  const expected = [{ student_external_id: "S1", display_name: "Ada Lovelace" }];
  assert.deepEqual(parseRosterCsv("Candidate ID,Name\nS1,Ada Lovelace"), expected);
  assert.deepEqual(parseRosterCsv("candidate id , name\nS1,Ada Lovelace"), expected);
  assert.deepEqual(parseRosterCsv("student_external_id,display_name\nS1,Ada Lovelace"), expected);
  assert.equal(ROSTER_HEADER, "Candidate ID,Name");
  assert.throws(() => parseRosterCsv("ID,Full name\nS1,Ada"), /Candidate ID,Name/);
  assert.throws(() => parseRosterCsv("Candidate ID,Name\nS1,Ada\nS1,Grace"), /Row 3/);
});

test("rejected roster rows are reported with their row number", () => {
  assert.deepEqual(rosterRowErrors([{ ok: true }, { ok: false, student_external_id: "S2", error: "CONFLICT" }, { ok: false, error: "VALIDATION" }]), [
    { row: 3, message: 'Candidate ID "S2" is already on the roster.' },
    { row: 4, message: "Needs a candidate ID and a name, each up to 200 characters." },
  ]);
});

test("platform health hides presence details while presence is turned off and gives each service its own icon", () => {
  const off = serviceRows({ postgres: "ok", redis: "disabled", object: "configured", livekit: "unconfigured", fanout: "local", redis_ttl_s: 30, source: "redis" });
  assert.deepEqual(off.map((row) => row.key), ["postgres", "redis", "object", "livekit", "fanout"]);
  assert.equal(new Set(off.map((row) => row.icon)).size, off.length);
  const on = serviceRows({ redis: "unverified", redis_ttl_s: 30, source: "redis" });
  assert.deepEqual(on.map((row) => row.label), ["Presence service", "Presence lifetime", "Presence source"]);
});

test("privacy wording has no field names and one last-run line", () => {
  for (const field of RETENTION_FIELDS) assert.doesNotMatch(field.help, /_days|retention_days/);
  assert.match(PRIVACY_GUIDE_URL, /^https:\/\/.+\/docs\/privacy\.md$/);
  assert.equal(lastRunLine(null, String), "The retention job has not run yet.");
  const run = { started_at: 1, sessions: 2, files_deleted: 3, audit_rows: 0, blocked: { legal_hold: 0, open_appeal: 0 }, more_due: false } as unknown as RetentionRun;
  assert.equal(lastRunLine(run, () => "today"), "Last run today: 2 sessions cleared · 3 evidence files deleted.");
});
