import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { startedCandidate } from "./helpers/candidate.js";
import { SIGNAL_TIMING, noteExamWindowSignal, signalsDue, signalsTick } from "../src/signals.js";
import { reportPageAway, watchWindowFocus, type ExamPageSignal, type SignalExtra } from "../../admin/src/window-focus.ts";

/**
 * Round 6 (#137): brief glances (blurs under the page's focus grace, sent in `focus_brief` batches)
 * were discarded when their batch arrived while the page was away: a candidate who glanced away
 * several times and then minimised the page or left full screen for over 1.5 s lost every glance in
 * the waiting batch. Now:
 * - the server counts each glance that ended before the page went away and drops only those that
 *   overlap that leave (the open leave's start is the limit, not the last signal's time);
 * - the page sends the waiting batch before it reports `hidden` or `fullscreen_left`;
 * - a batch that arrives after staff paused the exam still counts the glances that ended while the
 *   exam was live.
 * Round-6 correctness judge (comment on #137):
 * - F1: the leave clock follows the page's own "active" rule (assessment.ts viewAttempt): a phone or
 *   re-scan gate pauses the page, so gated time is not time away;
 * - F2: after a resume the page reports where it stands only once it is active again (the laptop's
 *   acknowledgement, then its next poll): a leave that went on through the pause opens only after
 *   that report, or after the grace plus SIGNAL_TIMING.resumeReportMs without one;
 * - F5: a brief batch that lands after the focus_lost the page sent after it still counts.
 */

function examWithCandidate(code = "R6") {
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
  return { store, s, ctx };
}

const leftEpisodes = (s: ReturnType<typeof examWithCandidate>["s"]) => (s.ai?.episodes ?? []).filter((e) => e.type === "EXAM_WINDOW_LEFT");

test("#137 glances from before a minimise count when their batch arrives while the page is hidden", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 10 * 60_000;
  // Six 0.6 s glances (page clock == server clock), then the page is minimised at t0 + 7 s.
  const leaves = Array.from({ length: 6 }, (_, i) => ({ at: t0 + i * 1_100, ms: 600 }));
  noteExamWindowSignal(store, s.id, "hidden", t0 + 7_000, { occurred_at: t0 + 7_000, sent_at: t0 + 7_000 });
  // 1.5 s later the page's focus grace runs out: the waiting batch goes out, then focus_lost.
  noteExamWindowSignal(store, s.id, "focus_brief", t0 + 8_500, { leaves, sent_at: t0 + 8_500 });
  noteExamWindowSignal(store, s.id, "focus_lost", t0 + 8_500, { occurred_at: t0 + 7_000, sent_at: t0 + 8_500 });
  noteExamWindowSignal(store, s.id, "visible", t0 + 8_600, { occurred_at: t0 + 8_600, sent_at: t0 + 8_600 });
  noteExamWindowSignal(store, s.id, "focus_returned", t0 + 8_600, { occurred_at: t0 + 8_600, sent_at: t0 + 8_600 });
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 7, "six glances and one minimise");
  assert.equal(w.total!.awayMs, 6 * 600 + 1_600);
  assert.deepEqual(w.leaves!.slice(0, 6).map((span) => [span.from - t0, span.to! - t0]), leaves.map((leaf) => [leaf.at - t0, leaf.at - t0 + 600]),
    "each glance keeps its own time, not pushed up to the minimise");
  assert.equal(w.leaves!.at(-1)!.from, t0 + 7_000);
  assert.equal(w.leaves!.at(-1)!.to, t0 + 8_600);
  assert.equal(leftEpisodes(s).filter((e) => e.details?.reason === "frequent").length, 1, "7 leaves in 9 s is frequent leaving");
});

test("#137 only a glance that overlaps the open leave is dropped; the others count", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "fullscreen_left", t0 + 5_000, { occurred_at: t0 + 5_000, sent_at: t0 + 5_000 });
  noteExamWindowSignal(store, s.id, "focus_brief", t0 + 6_000, { sent_at: t0 + 6_000, leaves: [
    { at: t0 + 1_000, ms: 700 }, // over before the leave began
    { at: t0 + 4_000, ms: 1_000 }, // ends exactly when the leave begins
    { at: t0 + 4_600, ms: 800 }, // runs into the leave: dropped
  ] });
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 3, "two glances and the open leave");
  assert.equal(w.total!.awayMs, 1_700, "the open leave adds its time when it ends");
  assert.deepEqual(w.leaves!.map((span) => [span.from - t0, span.to === undefined ? null : span.to - t0]), [[1_000, 1_700], [4_000, 5_000], [5_000, null]]);
  const brief = leftEpisodes(s).filter((e) => e.details?.reason === "brief");
  assert.equal(brief.length, 1);
  assert.deepEqual(brief[0].details, { how: ["focus_lost"], reason: "brief", leaves: 2, away_ms: 1_700 });
  // The leave still ends where the page says it did: the batch does not move the signal floor back.
  noteExamWindowSignal(store, s.id, "fullscreen_entered", t0 + 6_500, { occurred_at: t0 + 6_400, sent_at: t0 + 6_500 });
  assert.equal(w.leaves!.at(-1)!.to, t0 + 6_400);
});

test("#137 a batch arriving while away still respects the back-dating bound", () => {
  const { store, s } = examWithCandidate();
  const now = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", now - 1_000, { occurred_at: now - 1_000, sent_at: now - 1_000 });
  // A glance claimed 10 minutes back is dated no earlier than maxBriefBackdateMs before the arrival.
  noteExamWindowSignal(store, s.id, "focus_brief", now, { leaves: [{ at: 0, ms: 1_000 }], sent_at: 10 * 60_000 });
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 2);
  assert.equal(w.leaves![0].from, now - SIGNAL_TIMING.maxBriefBackdateMs);
  assert.equal(w.leaves![0].to, now - SIGNAL_TIMING.maxBriefBackdateMs + 1_000);
  // A batch the size of the page's own bound is still accepted, each entry under the grace bound.
  const tooLong = { at: 0, ms: SIGNAL_TIMING.windowGraceMs + 1 };
  noteExamWindowSignal(store, s.id, "focus_brief", now + 100, { leaves: [tooLong], sent_at: 60_000 });
  assert.equal(w.total!.leaves, 2, "a blur longer than the grace bound is not a brief leave");
});

test("#137 a batch that arrives after staff paused the exam counts the glances that ended while it was live", () => {
  const { store, s, ctx } = examWithCandidate();
  store.acceptCommand(ctx, s.id, "EXAM_PAUSE", "pause-137", {});
  assert.equal(s.desired, "PAUSED");
  const pausedAt = Date.now();
  const arrival = pausedAt + 300;
  // The page's clock is far off; its send time maps each glance onto the server clock.
  const sent = 5_000_000;
  const page = (serverAt: number) => sent - (arrival - serverAt);
  noteExamWindowSignal(store, s.id, "focus_brief", arrival, { sent_at: sent, leaves: [
    { at: page(pausedAt - 4_000), ms: 900 }, // live
    { at: page(pausedAt - 2_000), ms: 1_000 }, // live
    { at: page(pausedAt - 200), ms: 400 }, // ran past the pause: dropped
  ] });
  const w = s.signals!.window!;
  assert.equal(w.total?.leaves, 2, "the two glances that ended while the exam was live");
  assert.equal(w.total?.awayMs, 1_900);
  assert.ok(w.leaves!.every((span) => span.to! <= pausedAt + 50), "none ends after the pause");
});

test("#137 a batch while paused with no pause on record counts nothing (unchanged)", () => {
  const { store, s } = examWithCandidate();
  const now = Date.now() - 10 * 60_000;
  s.desired = "PAUSED";
  noteExamWindowSignal(store, s.id, "focus_brief", now, { leaves: [{ at: 1_000, ms: 900 }], sent_at: 3_000 });
  assert.equal(s.signals?.window?.total, undefined);
});

/**
 * End to end with the real page code: the focus watcher and the page's visibility reporter
 * (window-focus.ts, used by Candidate.tsx), delivered to the real server rules.
 */
function simulate(cycle: (g: { glance: (ms: number) => void; minimise: (ms: number) => void; leaveFullscreen: (ms: number) => void }) => void,
  cycles: number, period: number) {
  const { store, s } = examWithCandidate();
  let clock = Date.now() - 60 * 60_000;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let next = 0;
  const st = { focused: true };
  const listeners = new Map<string, () => void>();
  const report = (kind: ExamPageSignal, extra: SignalExtra = {}) => noteExamWindowSignal(store, s.id, kind, clock, { ...extra, sent_at: clock });
  const target = { addEventListener: (t: string, f: () => void) => listeners.set(t, f), removeEventListener: (t: string) => listeners.delete(t),
    document: { hasFocus: () => st.focused } };
  const focus = watchWindowFocus(target as never, report, 1_500, { now: () => clock,
    set: (fn, ms) => { const id = ++next; timers.push({ at: clock + ms, fn, id }); return id; },
    clear: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); } });
  const away = reportPageAway(focus, report);
  const advance = (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock = due.at; timers.splice(timers.indexOf(due), 1); due.fn();
    }
    clock = end;
    if (signalsDue(store, clock)) signalsTick(store, clock);
  };
  const blur = () => { st.focused = false; listeners.get("blur")!(); };
  const refocus = () => { st.focused = true; listeners.get("focus")!(); };
  const g = {
    glance: (ms: number) => { blur(); advance(ms); refocus(); advance(500); },
    // Minimise and restore: the blur, then visibilitychange at once.
    minimise: (ms: number) => { blur(); away.visibility(true, clock); advance(ms); away.visibility(false, clock); refocus(); advance(500); },
    leaveFullscreen: (ms: number) => { away.fullscreen(false, clock); blur(); advance(ms); refocus(); away.fullscreen(true, clock); advance(500); },
  };
  for (let k = 0; k < cycles; k++) { const start = clock; cycle(g); advance(Math.max(0, period - (clock - start))); }
  advance(30_000);
  return { s, w: s.signals!.window! };
}

test("#137 end to end: six glances then a 1.6 s minimise, ten times, counts every glance", () => {
  const { s, w } = simulate((g) => { for (let i = 0; i < 6; i++) g.glance(600); g.minimise(1_600); }, 10, 80_000);
  assert.equal(w.total!.leaves, 70, "60 glances and 10 minimises");
  assert.ok(w.total!.awayMs >= 60 * 600 + 10 * 1_600, `away ${w.total!.awayMs} ms`);
  assert.ok(leftEpisodes(s).some((e) => e.details?.reason === "frequent" || e.details?.reason === "cumulative"), "the leaving reaches staff");
});

test("#137 end to end: glances then leaving full screen count every glance", () => {
  const { w } = simulate((g) => { for (let i = 0; i < 6; i++) g.glance(600); g.leaveFullscreen(1_600); }, 3, 80_000);
  assert.equal(w.total!.leaves, 21, "18 glances and 3 full-screen leaves");
});

async function serve(store: Store) {
  const server = http.createServer(createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, base: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1` };
}
const tick = (store: Store, at: number) => { if (signalsDue(store, at)) signalsTick(store, at); };

test("#137 F1 a leave open when a phone_lost gate starts does not count the gate as time away", async () => {
  const store = new Store();
  const { server, base } = await serve(store);
  try {
    const c = await startedCandidate(store, base);
    const sent = Date.now();
    assert.equal((await c.candidate("signal", "POST", { kind: "focus_lost", occurred_at: sent, sent_at: sent })).status, 204);
    // The phone drops: the exam clock stops and the page shows "paused" (its listeners are off).
    c.attempt.gates = { phone_lost: Date.now() };
    assert.equal((await c.candidate("assessment")).json.state, "paused", "the candidate page is paused by the gate");
    const t = Date.now();
    tick(store, t + 1_000);
    tick(store, t + 120_000);
    delete c.attempt.gates;
    noteExamWindowSignal(store, c.session.id, "focus_returned", t + 121_000, {});
    const w = c.session.signals!.window!;
    assert.ok((w.total?.awayMs ?? 0) < 10_000, `gated time counted as away: ${w.total?.awayMs} ms`);
    assert.equal(w.total?.leaves, 1);
    assert.equal(leftEpisodes(c.session).filter((e) => e.details?.reason === "cumulative").length, 0, "no whole-exam flag from a phone gate");
  } finally { server.closeAllConnections(); server.close(); }
});

test("#137 F1 a re-scan gate and a laptop not yet back in the exam stop the leave clock too", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", t0);
  s.observed = "DEGRADED";
  tick(store, t0 + 2_000);
  const w = s.signals!.window!;
  assert.equal(w.leaves!.at(-1)!.to, t0 + 2_000, "the clock stopped when the page could no longer report");
  assert.equal(w.paused, true);
});

test("#137 F2 a candidate back during the pause is not flagged before the page can report after resume", async () => {
  const store = new Store();
  const { server, base } = await serve(store);
  try {
    const c = await startedCandidate(store, base);
    const t0 = Date.now();
    assert.equal((await c.candidate("signal", "POST", { kind: "hidden", occurred_at: t0, sent_at: t0 })).status, 204);
    c.session.desired = "PAUSED";
    tick(store, t0 + 1_000);
    // Staff resume: desired is back to IN_EXAM, the laptop has not acknowledged yet.
    c.session.desired = "IN_EXAM";
    c.session.observed = "PAUSED";
    assert.notEqual((await c.candidate("assessment")).json.state, "active", "the page cannot be active yet");
    const r = t0 + 60_000;
    tick(store, r);
    tick(store, r + 3_000);
    c.session.observed = "IN_EXAM";
    tick(store, r + 6_000);
    // The page's next poll comes 6 s after the acknowledgement: past the 5 s grace, still no flag.
    tick(store, r + 11_000);
    noteExamWindowSignal(store, c.session.id, "state", r + 12_000, { state: { visible: true, focused: true, fullscreen: false } });
    tick(store, r + 30_000);
    const opened = leftEpisodes(c.session).filter((e) => e.details?.reason !== "brief");
    assert.equal(opened.length, 0, `flagged though back before the page could report: ${JSON.stringify(opened.map((e) => e.details))}`);
    const w = c.session.signals!.window!;
    assert.ok(w.total!.awayMs <= 1_000, `only the live second before the pause: back before the page could say so adds nothing (${w.total!.awayMs} ms)`);
    assert.equal(leftEpisodes(c.session).length, 0, "nor a brief instant for the wait");
  } finally { server.closeAllConnections(); server.close(); }
});

test("#137 F2 a page still away after the resume is flagged once it says so, dated from the resume", () => {
  const { store, s } = examWithCandidate();
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", t0);
  s.desired = "PAUSED";
  tick(store, t0 + 1_000);
  s.desired = "IN_EXAM";
  const resumed = t0 + 60_000;
  tick(store, resumed);
  tick(store, resumed + SIGNAL_TIMING.windowGraceMs + 1_000);
  assert.equal(leftEpisodes(s).length, 0, "waits for the page's report");
  noteExamWindowSignal(store, s.id, "state", resumed + SIGNAL_TIMING.windowGraceMs + 2_000, { state: { visible: false, focused: false } });
  const started = leftEpisodes(s).filter((e) => e.details?.reason !== "brief");
  assert.equal(started.length, 1, "the page says it is still away: the grace has run out");
  assert.equal(started[0].startedAt, resumed);
});

test("#137 F5 a brief-blur batch that arrives just after the focus_lost it preceded still counts", () => {
  const { store, s } = examWithCandidate("F5");
  const page = 1_000_000, now = Date.now();
  // Page: 4 brief blurs, then a long blur at page+9000 reported at page+10500 (after its 1.5 s grace).
  const leaves = [0, 2000, 4000, 6000].map((d) => ({ at: page + d, ms: 1000 }));
  noteExamWindowSignal(store, s.id, "focus_lost", now, { occurred_at: page + 9000, sent_at: page + 10_500 });
  noteExamWindowSignal(store, s.id, "focus_brief", now + 5, { leaves, sent_at: page + 10_500 });
  assert.equal(s.signals!.window!.total!.leaves, 5, "4 brief leaves + the reported one");
});
