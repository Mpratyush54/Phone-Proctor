import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { findNotice, NOTICE_FILES, noticeFiles, noticeHash, notices, publishedNotices, recordConsent } from "../src/consent.js";
import { ApiError, Store } from "../src/store.js";

/** Consent notices are versioned (#107): v2 states what is recorded; v1 stays as it was. */

/** The v1 texts as they were published (#104): records made under them name these exact hashes. */
const V1_TEXTS: Record<string, string> = {
  "laptop.camera.v1": "e9a0358346effed39ee18c3ab5e4c4a8931296c2baccab62ffc411e94f742d3a",
  "laptop.screen.v1": "7a0d75f4c699b7403807a91963b48a7dd12a6b721c9e12d61be2989ae516dc3e",
  "laptop.microphone.v1": "ef24923fcd215a0fb126ff6cf0818e592205af3ee1f6ebddbfa46be01a781234",
  "phone.snapshot.v1": "f4a915ebcc0acb92f7fde6ccdc47aafffafded93b5d70f1f1cff75ee115b12e4",
  "phone.live_video.v1": "2ce217e9750aa3e6796d0724ad07f0d40925a2ef9697d83f871a0af38f4bf666",
};

function seed() {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "CONSENT", "Consent", { camera: true, microphone: true });
  store.importRoster(ctx, exam.id, [{ student_external_id: "a", display_name: "A" }, { student_external_id: "b", display_name: "B" }]);
  store.openExam(ctx, exam.id);
  const [a, b] = [...store.enrollments.values()].map((enrollment) => store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-" + enrollment.id));
  return { store, a, b };
}

const answer = (id: string, granted = true) => {
  const found = findNotice(id)!;
  return { notice_id: id, notice_sha256: noticeHash(found.notice.text.en), granted };
};

test("notice files: v1 is unchanged, the newest file is published, and an id never changes its text", () => {
  // v5 (the running-app and device audit) is the published file; tests/privacy-123.test.ts pins the v2 texts the same way.
  assert.equal(NOTICE_FILES.length, 5);
  const v1 = noticeFiles()[0];
  assert.equal(v1.version, "v1");
  // Pin: editing v1 in place would orphan the records that name its texts.
  assert.deepEqual(Object.fromEntries(v1.notices.map((n) => [n.id, noticeHash(n.text.en)])), V1_TEXTS);
  assert.ok(readFileSync(NOTICE_FILES[0], "utf8").includes("short clips around a moment the system flags"), "v1 keeps its original wording");
  assert.equal(notices().version, "v5");
  const published = publishedNotices();
  assert.equal(published.version, "v5");
  assert.deepEqual(published.notices.map((n) => n.id), ["laptop.camera.v3", "laptop.screen.v1", "laptop.microphone.v2", "laptop.integrity.v2", "phone.snapshot.v1", "phone.live_video.v3", "phone.sensors.v1"]);
  // Each capability is described by exactly one published notice per device (the phone app picks one per capability).
  const keys = published.notices.flatMap((n) => n.capabilities.map((c) => `${n.device}:${c}`));
  assert.equal(new Set(keys).size, keys.length);
});

test("v2 texts say exactly what is recorded and for how long", () => {
  const text = (id: string) => findNotice(id)!.notice.text.en;
  for (const id of ["laptop.camera.v2", "laptop.microphone.v2", "phone.live_video.v2"]) {
    assert.match(text(id), /starts (at|when) .*flag/, `${id}: clips start at the flag`);
    assert.match(text(id), /Nothing before the flag is recorded|nothing before the flag is recorded/, id);
    assert.match(text(id), /at most 2 minutes/, id);
    assert.match(text(id), /one year after the exam closes/, id);
    assert.match(text(id), /90 days/, id);
    assert.match(text(id), /appeal or a legal reason/, id);
  }
  assert.match(text("laptop.camera.v2"), /still photo/);
  assert.match(text("laptop.camera.v2"), /ID card and face check .* recorded on video/);
  assert.match(text("phone.live_video.v2"), /room scan, desk check, ear check and phone placement/);
  assert.doesNotMatch(text("phone.live_video.v2"), /not recorded or stored/);
  assert.match(text("laptop.microphone.v2"), /^This exam uses your microphone\n\n/);
  assert.match(text("laptop.microphone.v2"), /flags speech/);
  assert.doesNotMatch(text("laptop.microphone.v2"), /around a moment/, "the old, inaccurate wording is gone");
});

test("a replaced notice is refused for new consent but accepted again from a session that already answered it", () => {
  const { store, a, b } = seed();
  // New consent to a replaced text: refused, so the device shows the current notice instead.
  assert.throws(() => recordConsent(store, a.session_id, a.device_credential_id, { consents: [answer("laptop.microphone.v1")] }),
    (error: ApiError) => error.code === "NOTICE_RETIRED" && error.status === 409);
  assert.equal(store.consents.size, 0, "nothing is recorded");
  // A session that consented under v1 before the update (simulated as the record the v1 server stored).
  const [earlier] = recordConsent(store, b.session_id, b.device_credential_id, { consents: [answer("laptop.camera.v3")] });
  const record = store.consents.get(earlier.id) as { noticeId: string; noticeVersion: string; noticeSha256: string };
  Object.assign(record, { noticeId: "laptop.microphone.v1", noticeVersion: "v1", noticeSha256: answer("laptop.microphone.v1").notice_sha256 });
  const repeated = recordConsent(store, b.session_id, b.device_credential_id, { consents: [answer("laptop.microphone.v1", false)] });
  assert.equal(repeated[0].notice_version, "v1", "recorded under the version that holds the text");
  assert.equal(repeated[0].granted, false);
  // That session's earlier answer does not carry over to another session.
  assert.throws(() => recordConsent(store, a.session_id, a.device_credential_id, { consents: [answer("laptop.microphone.v1")] }),
    (error: ApiError) => error.code === "NOTICE_RETIRED");
  // Unchanged notices keep their id and stay current.
  assert.equal(recordConsent(store, a.session_id, a.device_credential_id, { consents: [answer("laptop.screen.v1")] })[0].notice_version, "v5");
  assert.equal(findNotice("laptop.camera.v9"), undefined);
});
