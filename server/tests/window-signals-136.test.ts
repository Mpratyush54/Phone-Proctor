import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { EXAM_WINDOW_SIGNALS, SIGNAL_TIMING, noteExamWindowSignal, signalTime, signalsDue, signalsTick } from "../src/signals.js";
import { startedCandidate } from "./helpers/candidate.js";

/**
 * Round 5 (#135, #136), exam-page signals:
 * - time spent paused is not time away: the open leave's clock stops when the exam stops being live
 *   and restarts on resume, so only live time counts;
 * - a leave reported before a pause is closed by the page's fresh state report after the resume;
 * - leaves are dated from the blur (`occurred_at`, bounded by the client's own send time and the arrival);
 * - blurs under the page's focus grace arrive in batches (`focus_brief`) and count as leaves.
 */

function examWithCandidate(code = "R5") {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, code, code, { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: code + "-s", display_name: "C" }]);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + code);
  const s = store.sessions.get(laptop.session_id)!;
  s.desired = s.observed = "IN_EXAM";
  s.connectivity = "online";
  return { store, s };
}

const leftEpisodes = (s: ReturnType<typeof examWithCandidate>["s"]) => (s.ai?.episodes ?? []).filter((e) => e.type === "EXAM_WINDOW_LEFT");
/** A tick the way the runtime runs it: only when something is due (a write), then the work. */
function tick(store: Store, at: number) {
  if (signalsDue(store, at)) signalsTick(store, at);
}

test("#135 time spent paused is not counted toward the whole-exam away total", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", t0);
  s.desired = "PAUSED";
  tick(store, t0 + 1_000);
  noteExamWindowSignal(store, s.id, "visible", t0 + 5 * 60_000);
  s.desired = "IN_EXAM";
  tick(store, t0 + 5 * 60_000 + 1_000);
  assert.equal(s.signals?.window?.total?.awayMs, 1_000, "only the live second counts as away");
  assert.equal(s.signals?.window?.total?.leaves, 1);
  assert.equal(leftEpisodes(s).filter((e) => e.details?.reason === "cumulative").length, 0, "a 1 s leave plus a 5-minute pause is not a cumulative leave");
});

test("#135 a leave that lasts through a pause counts its live time before and after, as one leave", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", t0);
  s.desired = "PAUSED";
  tick(store, t0 + 1_000);
  tick(store, t0 + 2 * 60_000);
  assert.equal(leftEpisodes(s).length, 0, "nothing opens while paused");
  s.desired = "IN_EXAM";
  tick(store, t0 + 5 * 60_000);
  // The page, active again, says it is still hidden (#137 F2: its first report after the resume), then comes back.
  noteExamWindowSignal(store, s.id, "state", t0 + 5 * 60_000, { state: { visible: false } });
  noteExamWindowSignal(store, s.id, "visible", t0 + 5 * 60_000 + 2_000);
  const w = s.signals!.window!;
  assert.equal(w.total?.awayMs, 3_000, "1 s before the pause and 2 s after it");
  assert.equal(w.total?.leaves, 1, "the leave is counted once");
  // Back 2 s after the resume: under the grace period again, so no episode.
  assert.equal(leftEpisodes(s).filter((e) => e.details?.reason !== "brief").length, 0);
});

test("#135 a leave restarted after a pause is not a second leave for the frequency rule", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  for (let i = 0; i < 3; i++) {
    noteExamWindowSignal(store, s.id, "hidden", t0 + i * 10_000);
    noteExamWindowSignal(store, s.id, "visible", t0 + i * 10_000 + 1_000);
  }
  noteExamWindowSignal(store, s.id, "hidden", t0 + 40_000);
  s.desired = "PAUSED";
  tick(store, t0 + 41_000);
  s.desired = "IN_EXAM";
  tick(store, t0 + 60_000);
  noteExamWindowSignal(store, s.id, "visible", t0 + 61_000);
  assert.equal(s.signals?.window?.total?.leaves, 4);
  assert.equal(leftEpisodes(s).filter((e) => e.details?.reason === "frequent").length, 0, "four leaves, not five");
});

test("#135 a leave still going on after the resume opens after a fresh grace period of live time", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", t0);
  s.desired = "PAUSED";
  tick(store, t0 + 1_000);
  s.desired = "IN_EXAM";
  const resumed = t0 + 3 * 60_000;
  tick(store, resumed);
  tick(store, resumed + SIGNAL_TIMING.windowGraceMs - 1_000);
  assert.equal(leftEpisodes(s).length, 0, "the pause does not count toward the grace period");
  // No report from the page since the resume (#137 F2): it gets resumeReportMs more to say where it stands.
  tick(store, resumed + SIGNAL_TIMING.windowGraceMs + SIGNAL_TIMING.resumeReportMs - 1_000);
  assert.equal(leftEpisodes(s).length, 0, "the page may not have been able to report yet");
  tick(store, resumed + SIGNAL_TIMING.windowGraceMs + SIGNAL_TIMING.resumeReportMs);
  const started = leftEpisodes(s).filter((e) => e.details?.reason !== "brief");
  assert.equal(started.length, 1);
  assert.equal(started[0].startedAt, resumed, "dated from the resume, when the live clock restarted");
});

test("#135 the page's fresh state report after a resume closes window-left state opened before the pause", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  // Another window in front for 20 s while live: an episode opens. Then a staff pause.
  noteExamWindowSignal(store, s.id, "focus_lost", t0);
  noteExamWindowSignal(store, s.id, "fullscreen_left", t0 + 1_000);
  tick(store, t0 + 20_000);
  assert.equal(leftEpisodes(s).filter((e) => e.endedAt === undefined).length, 1);
  s.desired = "PAUSED";
  tick(store, t0 + 21_000);
  s.desired = "IN_EXAM";
  tick(store, t0 + 3 * 60_000);
  // The page becomes active again and reports where it stands: visible, in full screen, focused.
  noteExamWindowSignal(store, s.id, "state", t0 + 3 * 60_000 + 500, { state: { visible: true, fullscreen: true, focused: true } });
  tick(store, t0 + 4 * 60_000);
  const w = s.signals!.window!;
  assert.deepEqual([w.hidden, w.fullscreen, w.focus], [undefined, undefined, undefined]);
  const open = leftEpisodes(s).filter((e) => e.endedAt === undefined);
  assert.equal(open.length, 0, `open EXAM_WINDOW_LEFT episodes after resume: ${JSON.stringify(open.map((e) => e.details))}`);
  assert.ok(w.total!.awayMs <= 21_000 + 500, "the pause is not time away");
});

test("#135 a state report that the page is still away holds the leave; while paused it only clears", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  s.desired = "PAUSED";
  noteExamWindowSignal(store, s.id, "state", t0, { state: { visible: false, focused: false } });
  assert.equal(s.signals?.window?.hidden, undefined, "a paused page reporting itself hidden starts nothing");
  s.desired = "IN_EXAM";
  noteExamWindowSignal(store, s.id, "state", t0 + 1_000, { state: { visible: false, focused: true } });
  assert.equal(s.signals?.window?.hidden, t0 + 1_000);
  assert.equal(s.signals?.window?.total?.leaves, 1);
  // fullscreen false says nothing (the page may never have been in full screen).
  noteExamWindowSignal(store, s.id, "state", t0 + 2_000, { state: { visible: true, fullscreen: false, focused: true } });
  assert.equal(s.signals?.window?.hidden, undefined);
  assert.equal(s.signals?.window?.fullscreen, undefined);
  assert.equal(s.signals?.window?.total?.awayMs, 1_000);
});

test("#136 signalTime dates a signal from the client's own clock difference, within bounds", () => {
  const now = 1_000_000_000;
  assert.equal(signalTime(now, {}), now, "no occurred_at: arrival time");
  assert.equal(signalTime(now, { occurred_at: 5_000, sent_at: 6_500 }), now - 1_500, "skew-free: the client's own difference");
  assert.equal(signalTime(now, { occurred_at: 5_000, sent_at: 5_000 + 10 * 60_000 }), now - SIGNAL_TIMING.maxBackdateMs, "never more than maxBackdateMs back");
  assert.equal(signalTime(now, { occurred_at: 9_000, sent_at: 5_000 }), now, "occurred after it was sent: arrival time");
  assert.equal(signalTime(now, { occurred_at: now - 2_000 }), now - 2_000, "no sent_at: against the arrival time");
  assert.equal(signalTime(now, { occurred_at: now - 60 * 60_000 }), now, "a clock that is far off is not used");
  assert.equal(signalTime(now, { occurred_at: now + 5_000 }), now, "never in the future");
  assert.equal(signalTime(now, { occurred_at: "x" as never, sent_at: 1 }), now);
  assert.equal(signalTime(now, { occurred_at: 5_000, sent_at: 6_500 }, now - 1_000), now - 1_000, "never before the previous signal");
});

test("#136 a focus loss is dated from the blur, not from the signal's arrival", () => {
  const { store, s } = examWithCandidate();
  const now = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "focus_lost", now, { occurred_at: 100_000, sent_at: 101_500 });
  assert.equal(s.signals?.window?.focus, now - 1_500);
  assert.equal(s.signals?.window?.leaves?.at(-1)?.from, now - 1_500);
  noteExamWindowSignal(store, s.id, "focus_returned", now + 3_000, { occurred_at: 104_000, sent_at: 104_500 });
  assert.equal(s.signals?.window?.total?.awayMs, 4_000, "from the blur to the return, both dated by the page");
});

test("#136 red team F: focus away 6.4 s (1.5 s page grace + 4.9 s) is a leave past the grace, not a brief one", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 50 * 60_000;
  for (let k = 0; k < 10; k++) {
    const blur = t0 + k * 240_000; // page clock == server clock here; the page reports after its 1.5 s grace
    noteExamWindowSignal(store, s.id, "focus_lost", blur + 1_500, { occurred_at: blur, sent_at: blur + 1_500 });
    tick(store, blur + 6_000);
    noteExamWindowSignal(store, s.id, "focus_returned", blur + 6_400, { occurred_at: blur + 6_400, sent_at: blur + 6_400 });
    tick(store, blur + 30_000);
  }
  const episodes = leftEpisodes(s).filter((e) => e.details?.reason === undefined);
  assert.equal(episodes.length, 10, "each 6.4 s leave opens its own episode");
  assert.equal(leftEpisodes(s).filter((e) => e.details?.reason === "brief").length, 0);
  assert.equal(s.signals?.window?.total?.awayMs, 64_000);
  assert.equal(leftEpisodes(s).filter((e) => e.details?.reason === "cumulative").length, 1, "64 s away over the exam passes the 60 s whole-exam total");
});

test("#136 brief blurs under the page's grace arrive in a batch and count as leaves", () => {
  const { store, s } = examWithCandidate();
  const now = Date.now() - 10 * 60_000;
  // 1.4 s away, 0.1 s back, 8 times: 11.2 s away in 12 s, none reported on its own.
  const leaves = Array.from({ length: 8 }, (_, i) => ({ at: 50_000 + i * 1_500, ms: 1_400 }));
  noteExamWindowSignal(store, s.id, "focus_brief", now, { leaves, sent_at: 50_000 + 12_000 });
  const w = s.signals!.window!;
  assert.equal(w.total?.leaves, 8);
  assert.equal(w.total?.awayMs, 8 * 1_400);
  assert.equal(w.leaves?.length, 8);
  assert.equal(w.leaves?.[0].from, now - 12_000, "dated from the page's clock difference");
  const frequent = leftEpisodes(s).filter((e) => e.details?.reason === "frequent");
  assert.equal(frequent.length, 1, "8 leaves in 12 s is frequent leaving");
  // A batch while paused counts nothing.
  const before = w.total?.leaves;
  s.desired = "PAUSED";
  noteExamWindowSignal(store, s.id, "focus_brief", now + 20_000, { leaves: [{ at: 70_000, ms: 1_000 }], sent_at: 71_000 });
  assert.equal(w.total?.leaves, before);
});

test("#136 a batch from a page whose clock is far off still counts, ending by its arrival", () => {
  const { store, s } = examWithCandidate();
  const now = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "focus_brief", now, { leaves: [{ at: 5, ms: 1_000 }, { at: 2_005, ms: 1_200 }] });
  const w = s.signals!.window!;
  assert.equal(w.total?.leaves, 2);
  assert.equal(w.total?.awayMs, 2_200);
  assert.deepEqual(w.leaves!.map((span) => [span.from - now, span.to! - now]), [[-3_200, -2_200], [-1_200, 0]], "spacing kept, the last one ending at the arrival");
});

test("#136 a brief blur is never dated further back than maxBriefBackdateMs", () => {
  const { store, s } = examWithCandidate();
  const now = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "focus_brief", now, { leaves: [{ at: 0, ms: 1_000 }], sent_at: 10 * 60_000 });
  assert.equal(s.signals!.window!.leaves![0].from, now - SIGNAL_TIMING.maxBriefBackdateMs);
});

test("#136 a batch of brief blurs is one timeline instant, and bad entries are dropped", () => {
  const { store, s } = examWithCandidate();
  const now = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "focus_brief", now, { leaves: [{ at: 1_000, ms: 900 }, { at: 3_000, ms: 1_200 }, { at: "x", ms: 5 } as never,
    { at: 4_000, ms: -3 }, { at: 5_000, ms: 60_000 }], sent_at: 6_000 });
  const w = s.signals!.window!;
  assert.equal(w.total?.leaves, 2, "only well-formed blurs under the page grace bound are counted");
  assert.equal(w.total?.awayMs, 2_100);
  const instants = leftEpisodes(s).filter((e) => e.details?.reason === "brief");
  assert.equal(instants.length, 1);
  assert.deepEqual(instants[0].details, { how: ["focus_lost"], reason: "brief", leaves: 2, away_ms: 2_100 });
});

test("#136 the candidate signal route accepts state reports, brief batches and occurred_at; the contract lists them", async () => {
  const store = new Store("r5-route");
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1`;
  try {
    const c = await startedCandidate(store, base);
    const sent = Date.now();
    assert.equal((await c.candidate("signal", "POST", { kind: "focus_lost", occurred_at: sent - 1_500, sent_at: sent })).status, 204);
    const focus = c.session.signals?.window?.focus ?? 0;
    assert.ok(focus <= Date.now() - 1_400 && focus >= sent - 1_600, "dated from the blur");
    assert.equal((await c.candidate("signal", "POST", { kind: "state", state: { visible: true, focused: true, fullscreen: true } })).status, 204);
    assert.equal(c.session.signals?.window?.focus, undefined);
    // A glance before the reported loss (#139: one inside it would be counted twice and is dropped).
    assert.equal((await c.candidate("signal", "POST", { kind: "focus_brief", leaves: [{ at: sent - 4_000, ms: 800 }], sent_at: sent })).status, 204);
    assert.equal(c.session.signals?.window?.total?.leaves, 2);
    assert.equal((await c.candidate("signal", "POST", { kind: "focus_brief", leaves: "lots" })).status, 400);
    assert.equal((await c.candidate("signal", "POST", { kind: "state", state: [] })).status, 400);
    assert.equal((await c.candidate("signal", "POST", { kind: "focus_brief", leaves: Array.from({ length: 51 }, () => ({ at: 1, ms: 1 })) })).status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.ok(EXAM_WINDOW_SIGNALS.includes("state") && EXAM_WINDOW_SIGNALS.includes("focus_brief"));
  const yaml = readFileSync(new URL("../../contracts/v1/openapi.yaml", import.meta.url), "utf8");
  for (const kind of EXAM_WINDOW_SIGNALS) assert.match(yaml, new RegExp(`kind: \\{ type: string, enum: \\[[^\\]]*\\b${kind}\\b`), kind);
  for (const field of ["occurred_at:", "sent_at:", "leaves:", "focused:"]) assert.ok(yaml.includes(field), field);
});
