/**
 * Create one load-test exam over the public API and write a fixture file for the generators.
 *
 *   npx tsx provision.ts --api http://127.0.0.1:8080 --gateway ws://127.0.0.1:8081 --n 100 \
 *     [--consoles 5] [--questions 40] [--duration-min 180] [--mic 1] [--phone 1] [--out fixture.json]
 *
 * Needs a non-production control plane with DEV_LOGIN_ENABLED=true and DEV_LOGIN_SECRET (passed as
 * DEV_LOGIN_SECRET here). Every candidate gets a laptop credential and, with --phone 1, a paired
 * phone credential. Candidate access codes are minted later by each simulated candidate (they
 * expire after 30 minutes), using the staff cookie stored in the fixture. Synthetic data only.
 * Each device answers yes to every current consent notice for its kind, as a candidate who agrees
 * would (#123: without a granted record the server refuses media, snapshots, checks and clips).
 */
import { writeFileSync } from "node:fs";
import { args, request, cookieFrom, sleep } from "./lib.js";

const a = args();
const api = a.api || "http://127.0.0.1:8080";
const gateway = a.gateway || "ws://127.0.0.1:8081";
const n = Number(a.n || 10);
const consoles = Number(a.consoles || 3);
const questions = Number(a.questions || 40);
const durationMin = Number(a["duration-min"] || 180);
const mic = a.mic !== "0";
const phone = a.phone !== "0";
const secret = process.env.DEV_LOGIN_SECRET || "loadtest-dev-login-secret";
const out = a.out || "fixture.json";
const run = (a.tag || Date.now().toString(36)).toUpperCase();

async function login() {
  const r = await request(api, "POST", "/api/v1/auth/dev-login", { headers: { "x-dev-login-secret": secret }, body: {} });
  if (r.status !== 200) throw new Error(`dev-login ${r.status} ${JSON.stringify(r.body)}`);
  return { cookie: cookieFrom(r.headers, "pp_session"), csrf: r.body.csrf as string };
}

const staff = await login();
const H = { cookie: staff.cookie, "x-csrf-token": staff.csrf };
async function call(method: string, route: string, body?: unknown, extra: Record<string, string> = {}, tries = 6): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const r = await request(api, method, route, { headers: { ...H, ...extra }, body }).catch((error) => ({ status: 0, body: String(error), headers: {}, ms: 0 }));
    if (r.status >= 200 && r.status < 300) return r.body;
    // The write queue answers 503 when full during a burst: back off and retry.
    if ((r.status === 503 || r.status === 0 || r.status === 429) && attempt < tries) { await sleep(250 * attempt); continue; }
    throw new Error(`${method} ${route} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
}

/** Every current notice for laptops and phones, answered yes (the SHA-256 of the English text shown). */
const published = (await call("GET", "/api/v1/consent/notices")).notices as { id: string; device: string; sha256: Record<string, string> }[];
const consentsFor = (kind: string) => published.filter((n) => n.device === kind)
  .map((n) => ({ notice_id: n.id, notice_sha256: n.sha256.en, granted: true, locale: "en" }));
async function grant(cred: { session_id: string; device_credential_id: string; refresh_token: string }, kind: string) {
  await call("POST", `/api/v1/sessions/${cred.session_id}/consent`, { consents: consentsFor(kind) },
    { authorization: `Bearer ${cred.refresh_token}`, "x-device-credential-id": cred.device_credential_id });
}

const started = Date.now();
const exam = await call("POST", "/api/v1/exams", { code: `LOAD-${run}`, title: `Load test ${run} (synthetic)`,
  policy: { camera: true, screen: true, microphone: mic, phone_evidence: phone, media_transport: "livekit",
    // The secure default requires every pre-exam check (ID, room scan, placement...) before EXAM_START (#118).
    // This harness measures the exam itself; set --prechecks 1 to keep them (candidates then stay READY).
    prechecks: a.prechecks === "1" } });
const paper = Array.from({ length: questions }, (_, i) => i % 4 === 3
  ? { type: "written", prompt: `Synthetic written question ${i + 1}.` }
  : { type: "choice", prompt: `Synthetic choice question ${i + 1}?`, options: ["A", "B", "C", "D"], correct: i % 4 });
await call("PUT", `/api/v1/exams/${exam.id}/assessment`, { durationMinutes: durationMin, instructions: "Synthetic load test.", restrictClipboard: false, questions: paper }, { "if-match": "0" });
for (let i = 0; i < n; i += 500) {
  await call("POST", `/api/v1/exams/${exam.id}/roster`, { rows: Array.from({ length: Math.min(500, n - i) }, (_, k) => ({ student_external_id: `load-${i + k}`, display_name: `Synthetic ${i + k}` })) });
}
await call("POST", `/api/v1/exams/${exam.id}/open`, {});
const enrollments = ((await call("GET", `/api/v1/exams/${exam.id}/enrollments`)).items as { id: string; studentExternalId?: string }[]);
console.error(`exam ${exam.id}: ${enrollments.length} enrollments, provisioning devices...`);

const candidates: any[] = new Array(enrollments.length);
let cursor = 0, done = 0;
async function worker() {
  while (cursor < enrollments.length) {
    const index = cursor++;
    const e = enrollments[index];
    const token = (await call("POST", `/api/v1/enrollments/${e.id}/token`, {})).token;
    const laptop = await call("POST", "/api/v1/enroll", { token, fingerprint: `load-${index}` });
    await grant({ ...laptop, session_id: laptop.session_id }, "laptop");
    let phoneCred: any = null;
    if (phone) {
      const pairing = await call("POST", `/api/v1/sessions/${laptop.session_id}/pairing-token`, {});
      phoneCred = await call("POST", `/api/v1/sessions/${laptop.session_id}/phone-pair`, { token: pairing.token });
      await grant({ session_id: laptop.session_id, device_credential_id: phoneCred.device_credential_id, refresh_token: phoneCred.refresh_token }, "phone");
    }
    candidates[index] = { index, enrollment_id: e.id, session_id: laptop.session_id,
      laptop: { session_id: laptop.session_id, device_credential_id: laptop.device_credential_id, refresh_token: laptop.refresh_token },
      phone: phoneCred && { session_id: laptop.session_id, device_credential_id: phoneCred.device_credential_id, refresh_token: phoneCred.refresh_token } };
    if (++done % 50 === 0) console.error(`  ${done}/${enrollments.length}`);
  }
}
await Promise.all(Array.from({ length: Number(a.concurrency || 8) }, worker));
const consoleSessions = [];
for (let i = 0; i < consoles; i++) consoleSessions.push(await login());
const fixture = { api, gateway, exam_id: exam.id, created_at: new Date().toISOString(), questions, duration_min: durationMin,
  policy: { microphone: mic, phone }, staff, consoles: consoleSessions, candidates };
writeFileSync(out, JSON.stringify(fixture, null, 1));
console.error(`wrote ${out}: ${candidates.length} candidates in ${((Date.now() - started) / 1000).toFixed(1)} s`);
console.log(JSON.stringify({ exam_id: exam.id, candidates: candidates.length, seconds: (Date.now() - started) / 1000 }));
