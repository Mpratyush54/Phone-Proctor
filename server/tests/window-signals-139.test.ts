import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { installSupervision } from "../src/supervision.js";
import { settleAssessments, startAssessmentForSession } from "../src/assessment.js";
import { resolveItem, triageTick } from "../src/triage.js";
import { recordConsent, publishedNotices } from "../src/consent.js";
import { SIGNAL_TIMING, noteExamWindowSignal, noteIntegrityHint, signalsDue, signalsTick } from "../src/signals.js";
import { OidcLogin } from "../src/oidc.js";
import { startedCandidate } from "./helpers/candidate.js";
import { reportPageAway, watchWindowFocus, type ExamPageSignal, type SignalExtra } from "../../admin/src/window-focus.ts";

/**
 * Round 7 (#139): the correctness judge (J7-1 to J7-4) and the red team (G4, G5).
 * - J7-1: a minimise shorter than the page's focus grace was counted twice (the hidden leave and a
 *   brief blur). The page no longer queues a blur that a hidden or fullscreen_left report covered,
 *   and the server drops brief rows that overlap a leave it already has.
 * - J7-2: a focus loss of 4–5 s opened a full leave because its return is held RETURN_MERGE_MS on the
 *   page. A focus-only leave now opens SIGNAL_TIMING.focusReturnWaitMs later on the clock; a return
 *   dated past the grace still opens it.
 * - J7-3: time the page waits for supervision (awaiting_supervision) is not time away.
 * - J7-4: a logout, step-up or sign-in callback shed by the write queue answers 503 with Retry-After.
 * - G4/G5: a leave that starts while the page is paused or gated is caught: once active again the page
 *   owes a report, and without one a leave opens after the grace plus resumeReportMs.
 * - Frequent and whole-exam flags are dated when their threshold is crossed (their counts are "by
 *   then"), with the first leave's time as a detail.
 */

function examWithCandidate(code = "J7") {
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
const tick = (store: Store, at: number) => { if (signalsDue(store, at)) signalsTick(store, at); };
type EpisodeHolder = { ai?: { episodes: Array<{ type: string; startedAt: number; endedAt?: number; details?: Record<string, unknown> }> } };
const leftEpisodes = (s: EpisodeHolder) => (s.ai?.episodes ?? []).filter((e) => e.type === "EXAM_WINDOW_LEFT");

/** The real page code (window-focus.ts) on a simulated clock, delivered to the real server rules, with a 1 s server tick. */
function page() {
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
  let lastTick = clock;
  const advance = (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const nextTick = lastTick + 1_000;
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (nextTick <= end && (!due || nextTick <= due.at)) { clock = nextTick; lastTick = nextTick; tick(store, clock); continue; }
      if (!due) break;
      clock = due.at; timers.splice(timers.indexOf(due), 1); due.fn();
    }
    clock = end;
  };
  return { store, s, advance, away, now: () => clock,
    blur: () => { st.focused = false; listeners.get("blur")!(); },
    refocus: () => { st.focused = true; listeners.get("focus")!(); } };
}

test("J7-1 a minimise shorter than the page's focus grace is counted once, not as a leave plus a brief glance", () => {
  const p = page();
  for (let i = 0; i < 6; i++) {
    // Minimise and restore after 1 s: blur, visibilitychange hidden; visibilitychange visible, focus.
    p.blur(); p.away.visibility(true, p.now());
    p.advance(1_000);
    p.away.visibility(false, p.now()); p.refocus();
    p.advance(60_000);
  }
  p.advance(30_000);
  const w = p.s.signals!.window!;
  assert.equal(w.total!.leaves, 6, `six 1 s minimises counted as ${w.total!.leaves} leaves, ${w.total!.awayMs} ms away`);
});

test("#139 the server drops brief rows that overlap a leave it already has (an older page sends both)", () => {
  const { store, s } = examWithCandidate("OV");
  const t0 = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", t0 + 1_000, { occurred_at: t0 + 1_000, sent_at: t0 + 1_000 });
  noteExamWindowSignal(store, s.id, "visible", t0 + 2_000, { occurred_at: t0 + 2_000, sent_at: t0 + 2_000 });
  noteExamWindowSignal(store, s.id, "focus_brief", t0 + 12_000, { sent_at: t0 + 12_000, leaves: [
    { at: t0 + 1_000, ms: 1_000 }, // the minimise itself, as a blur: already a leave
    { at: t0 + 5_000, ms: 700 }, // a glance of its own
  ] });
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 2, "the minimise once and the separate glance");
  assert.equal(w.total!.awayMs, 1_700);
});

test("J7-2 a 4.2 s focus loss (under the 5 s window grace) is not opened as a full leave episode because its return is held 1 s", () => {
  const p = page();
  p.advance(900); // the server tick then falls 5.1 s after the blur, between the return (4.2 s) and its report (5.2 s)
  p.blur();
  p.advance(4_200);
  p.refocus();
  p.advance(20_000);
  const full = leftEpisodes(p.s).filter((e) => e.details?.reason !== "brief");
  assert.equal(full.length, 0, `a 4.2 s loss opened ${JSON.stringify(full.map((e) => e.details))}`);
  assert.equal(leftEpisodes(p.s).filter((e) => e.details?.reason === "brief").length, 1, "it is a brief instant in the timeline");
});

test("#139 a 5.5 s focus loss whose return arrives before the delayed opening still opens a full leave", () => {
  const p = page();
  p.advance(900);
  p.blur();
  p.advance(5_500);
  p.refocus();
  p.advance(20_000);
  const full = leftEpisodes(p.s).filter((e) => e.details?.reason !== "brief");
  assert.equal(full.length, 1, "over the grace: one full leave");
  assert.ok(full[0].endedAt !== undefined, "and it has ended");
  assert.equal(leftEpisodes(p.s).filter((e) => e.details?.reason === "brief").length, 0);
});

test("#139 a focus loss that goes on opens once the return could have arrived; a hidden page opens on the plain grace", () => {
  const { store, s } = examWithCandidate("FW");
  const t0 = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "focus_lost", t0 + 1_500, { occurred_at: t0, sent_at: t0 + 1_500 });
  tick(store, t0 + SIGNAL_TIMING.windowGraceMs + 100);
  assert.equal(leftEpisodes(s).length, 0, "a focus-only leave waits for a return held on the page");
  tick(store, t0 + SIGNAL_TIMING.windowGraceMs + SIGNAL_TIMING.focusReturnWaitMs);
  assert.equal(leftEpisodes(s).length, 1);
  assert.equal(leftEpisodes(s)[0].startedAt, t0, "dated from the blur");

  const other = examWithCandidate("HW");
  noteExamWindowSignal(other.store, other.s.id, "hidden", t0, { occurred_at: t0, sent_at: t0 });
  tick(other.store, t0 + SIGNAL_TIMING.windowGraceMs);
  assert.equal(leftEpisodes(other.s).length, 1, "hidden is reported at once: no extra wait");
});

async function serve(store: Store, env: Record<string, string> = {}, mutate?: unknown) {
  const app = createApp(loadConfig({ NODE_ENV: "test", ...env } as NodeJS.ProcessEnv), store, undefined, mutate ? { mutate: mutate as never } : undefined);
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, base: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/v1` };
}

test("J7-3 time the page waits for supervision (awaiting_supervision, clock stopped) is not counted as time away", async () => {
  const store = new Store();
  const { server, base } = await serve(store);
  try {
    let covered = true;
    const c = await startedCandidate(store, base);
    installSupervision(store, () => covered, { graceMs: 1, now: Date.now() - 10_000 });
    const sent = Date.now();
    assert.equal((await c.candidate("signal", "POST", { kind: "hidden", occurred_at: sent, sent_at: sent })).status, 204);
    // Nobody covers the candidate any more: past the grace the page waits (its listeners are off, its clock stops).
    covered = false;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await c.candidate("assessment")).json.state, "awaiting_supervision");
    const t = Date.now();
    tick(store, t + 1_000);
    tick(store, t + 180_000);
    covered = true;
    assert.equal((await c.candidate("assessment")).json.state, "active");
    // Active again: the page says where it stands (back).
    noteExamWindowSignal(store, c.session.id, "state", t + 181_000, { state: { visible: true, focused: true, fullscreen: false } });
    const w = c.session.signals!.window!;
    assert.ok((w.total?.awayMs ?? 0) < 10_000, `the supervision wait counted as away: ${w.total?.awayMs} ms`);
    assert.equal(leftEpisodes(c.session).filter((e) => e.details?.reason === "cumulative").length, 0, "no whole-exam flag from a supervision wait");
  } finally { server.closeAllConnections(); server.close(); }
});

test("#139 a supervision_lost hold stops the leave clock too, and brief glances after it began are dropped", () => {
  const { store, s } = examWithCandidate("SH");
  const t0 = Date.now() - 30 * 60_000;
  startAssessmentForSessionLike(store, s, t0);
  const attempt = store.examAttempts.get(s.enrollmentId)!;
  noteExamWindowSignal(store, s.id, "focus_lost", t0, { occurred_at: t0, sent_at: t0 });
  attempt.hold = { since: t0 + 2_000, reason: "supervision_lost" };
  tick(store, t0 + 3_000);
  const w = s.signals!.window!;
  assert.equal(w.leaves!.at(-1)!.to, t0 + 3_000, "the clock stopped when the page started waiting");
  assert.equal(w.paused, true);
  // A batch arrives while held: only glances that ended before the hold began count.
  noteExamWindowSignal(store, s.id, "focus_returned", t0 + 4_000, {});
  noteExamWindowSignal(store, s.id, "focus_brief", t0 + 10_000, { sent_at: t0 + 10_000, leaves: [{ at: t0 + 5_000, ms: 500 }] });
  assert.equal(w.total!.leaves, 1, "a glance while the page was waiting is not counted");
});

/** An attempt row for the in-memory session (no HTTP), so hold and gate rules apply. */
function startAssessmentForSessionLike(store: Store, s: { id: string; enrollmentId: string; examId: string }, at: number) {
  store.examAttempts.set(s.enrollmentId, { id: randomUUID(), chain: { head: "x", length: 0 }, enrollmentId: s.enrollmentId, sessionId: s.id, startedAt: at,
    deadline: at + 3_600_000, version: 0, answers: {}, order: [0], signals: { hidden: 0, fullscreen_left: 0, clipboard_blocked: 0 }, lastSignal: {} } as never);
}

test("J7-4 a logout shed by the write queue (OVERLOADED) answers 503 with Retry-After, not 500 internal", async () => {
  const store = new Store();
  const overloaded = () => Promise.reject(Object.assign(new Error("control-plane write waited too long in the queue"), { code: "OVERLOADED", retryAfterS: 2 }));
  const { server, base } = await serve(store, {}, overloaded);
  try {
    const { orgId, userId } = store.seedDev();
    const staff = store.createStaffSession(orgId, userId);
    const res = await fetch(base + "/auth/logout", { method: "POST", headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" }, body: "{}" });
    const body = await res.json();
    assert.equal(res.status, 503, `status ${res.status} ${JSON.stringify(body)}`);
    assert.equal(body.code, "OVERLOADED");
    assert.equal(res.headers.get("retry-after"), "2");
  } finally { server.closeAllConnections(); server.close(); }
});

test("#139 a full write queue on logout and a shed step-up answer 503 with Retry-After", async () => {
  const store = new Store();
  const full = () => Promise.reject(new Error("control-plane mutation queue is full"));
  const { server, base } = await serve(store, { DEV_LOGIN_ENABLED: "true" }, full);
  try {
    const { orgId, userId } = store.seedDev();
    for (const path of ["/auth/logout", "/auth/step-up"]) {
      const staff = store.createStaffSession(orgId, userId);
      const res = await fetch(base + path, { method: "POST", headers: { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" }, body: "{}" });
      const body = await res.json();
      assert.equal(res.status, 503, `${path}: ${res.status} ${JSON.stringify(body)}`);
      assert.equal(body.code, "OVERLOADED", path);
      assert.ok(Number(res.headers.get("retry-after")) >= 1, `${path}: Retry-After`);
    }
  } finally { server.closeAllConnections(); server.close(); }
});

test("#139 a sign-in callback shed by the write queue answers 503 with Retry-After, not 401", async () => {
  const store = new Store("pepper");
  store.seedDev();
  const overloaded = () => Promise.reject(Object.assign(new Error("control-plane write waited too long in the queue"), { code: "OVERLOADED", retryAfterS: 3 }));
  const { server, base } = await serve(store, {}, overloaded);
  // The identity provider exchange runs outside the write queue and succeeds; only the write is shed.
  const verify = OidcLogin.prototype.verify;
  OidcLogin.prototype.verify = (async () => ({})) as never;
  try {
    const res = await fetch(`${base}/auth/callback?state=s&code=c`, { redirect: "manual", headers: { cookie: "pp_oidc=binding" } });
    const body = await res.json();
    assert.equal(res.status, 503, `${res.status} ${JSON.stringify(body)}`);
    assert.equal(body.code, "OVERLOADED");
    assert.equal(res.headers.get("retry-after"), "3");
  } finally { OidcLogin.prototype.verify = verify; server.closeAllConnections(); server.close(); }
});

test("#139 a frequent-leaving flag is dated when the threshold is crossed, with the first leave as a detail", () => {
  const { store, s } = examWithCandidate("FQ");
  const t0 = Date.now() - 20 * 60_000;
  for (let i = 0; i < SIGNAL_TIMING.windowFrequentCount; i++) {
    noteExamWindowSignal(store, s.id, "hidden", t0 + i * 20_000, {});
    noteExamWindowSignal(store, s.id, "visible", t0 + i * 20_000 + 2_000, {});
  }
  const frequent = leftEpisodes(s).filter((e) => e.details?.reason === "frequent");
  assert.equal(frequent.length, 1);
  const crossed = t0 + (SIGNAL_TIMING.windowFrequentCount - 1) * 20_000;
  assert.equal(frequent[0].startedAt, crossed, "the counts are as of the flag's own time");
  assert.equal(frequent[0].details?.first_at, t0, "the first leave's time is kept");
});

test("#139 a whole-exam flag is dated when the total is crossed, with the first leave as a detail", () => {
  const { store, s } = examWithCandidate("CU");
  const t0 = Date.now() - 50 * 60_000;
  // Leaves spread out (one every 81 s) so the 5-minute rule never fires; the 11th crosses the whole-exam count.
  for (let i = 0; i <= SIGNAL_TIMING.examLeaveTotal; i++) {
    noteExamWindowSignal(store, s.id, "hidden", t0 + i * 81_000, {});
    noteExamWindowSignal(store, s.id, "visible", t0 + i * 81_000 + 1_000, {});
  }
  const cumulative = leftEpisodes(s).filter((e) => e.details?.reason === "cumulative");
  assert.equal(cumulative.length, 1);
  assert.equal(cumulative[0].startedAt, t0 + SIGNAL_TIMING.examLeaveTotal * 81_000, "dated at the crossing, not the first leave");
  assert.equal(cumulative[0].details?.first_at, t0);
});

// ---------------------------------------------------------------- red team G4 / G5 (a leave that starts while gated)

const H = publishedNotices();
const sha = (id: string) => H.notices.find((n) => n.id === id)!.sha256[H.default_locale];

function gatedSetup(store: Store) {
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "RT" + store.exams.size, "Red team", { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit" });
  store.assessments.set(exam.id, { version: 1, durationMinutes: 60, instructions: "", restrictClipboard: false, questions: [{ type: "written", prompt: "Q" }] } as never);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s0", display_name: "C0" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()].find((e) => e.examId === exam.id)!;
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id);
  const phone = store.redeemPhonePairing(laptop.session_id, store.issuePairingToken(ctx, laptop.session_id).token);
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  store.agentCapabilities.set(session.id, { allowed: ["camera", "screen", "microphone"], observationMode: "desktop-v1", deviceId: laptop.device_credential_id } as never);
  store.candidateAccess.set(enrollment.id, { deviceId: laptop.device_credential_id, browserHash: "x", browserExpires: Date.now() + 3600_000 } as never);
  recordConsent(store, session.id, laptop.device_credential_id, { consents: ["laptop.camera.v3", "laptop.screen.v1", "laptop.microphone.v2", "laptop.integrity.v1"]
    .map((id) => ({ notice_id: id, notice_sha256: sha(id), granted: true })) });
  session.desired = "IN_EXAM"; session.observed = "IN_EXAM";
  startAssessmentForSession(store, session.id, true);
  assert.ok(store.examAttempts.get(session.enrollmentId), "attempt started");
  return { ctx, exam, phone, session };
}

/**
 * The page is visible when a phone gate begins, so the server holds nothing; the candidate leaves while
 * the paper is locked (the page is not listening). Staff accept the placement. The page's first report
 * comes `pollAfter` ms after the release: back (G4) or still away (G5).
 */
function silentGate(pollAfter: number, stillAway: boolean) {
  const store = new Store();
  const { ctx, exam, phone, session } = gatedSetup(store);
  const s = session;
  const dev = (phone as { device_credential_id?: string }).device_credential_id ?? "p";
  let alive = true, lastHint = 0, seq = 0;
  const run = (from: number, to: number, step = 5_000) => {
    for (let t = from; t <= to; t += step) {
      if (alive) store.notePhoneSeen(s.id, dev, t);
      settleAssessments(store, t);
      if (t - lastHint >= 50_000) {
        noteIntegrityHint(store, s.id, ++seq, { event_type: "INTEGRITY_HINT", observed_at: t / 1000,
          hints: { monitor_count: 1, remote_session: false, remote_tools: [], hypervisor: false, virtual_cameras: [], capture_excluded_windows: [] } }, t);
        lastHint = t;
      }
      triageTick(store, t, 0);
    }
  };
  let t = Date.now();
  run(t, t + 10_000); t += 10_000;
  noteExamWindowSignal(store, s.id, "state", t, { state: { visible: true, focused: true, fullscreen: true }, sent_at: t });
  alive = false; run(t, t + 30_000); t += 30_000;
  assert.ok(store.examAttempts.get(s.enrollmentId)?.gates?.phone_lost !== undefined, "the phone gate is set");
  run(t, t + 360_000); t += 360_000; // 6 min away during the gate, nothing sent
  alive = true; run(t, t + 5_000); t += 5_000;
  const accepted = (at: number) => { (s as unknown as { placementAcceptedAt?: number }).placementAcceptedAt = at; };
  const item = [...store.triageItems.values()].find((i) => i.sessionId === s.id && i.status === "open" && i.kind !== "system");
  if (item) {
    Object.assign(item, { claimedBy: ctx.userId, claimExpiresAt: t + 600_000, claimedAt: t });
    try { resolveItem(store, ctx, exam.id, item.id, { action: "placement_accepted" } as never, t); } catch { accepted(t); }
  } else accepted(t);
  run(t, t + 1_000, 1_000); t += 1_000;
  assert.equal(store.examAttempts.get(s.enrollmentId)?.gates?.phone_lost, undefined, "released");
  const released = t;
  for (let k = 0; k < pollAfter; k += 1_000) { run(t, t + 1_000, 1_000); t += 1_000; }
  noteExamWindowSignal(store, s.id, "state", t, { state: { visible: !stillAway, focused: !stillAway, fullscreen: true }, sent_at: t });
  if (stillAway) {
    run(t, t + 20_000, 1_000); t += 20_000;
    noteExamWindowSignal(store, s.id, "visible", t, { occurred_at: t, sent_at: t });
    noteExamWindowSignal(store, s.id, "focus_returned", t, { occurred_at: t, sent_at: t });
  }
  run(t, t + 60_000); t += 60_000;
  return { store, s, released };
}

test("G4 a candidate away during a gate whose page reports only 58 s after the release is flagged", () => {
  const { s, released } = silentGate(58_000, false);
  const starts = leftEpisodes(s).filter((e) => e.details?.reason === undefined);
  assert.equal(starts.length, 1, `no leave opened: ${JSON.stringify(leftEpisodes(s).map((e) => e.details))}`);
  assert.ok(starts[0].startedAt >= released - 1_000 && starts[0].startedAt <= released, "dated from the release, when the page owed its report");
  assert.deepEqual(starts[0].details?.how, ["no_report"]);
  assert.ok(starts[0].endedAt !== undefined, "ends once the page reports it is back");
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 1);
  assert.ok(w.total!.awayMs >= 55_000 && w.total!.awayMs <= 61_000, `time away from the release to the report: ${w.total!.awayMs}`);
});

test("G5 control: a page that says it is still away 3 s after the release is one leave from the release", () => {
  const { s, released } = silentGate(3_000, true);
  const starts = leftEpisodes(s).filter((e) => e.details?.reason === undefined);
  assert.equal(starts.length, 1, JSON.stringify(leftEpisodes(s).map((e) => e.details)));
  assert.ok(starts[0].startedAt >= released - 1_000 && starts[0].startedAt <= released, "dated from the release");
  // The page said it was hidden and unfocused; it came back visible first, then focused.
  assert.deepEqual(starts[0].details?.how, ["focus_lost"], "worded from what the page reported, not as a missing report");
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 1, "one leave");
  assert.ok(w.total!.awayMs >= 22_000 && w.total!.awayMs <= 25_000, `${w.total!.awayMs}`);
});

test("#139 a page that reports promptly after a resume adds no leave, no time and no flag", () => {
  const { store, s } = examWithCandidate("PR");
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, { state: { visible: true, focused: true, fullscreen: true } });
  s.desired = "PAUSED";
  tick(store, t0 + 1_000);
  s.desired = "IN_EXAM";
  tick(store, t0 + 60_000);
  noteExamWindowSignal(store, s.id, "state", t0 + 64_000, { state: { visible: true, focused: true, fullscreen: true } });
  tick(store, t0 + 120_000);
  assert.equal(leftEpisodes(s).length, 0);
  const w = s.signals!.window!;
  assert.equal(w.total?.leaves ?? 0, 0);
  assert.equal(w.total?.awayMs ?? 0, 0);
});

test("#139 a page that says it is away just after a resume, and is back within the grace, counts one short leave", () => {
  const { store, s } = examWithCandidate("SA");
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "state", t0, { state: { visible: true, focused: true, fullscreen: true } });
  s.desired = "PAUSED";
  tick(store, t0 + 1_000);
  s.desired = "IN_EXAM";
  const resumed = t0 + 60_000;
  tick(store, resumed);
  noteExamWindowSignal(store, s.id, "state", resumed + 1_000, { state: { visible: false, focused: true, fullscreen: true } });
  noteExamWindowSignal(store, s.id, "visible", resumed + 3_000, {});
  const w = s.signals!.window!;
  assert.equal(w.total!.leaves, 1, "the leave the page reported counts");
  assert.equal(w.total!.awayMs, 3_000, "from the resume, when it began at the latest");
  assert.equal(leftEpisodes(s).filter((e) => e.details?.reason === "brief").length, 1, "a brief instant");
});

test("#139 the candidate view asks the page to report while the server waits for it", async () => {
  const store = new Store();
  const { server, base } = await serve(store);
  try {
    const c = await startedCandidate(store, base);
    const sent = Date.now();
    assert.equal((await c.candidate("signal", "POST", { kind: "state", state: { visible: true, focused: true }, sent_at: sent })).status, 204);
    assert.notEqual((await c.candidate("assessment")).json.reportState, true);
    c.session.desired = "PAUSED";
    tick(store, Date.now());
    c.session.desired = "IN_EXAM";
    tick(store, Date.now() + 1);
    assert.equal((await c.candidate("assessment")).json.reportState, true, "the server waits for the page's report");
    assert.equal((await c.candidate("signal", "POST", { kind: "state", state: { visible: true, focused: true }, sent_at: Date.now() })).status, 204);
    assert.notEqual((await c.candidate("assessment")).json.reportState, true);
  } finally { server.closeAllConnections(); server.close(); }
});
