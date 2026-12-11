// #133 (round-4 correctness judge and red team): reconcile same-second race; whole-exam page-leave
// totals; window focus reported like the page being hidden.
import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { applyWebhook, roomName } from "../src/media.js";
import { reconcileDue, reconcileRoom, settledBefore } from "../src/media-reconcile.js";
import { EXAM_WINDOW_SIGNALS, noteExamWindowSignal, SIGNAL_TIMING, signalsDue, signalsTick } from "../src/signals.js";
import { grantConsent } from "./helpers/consent.js";

function fixture() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "RECON", "Reconcile", { camera: true, screen: true, microphone: false, phone_evidence: true, media_transport: "livekit" });
  store.openExam(ctx, exam.id);
  store.importRoster(ctx, exam.id, [{ student_external_id: "r1", display_name: "Candidate" }]);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp");
  const session = store.sessions.get(laptop.session_id)!;
  grantConsent(store, session.id, laptop.device_credential_id);
  session.desired = session.observed = "IN_EXAM";
  session.connectivity = "online";
  return { store, exam, session, laptopId: `${session.id}:${laptop.device_credential_id}:laptop`, room: roomName(exam.id) };
}

const lost = (f: ReturnType<typeof fixture>) => (f.session.timeline ?? []).filter((e) => e.event_type === "STREAM_LOST");

test("#133 judge: a track published just after the listing (same second) is not reported lost forever", () => {
  const f = fixture();
  const sec = Math.floor((Date.now() - 60_000) / 1000) * 1000;
  // LiveKit lists the room at sec+400 ms (listedAt taken before the request); the laptop camera publishes at
  // sec+700 ms, so the listing does not show it. Its webhook (created_at in whole seconds) is delivered first.
  const listedAt = sec + 400;
  applyWebhook(f.store, { event: "track_published", id: "w1", createdAt: Math.floor((sec + 700) / 1000), room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l1" }, track: { source: "CAMERA", sid: "TR_c1" } }, sec + 700);
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  assert.equal(reconcileDue(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [] }], listedAt), false);
  reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [] }], listedAt);
  assert.equal(lost(f).length, 0, "a track newer than the listing must not be unpublished by it");
  // And the next listing that does show it keeps it live.
  reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [{ sid: "TR_c1", source: "CAMERA" }] }], sec + 30_000);
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true, "camera still live per the room");
});

test("#133 the allowance holds both ways: a webhook dated one second ahead of this server's clock is not unpublished either", () => {
  const f = fixture();
  const sec = Math.floor((Date.now() - 60_000) / 1000) * 1000;
  // LiveKit's clock runs ~0.8 s behind: the publish it dates `sec - 1` happened after our listedAt.
  applyWebhook(f.store, { event: "track_published", id: "w1", createdAt: (sec - 1000) / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l1" }, track: { source: "CAMERA", sid: "TR_c1" } }, sec + 300);
  reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [] }], sec + 100);
  assert.equal(lost(f).length, 0);
  // Two seconds older than the listing's second: settled, so the listing does close it.
  const r = reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [] }], sec + 1000);
  assert.deepEqual(r, { published: 0, unpublished: 1, left: 0 });
  assert.equal(settledBefore(sec + 1000), sec);
});

test("#133 a synthetic unpublish does not tombstone the SID: a later listing that shows it restores the stream", () => {
  const f = fixture();
  const t = Math.floor((Date.now() - 120_000) / 1000) * 1000;
  applyWebhook(f.store, { event: "track_published", id: "w1", createdAt: t / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l1" }, track: { source: "CAMERA", sid: "TR_c1" } }, t);
  // A listing that (wrongly, or racing) misses the track and the participant: synthetic unpublish / leave.
  assert.deepEqual(reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [] }], t + 10_000), { published: 0, unpublished: 1, left: 0 });
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, false);
  assert.equal(f.session.media?.tracks?.TR_c1?.removedAt, undefined, "not tombstoned");
  const listing = [{ identity: f.laptopId, sid: "PA_l1", tracks: [{ sid: "TR_c1", source: "CAMERA" }] }];
  assert.equal(reconcileDue(f.store, f.exam.id, listing, t + 20_000), true);
  assert.deepEqual(reconcileRoom(f.store, f.exam.id, listing, t + 20_000), { published: 1, unpublished: 0, left: 0 });
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  // Same for a whole participant missing from a listing.
  assert.deepEqual(reconcileRoom(f.store, f.exam.id, [], t + 30_000), { published: 0, unpublished: 0, left: 1 });
  assert.equal(f.session.media?.left?.PA_l1, undefined, "the participant is not recorded as departed");
  assert.deepEqual(reconcileRoom(f.store, f.exam.id, listing, t + 40_000), { published: 1, unpublished: 0, left: 0 });
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  // A real track_unpublished still tombstones: the SID never comes back.
  applyWebhook(f.store, { event: "track_unpublished", id: "w2", createdAt: (t + 50_000) / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l1" }, track: { source: "CAMERA", sid: "TR_c1" } }, t + 50_000);
  assert.equal(reconcileDue(f.store, f.exam.id, listing, t + 60_000), false);
  assert.deepEqual(reconcileRoom(f.store, f.exam.id, listing, t + 60_000), { published: 0, unpublished: 0, left: 0 });
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, false);
});

test("#133 a synthetic publish is dated before its listing's second: a real unpublish from the same second still wins", () => {
  const f = fixture();
  const sec = Math.floor((Date.now() - 60_000) / 1000) * 1000;
  // The listing (sec+200) shows a track whose publish webhook was dropped; the track is unpublished at
  // sec+600 and that webhook (dated `sec`) arrives after the listing was applied.
  reconcileRoom(f.store, f.exam.id, [{ identity: f.laptopId, sid: "PA_l1", tracks: [{ sid: "TR_c1", source: "CAMERA" }] }], sec + 200);
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, true);
  const real = applyWebhook(f.store, { event: "track_unpublished", id: "w1", createdAt: sec / 1000, room: { name: f.room },
    participant: { identity: f.laptopId, sid: "PA_l1" }, track: { source: "CAMERA", sid: "TR_c1" } }, sec + 600);
  assert.equal(real.applied, true, "the real webhook is not stale against the synthetic publish");
  assert.equal(f.session.media?.streams["laptop:camera"]?.live, false);
});

// ---------------------------------------------------------------- page leaves (red team L)

function examFixture() {
  const f = fixture();
  const s = f.session;
  return { ...f, s };
}

const windowEpisodes = (s: { ai?: { episodes: Array<{ type: string; details?: Record<string, unknown>; phase?: string }> } }, reason?: string) =>
  (s.ai?.episodes ?? []).filter((e) => e.type === "EXAM_WINDOW_LEFT" && (reason === undefined || e.details?.reason === reason));

test("#133 red team L: brief leaves (4.9 s every 81 s) add up over the exam and raise a cumulative EXAM_WINDOW_LEFT", () => {
  const { store, s } = examFixture();
  const t0 = Date.now() - 60 * 60_000;
  let k = 0;
  for (let t = t0; k < 10; t += 81_000, k++) {
    noteExamWindowSignal(store, s.id, "hidden", t); noteExamWindowSignal(store, s.id, "visible", t + 4_900); signalsTick(store, t + 40_000);
  }
  assert.equal(windowEpisodes(s, "frequent").length, 0, "never frequent within 5 minutes");
  assert.equal(windowEpisodes(s, "cumulative").length, 0, "10 leaves and 49 s away: not yet");
  const t = t0 + 10 * 81_000;
  noteExamWindowSignal(store, s.id, "hidden", t); noteExamWindowSignal(store, s.id, "visible", t + 4_900);
  const cumulative = windowEpisodes(s, "cumulative");
  assert.equal(cumulative.length, 1, "the 11th leave crosses the whole-exam total");
  assert.deepEqual({ leaves: cumulative[0].details?.leaves, away_s: cumulative[0].details?.away_s }, { leaves: 11, away_s: 54 });
  const item = [...store.triageItems.values()].find((i) => i.sessionId === s.id && i.kind === "alert");
  assert.ok(item?.types.includes("EXAM_WINDOW_LEFT"), "it reaches staff");
  // Further leaves update the open episode instead of raising more.
  noteExamWindowSignal(store, s.id, "hidden", t + 81_000); noteExamWindowSignal(store, s.id, "visible", t + 85_900);
  assert.equal(windowEpisodes(s, "cumulative").length, 1);
});

test("#133 more than 60 s away in total over the exam raises the cumulative episode (few, spread-out leaves)", () => {
  const { store, s } = examFixture();
  const t0 = Date.now() - 60 * 60_000;
  // Three 21 s leaves, 10 minutes apart: never frequent, few leaves, but 63 s away in total.
  for (let i = 0; i < 3; i++) {
    const t = t0 + i * 10 * 60_000;
    noteExamWindowSignal(store, s.id, "hidden", t); signalsTick(store, t + 10_000); noteExamWindowSignal(store, s.id, "visible", t + 21_000);
    signalsTick(store, t + 60_000);
  }
  assert.equal(windowEpisodes(s, "cumulative").length, 1, "63 s away over 3 leaves");
  assert.equal(windowEpisodes(s, "cumulative")[0].details?.away_s, 63);
});

test("#133 the cumulative total counts an ongoing leave on the clock, and only while the exam is live", () => {
  const { store, s } = examFixture();
  const t0 = Date.now() - 30 * 60_000;
  noteExamWindowSignal(store, s.id, "hidden", t0);
  assert.equal(signalsDue(store, t0 + 59_000), true); // the plain episode opens after its grace
  signalsTick(store, t0 + 59_000);
  assert.equal(windowEpisodes(s, "cumulative").length, 0);
  signalsTick(store, t0 + 61_000);
  assert.equal(windowEpisodes(s, "cumulative").length, 1, "an open leave past 60 s counts");
  signalsTick(store, t0 + 62_000);
  assert.equal(windowEpisodes(s, "cumulative").length, 1, "raised once");
  // Not while the exam is paused.
  const other = examFixture();
  other.s.desired = "PAUSED";
  noteExamWindowSignal(other.store, other.s.id, "hidden", t0);
  signalsTick(other.store, t0 + 120_000);
  assert.equal(windowEpisodes(other.s).length, 0);
});

test("#133 window focus: focus_lost / focus_returned are signals treated like the page being hidden", () => {
  assert.ok(EXAM_WINDOW_SIGNALS.includes("focus_lost") && EXAM_WINDOW_SIGNALS.includes("focus_returned"));
  const { store, s } = examFixture();
  const t0 = Date.now() - 10 * 60_000;
  noteExamWindowSignal(store, s.id, "focus_lost", t0);
  // #139 J7-2: a focus-only leave also waits for a return the page may still hold.
  signalsTick(store, t0 + SIGNAL_TIMING.windowGraceMs + 1);
  assert.equal(windowEpisodes(s).length, 0, "the page may still hold its return");
  signalsTick(store, t0 + SIGNAL_TIMING.windowGraceMs + SIGNAL_TIMING.focusReturnWaitMs + 1);
  const open = windowEpisodes(s);
  assert.equal(open.length, 1, "another window in front for longer than the grace period opens an episode");
  assert.deepEqual(open[0].details?.how, ["focus_lost"]);
  // Hidden while unfocused, then visible again: still away until focus returns.
  noteExamWindowSignal(store, s.id, "hidden", t0 + 7_000);
  noteExamWindowSignal(store, s.id, "visible", t0 + 8_000);
  assert.ok(s.signals?.conditions.EXAM_WINDOW_LEFT && s.signals.conditions.EXAM_WINDOW_LEFT.clearedAt === undefined);
  noteExamWindowSignal(store, s.id, "focus_returned", t0 + 9_000);
  assert.equal(s.signals?.conditions.EXAM_WINDOW_LEFT?.clearedAt, t0 + 9_000);
  assert.deepEqual(s.signals?.window?.leaves?.map((l) => [l.from, l.to]), [[t0, t0 + 9_000]], "one period away");
  signalsTick(store, t0 + 30_000); // the episode ends after its close delay
  // Back within the grace period: a brief instant, like hidden.
  noteExamWindowSignal(store, s.id, "focus_lost", t0 + 60_000);
  noteExamWindowSignal(store, s.id, "focus_returned", t0 + 62_000);
  assert.equal(windowEpisodes(s, "brief").length, 1);
});
