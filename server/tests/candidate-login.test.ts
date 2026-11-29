import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { Request } from "express";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LiveDesk } from "../src/live-desk.js";
import { Store } from "../src/store.js";
import { admitMutation } from "../src/admission.js";
import { eraseCandidate } from "../src/privacy.js";
import {
  credentialKey, formatPassword, generatePassword, hashPassword, normalizePassword, normalizeUserId, PASSWORD_ALPHABET,
  SIGN_IN_FAILED, signInThrottle, verifyPassword,
} from "../src/candidate-login.js";

const PAPER = { version: 1, durationMinutes: 30, instructions: "", restrictClipboard: false, questions: [{ type: "written" as const, prompt: "Explain." }] };

/** An organisation with an open exam (question paper saved) and a roster, served on a random port. */
async function fixture(rows = [{ student_external_id: "S1001", display_name: "Ada" }], opts: { paper?: boolean; open?: boolean } = {}) {
  const store = new Store("candidate-login-test");
  const { orgId, userId } = store.seedDev();
  const staff = store.createStaffSession(orgId, userId);
  const ctx = store.lookupStaff(staff.raw)!;
  const exam = store.createExam(ctx, "LOGIN" + store.exams.size, "Sign-in exam", { camera: true });
  if (opts.paper !== false) store.assessments.set(exam.id, PAPER);
  store.importRoster(ctx, exam.id, rows);
  if (opts.open !== false) store.openExam(ctx, exam.id);
  const live = new LiveDesk(store);
  const server = createApp(loadConfig({ NODE_ENV: "test" }), store, live).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const staffHeaders = { cookie: `pp_session=${staff.raw}`, "x-csrf-token": staff.csrf, "content-type": "application/json" };
  const json = async (response: Response) => { const text = await response.text(); return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers }; };
  const post = async (path: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    json(await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) }));
  const generate = (examId = exam.id, body: unknown = {}) => post(`/exams/${examId}/candidate-credentials`, body, staffHeaders);
  const reset = (enrollmentId: string, examId = exam.id) => post(`/exams/${examId}/candidate-credentials/${enrollmentId}/reset`, {}, staffHeaders);
  const signIn = (body: Record<string, unknown>) => post("/candidate/sign-in", { fingerprint: "test-laptop", ...body });
  const deviceHeaders = (c: { device_credential_id: string; refresh_token: string }) => ({
    authorization: `Bearer ${c.refresh_token}`, "x-device-credential-id": c.device_credential_id, "content-type": "application/json" });
  const proofFor = async (c: { session_id: string; device_credential_id: string; refresh_token: string }) => {
    const opened = await post(`/desktop/${c.session_id}/open`, {}, deviceHeaders(c));
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    return opened.body.desktop_proof as string;
  };
  const handoff = (c: { session_id: string; device_credential_id: string; refresh_token: string }) =>
    post(`/desktop/${c.session_id}/candidate-handoff`, {}, deviceHeaders(c));
  const join = (proof: string, body: unknown) => fetch(`${base}/candidate/join`, { method: "POST",
    headers: { "x-exam-desktop": proof, "content-type": "application/json" }, body: JSON.stringify(body) });
  const close = async () => {
    live.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { store, orgId, userId, ctx, exam, base, staffHeaders, generate, reset, signIn, proofFor, handoff, join, post, json, close,
    enrollment: (externalId: string) => [...store.enrollments.values()].find((e) => e.examId === exam.id && e.studentExternalId === externalId)! };
}

test("passwords are 8 Crockford base32 characters, shown grouped, read case-insensitively without spaces or dashes", () => {
  assert.equal(PASSWORD_ALPHABET, "0123456789ABCDEFGHJKMNPQRSTVWXYZ");
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const password = generatePassword();
    assert.match(password, /^[0-9A-HJKMNP-TV-Z]{8}$/);
    seen.add(password);
  }
  assert.equal(seen.size, 500, "random");
  assert.equal(formatPassword("K7QM3XHP"), "K7QM-3XHP");
  for (const typed of ["K7QM-3XHP", "k7qm 3xhp", " k7QM3xhP ", "K7-QM-3X-HP"]) assert.equal(normalizePassword(typed), "K7QM3XHP", typed);
  // Crockford reading: O is zero, I and L are one.
  assert.equal(normalizePassword("o1il-0000"), "0111" + "0000");
  for (const bad of ["K7QM3XH", "K7QM3XHPP", "K7QM3XHU", "", 12345678, null, "K7QM3XH!"]) assert.equal(normalizePassword(bad), undefined, String(bad));
  assert.equal(normalizeUserId("  S1001 "), "s1001");
  assert.equal(normalizeUserId(""), undefined);
  assert.equal(normalizeUserId("a\u0000b"), undefined);
  assert.equal(normalizeUserId("x".repeat(201)), undefined);
});

test("password hashes are salted scrypt and only the exact password verifies", async () => {
  const one = await hashPassword("K7QM3XHP");
  const two = await hashPassword("K7QM3XHP");
  assert.match(one, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  assert.notEqual(one, two, "a fresh salt per credential");
  assert.equal(await verifyPassword("K7QM3XHP", one), true);
  assert.equal(await verifyPassword("K7QM3XHP", two), true);
  assert.equal(await verifyPassword("K7QM3XHQ", one), false);
  assert.equal(await verifyPassword("", one), false);
  assert.equal(await verifyPassword("K7QM3XHP", "scrypt$16384$8$1$AAAA$BBBB"), false, "a malformed record never verifies");
  assert.equal(await verifyPassword("K7QM3XHP", one.slice(0, -1) + (one.endsWith("A") ? "B" : "A")), false);
});

test("staff generate credentials once per candidate, see them only in that response, and the audit never holds a password", async () => {
  const f = await fixture([{ student_external_id: "S1001", display_name: "Ada" }, { student_external_id: "S1002", display_name: "Grace" }]);
  try {
    const first = await f.generate();
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.exam.title, "Sign-in exam");
    assert.equal(first.body.items.length, 2);
    for (const item of first.body.items) {
      assert.match(item.password, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      assert.ok(["S1001", "S1002"].includes(item.user_id));
    }
    // Generation skips candidates who already have one: passwords are never shown again.
    const again = await f.generate();
    assert.equal(again.status, 201);
    assert.equal(again.body.items.length, 0);
    assert.deepEqual(again.body.skipped.map((s: { reason: string }) => s.reason), ["has_credential", "has_credential"]);
    const roster = await f.json(await fetch(`${f.base}/exams/${f.exam.id}/enrollments`, { headers: f.staffHeaders }));
    assert.equal(roster.status, 200);
    for (const row of roster.body.items) {
      assert.equal(row.sign_in.issued, true);
      assert.equal(row.sign_in.locked_until, null);
    }
    const passwords = first.body.items.flatMap((item: { password: string }) => [item.password, item.password.replace("-", "")]);
    const stored = JSON.stringify([...f.store.candidateCredentials.values()]) + JSON.stringify(f.store.audit) + JSON.stringify(roster.body);
    for (const password of passwords) assert.ok(!stored.includes(password), "the password is stored nowhere in plain text");
    const audit = f.store.audit.filter((row) => row.action === "candidate_credential.generated");
    assert.equal(audit.length, 1);
    assert.deepEqual((audit[0].payload as { count: number }).count, 2);
    // A candidate in two exams of one organisation has one credential.
    const second = f.store.createExam(f.ctx, "LOGIN-B", "Second exam", { camera: true });
    f.store.importRoster(f.ctx, second.id, [{ student_external_id: "s1001", display_name: "Ada" }]);
    const other = await f.generate(second.id);
    assert.equal(other.body.items.length, 0, "same User ID (case-insensitive) in the same organisation");
    assert.equal(f.store.candidateCredentials.size, 2);
    // Only roster managers generate.
    const anonymous = await f.post(`/exams/${f.exam.id}/candidate-credentials`, {});
    assert.equal(anonymous.status, 401);
  } finally { await f.close(); }
});

test("sign-in enrolls the laptop and a one-time handoff authorises the exam page bound to that laptop", async () => {
  const f = await fixture();
  try {
    const { items: [issued] } = (await f.generate()).body;
    const enrollment = f.enrollment("S1001");
    const signed = await f.signIn({ user_id: " s1001 ", password: issued.password.toLowerCase().replace("-", " ") });
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    assert.equal(signed.body.exam.id, f.exam.id);
    assert.equal(signed.body.reused, false);
    const session = f.store.sessions.get(signed.body.session_id)!;
    assert.equal(session.enrollmentId, enrollment.id);
    const device = f.store.devices.get(signed.body.device_credential_id)!;
    assert.equal(device.kind, "laptop");
    assert.equal(device.signIn, true);
    session.connectivity = "online";
    f.store.agentCapabilities.set(session.id, { allowed: ["camera"], observationMode: "desktop-v1", deviceId: device.id });
    assert.equal(f.store.assessmentReady(session.id), false, "no exam page access yet");

    const proof = await f.proofFor(signed.body);
    const minted = await f.handoff(signed.body);
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    assert.match(minted.body.handoff, /^[a-f0-9]{64}$/);
    assert.ok(Date.parse(minted.body.expires_at) - Date.now() <= 60_000);
    const joined = await f.join(proof, { handoff: minted.body.handoff });
    assert.equal(joined.status, 200);
    const cookie = joined.headers.get("set-cookie")!.split(";")[0];
    assert.match(cookie, /^pp_candidate=/);
    assert.ok((await joined.json()).csrf);
    assert.equal(f.store.candidateAccess.get(enrollment.id)?.deviceId, device.id, "browser access is bound to the enrolled laptop");
    assert.equal(f.store.assessmentReady(session.id), true);
    const read = await fetch(`${f.base}/candidate/assessment`, { headers: { "x-exam-desktop": proof, cookie } });
    assert.equal(read.status, 200);
    // One time only.
    assert.equal((await f.join(proof, { handoff: minted.body.handoff })).status, 401);
    assert.equal(f.store.assessmentReady(session.id), true, "a refused replay changes nothing");
  } finally { await f.close(); }
});

test("a handoff expires, works only from the laptop it was issued to, and needs a password sign-in", async () => {
  const f = await fixture([{ student_external_id: "S1001", display_name: "Ada" }, { student_external_id: "S1002", display_name: "Grace" }]);
  try {
    const items = (await f.generate()).body.items as { user_id: string; password: string }[];
    const ada = (await f.signIn({ user_id: "S1001", password: items.find((i) => i.user_id === "S1001")!.password })).body;
    const grace = (await f.signIn({ user_id: "S1002", password: items.find((i) => i.user_id === "S1002")!.password })).body;
    const adaProof = await f.proofFor(ada);
    const graceProof = await f.proofFor(grace);
    // Another candidate's laptop cannot redeem Ada's handoff.
    const adaHandoff = (await f.handoff(ada)).body.handoff;
    assert.equal((await f.join(graceProof, { handoff: adaHandoff })).status, 401);
    // Expired.
    const expiring = (await f.handoff(ada)).body.handoff;
    f.store.candidateAccess.get(f.enrollment("S1001").id)!.handoffExpires = Date.now() - 1;
    assert.equal((await f.join(adaProof, { handoff: expiring })).status, 401);
    // Re-enrolling the laptop (sign-in without the saved credential) revokes the old laptop and its handoffs.
    const fresh = (await f.handoff(ada)).body.handoff;
    const again = (await f.signIn({ user_id: "S1001", password: items.find((i) => i.user_id === "S1001")!.password })).body;
    assert.notEqual(again.device_credential_id, ada.device_credential_id);
    assert.equal(f.store.devices.get(ada.device_credential_id)!.revoked, true);
    assert.equal((await f.join(adaProof, { handoff: fresh })).status, 403, "the old laptop's desktop proof no longer works");
    const newProof = await f.proofFor(again);
    assert.equal((await f.join(newProof, { handoff: fresh })).status, 401, "a handoff for the old laptop is not valid on the new one");
    assert.equal((await f.join(newProof, { handoff: (await f.handoff(again)).body.handoff })).status, 200);

    // A laptop enrolled with a laptop token (no password) cannot mint a handoff: the candidate code stays its way in.
    const legacyEnrollment = f.enrollment("S1002");
    const legacy = f.store.redeemEnrollment(f.store.issueToken(f.ctx, legacyEnrollment.id).token, "fp");
    const refused = await f.handoff(legacy);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "SIGN_IN_REQUIRED");
    void graceProof;
  } finally { await f.close(); }
});

test("signing in again on the same laptop keeps its device credential so the exam binding survives", async () => {
  const f = await fixture();
  try {
    const { items: [issued] } = (await f.generate()).body;
    const first = (await f.signIn({ user_id: "S1001", password: issued.password })).body;
    const saved = { session_id: first.session_id, device_credential_id: first.device_credential_id, refresh_token: first.refresh_token };
    const bogus = { session_id: first.session_id, device_credential_id: first.device_credential_id, refresh_token: "0".repeat(48) };
    const again = await f.signIn({ user_id: "S1001", password: issued.password, devices: [bogus, saved] });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.reused, true);
    assert.equal(again.body.device_credential_id, first.device_credential_id);
    assert.equal(again.body.refresh_token, undefined, "the laptop already holds its secret");
    assert.equal(f.store.devices.get(first.device_credential_id)!.revoked, undefined);
    // A forged credential is not reused: the laptop is enrolled afresh (and the earlier one revoked).
    const forged = await f.signIn({ user_id: "S1001", password: issued.password, devices: [bogus] });
    assert.equal(forged.body.reused, false);
    assert.equal(f.store.devices.get(first.device_credential_id)!.revoked, true);
  } finally { await f.close(); }
});

test("wrong passwords and unknown User IDs get the same generic answer", async () => {
  const f = await fixture();
  try {
    const { items: [issued] } = (await f.generate()).body;
    const wrong = await f.signIn({ user_id: "S1001", password: issued.password === "0000-0000" ? "1111-1111" : "0000-0000" });
    const unknown = await f.signIn({ user_id: "NOBODY", password: issued.password });
    const malformed = await f.signIn({ user_id: "S1001", password: "abc" });
    for (const response of [wrong, unknown, malformed]) {
      assert.equal(response.status, 401);
      assert.deepEqual(response.body, { code: "AUTH_DENIED", error: SIGN_IN_FAILED });
    }
    assert.match(SIGN_IN_FAILED, /User ID or password/);
    assert.equal((await f.signIn({ password: issued.password })).status, 400, "a missing User ID is a form error");
  } finally { await f.close(); }
});

test("failed sign-ins are limited per User ID only: one ID is throttled with a growing delay, the room is not", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ student_external_id: `R${i}`, display_name: `Candidate ${i}` }));
  const f = await fixture(rows);
  try {
    const items = (await f.generate()).body.items as { user_id: string; password: string }[];
    const password = (id: string) => items.find((i) => i.user_id === id)!.password;
    const wrong = (id: string) => password(id) === "0000-0000" ? "1111-1111" : "0000-0000";
    // One shared address: 4 typos for each of 30 candidates (120 failures, more than any per-address cap) ...
    for (const { user_id } of items) for (let n = 0; n < 4; n++) assert.equal((await f.signIn({ user_id, password: wrong(user_id) })).status, 401);
    // ... and still every candidate signs in.
    const signed = await Promise.all(items.map(({ user_id }) => f.signIn({ user_id, password: password(user_id) })));
    assert.deepEqual(signed.map((r) => r.status), items.map(() => 200));
    // A success clears that ID's count: four more typos are still free.
    for (let n = 0; n < 4; n++) assert.equal((await f.signIn({ user_id: "R0", password: wrong("R0") })).status, 401);

    // One User ID: after 5 failures it waits, even with the right password; others are unaffected.
    for (let n = 0; n < 5; n++) assert.equal((await f.signIn({ user_id: "R1", password: wrong("R1") })).status, 401);
    const limited = await f.signIn({ user_id: "R1", password: password("R1") });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "QUOTA");
    const firstWait = Number(limited.headers.get("retry-after"));
    assert.ok(firstWait >= 1 && firstWait <= 30, String(firstWait));
    assert.equal((await f.signIn({ user_id: "R2", password: password("R2") })).status, 200);
    // Unknown IDs are throttled the same way, so a lockout reveals nothing.
    for (let n = 0; n < 5; n++) await f.signIn({ user_id: "GHOST", password: "0000-0000" });
    assert.equal((await f.signIn({ user_id: "GHOST", password: "0000-0000" })).status, 429);
    // The delay grows after each further failure once it has passed.
    const throttle = signInThrottle(f.store);
    const entry = throttle.entry("r1")!;
    entry.lockedUntil = Date.now() - 1;
    assert.equal((await f.signIn({ user_id: "R1", password: wrong("R1") })).status, 401);
    const secondWait = Number((await f.signIn({ user_id: "R1", password: password("R1") })).headers.get("retry-after"));
    assert.ok(secondWait > 30 && secondWait <= 60, String(secondWait));
    // After the delay, the correct password works.
    throttle.entry("r1")!.lockedUntil = Date.now() - 1;
    assert.equal((await f.signIn({ user_id: "R1", password: password("R1") })).status, 200);
    assert.equal(throttle.entry("r1"), undefined, "a success forgets the failures");
  } finally { await f.close(); }
});

test("staff see a lockout on the roster and a password reset clears it; the old password stops working", async () => {
  const f = await fixture();
  try {
    const { items: [issued] } = (await f.generate()).body;
    const enrollment = f.enrollment("S1001");
    for (let n = 0; n < 5; n++) await f.signIn({ user_id: "S1001", password: "0000-0000" === issued.password ? "1111-1111" : "0000-0000" });
    const roster = async () => (await f.json(await fetch(`${f.base}/exams/${f.exam.id}/enrollments`, { headers: f.staffHeaders }))).body.items[0];
    assert.ok((await roster()).sign_in.locked_until, "the roster shows the lockout");
    const reset = await f.reset(enrollment.id);
    assert.equal(reset.status, 201, JSON.stringify(reset.body));
    assert.match(reset.body.password, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.equal(reset.body.user_id, "S1001");
    assert.equal((await roster()).sign_in.locked_until, null);
    assert.equal((await f.signIn({ user_id: "S1001", password: issued.password })).status, issued.password === reset.body.password ? 200 : 401);
    assert.equal((await f.signIn({ user_id: "S1001", password: reset.body.password })).status, 200);
    const audit = f.store.audit.filter((row) => row.action === "candidate_credential.reset");
    assert.equal(audit.length, 1);
    assert.ok(!JSON.stringify(audit).includes(reset.body.password.replace("-", "")));
    assert.equal((audit[0].payload as { lockout_cleared: boolean }).lockout_cleared, true);
  } finally { await f.close(); }
});

test("a candidate with several open exams chooses one; with none open they are told so", async () => {
  const f = await fixture();
  try {
    const { items: [issued] } = (await f.generate()).body;
    const second = f.store.createExam(f.ctx, "LOGIN-2", "Second paper", { camera: true });
    f.store.importRoster(f.ctx, second.id, [{ student_external_id: "S1001", display_name: "Ada" }]);
    // A draft exam is not offered.
    assert.equal((await f.signIn({ user_id: "S1001", password: issued.password })).body.exam.id, f.exam.id);
    f.store.openExam(f.ctx, second.id);
    const choice = await f.signIn({ user_id: "S1001", password: issued.password });
    assert.equal(choice.status, 200);
    assert.deepEqual(choice.body.choose_exam.map((e: { exam_id: string }) => e.exam_id).sort(), [f.exam.id, second.id].sort());
    assert.equal(choice.body.session_id, undefined, "nothing is enrolled until the candidate chooses");
    const chosen = await f.signIn({ user_id: "S1001", password: issued.password, exam_id: second.id });
    assert.equal(chosen.body.exam.id, second.id);
    assert.equal(f.store.sessions.get(chosen.body.session_id)!.examId, second.id);
    const elsewhere = await f.signIn({ user_id: "S1001", password: issued.password, exam_id: "00000000-0000-4000-8000-000000000000" });
    assert.equal(elsewhere.status, 409);
    f.store.exams.get(f.exam.id)!.status = "CLOSED";
    f.store.exams.get(second.id)!.status = "CLOSED";
    const none = await f.signIn({ user_id: "S1001", password: issued.password });
    assert.equal(none.status, 409);
    assert.equal(none.body.code, "NO_OPEN_EXAM");
  } finally { await f.close(); }
});

test("credentials are erased with the candidate and an erased candidate cannot sign in or be issued one", async () => {
  const f = await fixture();
  try {
    const { items: [issued] } = (await f.generate()).body;
    const enrollment = f.enrollment("S1001");
    assert.ok(f.store.candidateCredentials.has(credentialKey(f.orgId, "s1001")));
    for (let n = 0; n < 2; n++) await f.signIn({ user_id: "S1001", password: "0000-0000" === issued.password ? "1111-1111" : "0000-0000" });
    const result = await eraseCandidate(f.store, f.ctx, enrollment, { enrollmentId: enrollment.id, orgId: f.orgId, actorId: f.userId, expires: Date.now() + 60_000, reason: "verified_request" });
    assert.equal(result.counts.sign_in_credentials, 1);
    assert.equal(f.store.candidateCredentials.size, 0);
    assert.equal(signInThrottle(f.store).entry("s1001"), undefined, "the failure record goes too");
    const signed = await f.signIn({ user_id: "S1001", password: issued.password });
    assert.equal(signed.status, 401);
    const reset = await f.reset(enrollment.id);
    assert.equal(reset.status, 409);
    assert.equal(reset.body.code, "ENROLLMENT_ERASED");
    const bulk = await f.generate();
    assert.deepEqual(bulk.body.skipped, [{ enrollment_id: enrollment.id, reason: "erased" }]);
  } finally { await f.close(); }
});

test("a password reset between the password check and the write wins: the sign-in is refused", async () => {
  const f = await fixture();
  try {
    const { items: [issued] } = (await f.generate()).body;
    const row = f.store.candidateCredentials.get(credentialKey(f.orgId, "s1001"))!;
    const verifiedHash = row.hash;
    // The check before the queue reads the hash it verifies (twice: to verify and to remember it); the
    // write then sees a reset that landed in between.
    let reads = 0;
    Object.defineProperty(row, "hash", { configurable: true, enumerable: true, get: () => (++reads <= 2 ? verifiedHash : "scrypt$reset-in-between") });
    const raced = await f.signIn({ user_id: "S1001", password: issued.password });
    assert.ok(reads >= 3, "the write re-read the credential");
    assert.equal(raced.status, 401);
    assert.deepEqual(raced.body, { code: "AUTH_DENIED", error: SIGN_IN_FAILED });
    assert.equal([...f.store.sessions.values()].length, 0, "nothing was enrolled");
  } finally { await f.close(); }
});

test("the write queue admits a sign-in only after the password was verified outside it", () => {
  const store = new Store("admission-test");
  const admit = admitMutation(store);
  const request = (extra: Record<string, unknown> = {}) => ({ path: "/api/v1/candidate/sign-in", method: "POST", headers: {}, body: { user_id: "S1", password: "K7QM3XHP" },
    socket: { remoteAddress: "10.0.0.1" }, get: () => undefined, ...extra }) as unknown as Request;
  assert.deepEqual(admit(request()), { status: 401, code: "AUTH_DENIED", error: SIGN_IN_FAILED });
  assert.deepEqual(admit(request({ candidateSignIn: { userKey: "s1", verified: [] } })), { lane: "credential" });
  // Minting a handoff needs the laptop's device credential.
  const mint = { path: "/api/v1/desktop/00000000-0000-4000-8000-000000000001/candidate-handoff", method: "POST", headers: { authorization: "Bearer x" },
    body: {}, socket: {}, get: () => undefined } as unknown as Request;
  assert.equal((admit(mint) as { status?: number }).status, 401);
});
