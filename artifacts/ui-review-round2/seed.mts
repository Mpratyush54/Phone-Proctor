// UI judge round 2: start the real runtime on non-default ports with a fresh DB and seed states through the API.
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";

const OUT = process.env.UIJ_OUT!;
const API = 18831;
const BASE = `http://127.0.0.1:${API}`;
mkdirSync(OUT + "/evidence", { recursive: true });
Object.assign(process.env, {
  NODE_ENV: "development", API_HOST: "127.0.0.1", API_PORT: String(API), GATEWAY_PORT: "18832", WORKER_PORT: "18833",
  DATABASE_URL: "postgres://postgres@127.0.0.1:55494/uij_fix125_a6c8", SESSION_SECRET: "uij-session-secret-0123456789abcdefghijkl",
  TOKEN_PEPPER: "uij-pepper-0123456789abcdefghijklmnopqrstu", ORIGIN_ALLOWLIST: BASE, DEV_LOGIN_ENABLED: "true",
  EVIDENCE_DIR: OUT + "/evidence", LIVEKIT_URL: "ws://127.0.0.1:18880", LIVEKIT_API_KEY: "devkey",
  LIVEKIT_API_SECRET: "secret-uij-livekit-0123456789abcdefghij", LOG_LEVEL: "warn",
});
const { startRuntime } = await import("file:///D:/Phone-Proctor/.claude/worktrees/agent-a6c848ba6db3a3561/server/src/runtime.ts");
const { startAssessmentForSession, accrueClock } = await import("file:///D:/Phone-Proctor/.claude/worktrees/agent-a6c848ba6db3a3561/server/src/assessment.ts");
const { noteIntegrityHint } = await import("file:///D:/Phone-Proctor/.claude/worktrees/agent-a6c848ba6db3a3561/server/src/signals.ts");
const req = createRequire("D:/Phone-Proctor/.claude/worktrees/agent-a6c848ba6db3a3561/server/package.json");
const sharp = req("sharp");

const rt = await startRuntime();
const store = rt.store;

let cookie = ""; let csrf = "";
async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(BASE + url, { method, headers: { "content-type": "application/json", origin: BASE, ...(cookie ? { cookie, "x-csrf-token": csrf } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json: any; try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  if (r.status >= 400) console.error("FAIL", method, url, r.status, text.slice(0, 300));
  return { status: r.status, body: json, headers: r.headers };
}
const login = await call("POST", "/api/v1/auth/dev-login", {});
cookie = login.headers.get("set-cookie")!.split(";")[0]; csrf = login.body.csrf;
await call("POST", "/api/v1/auth/step-up", {});

const PAPER = { durationMinutes: 45, instructions: "Answer all questions. Show your working.", restrictClipboard: true,
  questions: [{ type: "written", prompt: "Explain Newton's second law with an example." }, { type: "written", prompt: "Derive the kinetic energy formula." },
    { type: "written", prompt: "A ball is thrown upward at 12 m/s. How high does it go?" }] };
const NAMES = ["Aarav Sharma", "Bea Lindqvist", "Chidi Okafor", "Dana Weiss", "Emre Yilmaz", "Fatima Zahra", "Gao Lin", "Hana Kobayashi"];

async function makeExam(code: string, title: string, policy: Record<string, unknown>, n: number) {
  const exam = (await call("POST", "/api/v1/exams", { code, title, policy })).body;
  await call("PUT", `/api/v1/exams/${exam.id}/assessment`, PAPER, { "if-match": "0" });
  await call("POST", `/api/v1/exams/${exam.id}/roster`, { rows: NAMES.slice(0, n).map((d, i) => ({ student_external_id: `${code}-${i + 1}`, display_name: d })) });
  await call("POST", `/api/v1/exams/${exam.id}/open`, {});
  const enrollments = (await call("GET", `/api/v1/exams/${exam.id}/enrollments`)).body;
  const items = (enrollments.items ?? enrollments) as any[];
  const cands = [];
  for (const e of items) {
    const token = (await call("POST", `/api/v1/enrollments/${e.id}/token`, {})).body.token;
    const laptop = (await call("POST", "/api/v1/enroll", { token, fingerprint: "fp-" + e.id, kind: "laptop" })).body;
    cands.push({ enrollment: e, laptop, session: store.sessions.get(laptop.session_id) });
  }
  return { exam, cands };
}
function inExam(c: any) {
  const s = c.session; s.connectivity = "online"; s.desired = "IN_EXAM"; s.observed = "IN_EXAM";
  store.agentCapabilities.set(s.id, { allowed: ["camera", "screen", "microphone"], observationMode: "desktop-v1", deviceId: c.laptop.device_credential_id });
  startAssessmentForSession(store, s.id, true);
}
const device = (c: any) => ({ authorization: `Bearer ${c.laptop.refresh_token}`, "x-device-credential-id": c.laptop.device_credential_id });
async function joinCandidate(examId: string, c: any) {
  const code = (await call("POST", `/api/v1/exams/${examId}/candidate-codes`, { enrollmentId: c.enrollment.id })).body.code;
  const saved = cookie; cookie = "";
  const open = await call("POST", `/api/v1/desktop/${c.session.id}/open`, undefined, device(c));
  const proof = open.body?.desktop_proof;
  const joined = await call("POST", "/api/v1/candidate/join", { code }, { "x-exam-desktop": proof });
  cookie = saved;
  return { proof, cookie: joined.headers.get("set-cookie")?.split(";")[0], csrf: joined.body?.csrf, enrollmentId: c.enrollment.id, sessionId: c.session.id };
}

const policy = { camera: true, screen: true, microphone: true, phone_evidence: true, media_transport: "livekit", prechecks: false, max_clock_extension_minutes: 10 };
// Exam A: live, AI worker never polls -> worker-down alarm after 30 s.
const A = await makeExam("PHY-201", "Physics 201 midterm", policy, 8);
for (const c of A.cands.slice(0, 7)) inExam(c);
// Laptop offline for one candidate -> clock hold review after 60 s.
// Worker credential and findings over HTTP.
const cred = (await call("POST", `/api/v1/exams/${A.exam.id}/worker/credential`, {})).body.credential;
const W = { authorization: `Bearer ${cred}` };
const now = Date.now();
const findings: any[] = [];
const types = [["MULTIPLE_FACES", 0, "laptop:camera"], ["PHONE_ON_DESK", 1, "phone:camera"], ["FACE_ABSENT", 2, "laptop:camera"], ["SPEECH_DETECTED", 3, "laptop:microphone"],
  ["SECOND_PERSON", 4, "phone:front"], ["SCREEN_CODE_MISMATCH", 1, "laptop:screen_share"], ["LOOKING_AWAY_PATTERN", 0, "laptop:camera"], ["IDENTITY_MISMATCH", 5, "laptop:camera"]] as const;
let k = 0;
for (const [type, idx, stream] of types) {
  k++;
  const f = { finding_id: `uij-f-${k}-${randomUUID().slice(0, 8)}`, episode_id: `uij-e-${k}-${randomUUID().slice(0, 8)}`, session_id: A.cands[idx].session.id,
    type, phase: "start", confidence: 0.82, started_at: now - 20_000 * k, evidence: [{ track_sid: "TR_x" + k, stream, from: now - 20_000 * k, to: now - 20_000 * k + 5000 }],
    detector: { name: "uij_detector", version: "1.0.0" }, details: type === "MULTIPLE_FACES" ? { faces: 2 } : undefined };
  if (!f.details) delete (f as any).details;
  const r = await call("POST", `/api/v1/exams/${A.exam.id}/worker/findings`, f, W);
  findings.push({ ...f, result: r.body });
}
// Stills for the first three findings.
for (const f of findings.slice(0, 3)) {
  const blob = await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 90, g: 110, b: 130 } } }).jpeg().toBuffer();
  await call("POST", `/api/v1/exams/${A.exam.id}/worker/stills`, { session_id: f.session_id, episode_id: f.episode_id, finding_id: f.finding_id, stream: f.evidence[0].stream,
    track_sid: f.evidence[0].track_sid, captured_at: f.started_at + 1000, content_type: "image/jpeg", data_base64: blob.toString("base64"), sha256: createHash("sha256").update(blob).digest("hex") }, W);
}
// Integrity hints (laptop-derived signal findings) for candidate 6.
const CLEAN = { monitor_count: 1, remote_session: false, remote_tools: [], hypervisor: false, virtual_cameras: [], capture_excluded_windows: [], errors: [] };
store.cursors.set(A.cands[6].session.id, 1);
noteIntegrityHint(store, A.cands[6].session.id, 1, { event_type: "INTEGRITY_HINT", capability: "workspace",
  hints: { ...CLEAN, monitor_count: 2, remote_tools: ["anydesk.exe"], virtual_cameras: ["OBS Virtual Camera"] }, changed: Object.keys(CLEAN) }, Date.now());
// #125 verification: laptop reports in Aarav's timeline (interleaved in time with the flags above).
{
  const sid = A.cands[0].session.id;
  const events = [
    { event_type: "CAMERA_OBSERVATION", face_count: 2, observed_at: (now - 15_000) / 1000, method: "haar-face-presence" },
    { event_type: "INTEGRITY_HINT", capability: "workspace", hints: CLEAN, changed: [], observed_at: (now - 90_000) / 1000 },
    { event_type: "OBSERVATION_UNAVAILABLE", capability: "camera", reason: "camera_start_failed", observed_at: (now - 50_000) / 1000 },
  ];
  events.forEach((payload, i) => { try { store.ingestEvent(sid, i + 1, `uij-b-${i}`, createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload); } catch (e) { console.error("ingest", String(e)); } });
}

// #125 verification: clock-hold review items (the seeded laptops have no running attempt to hold).
{
  const { raiseReviewItem } = await import("file:///D:/Phone-Proctor/.claude/worktrees/agent-a6c848ba6db3a3561/server/src/triage.ts");
  const chidi = A.cands[2].session; chidi.desired = "PAUSED"; chidi.observed = "PAUSED";
  raiseReviewItem(store, chidi, "CLOCK_HOLD_REVIEW", "Paused past the 10-minute time-back limit: the paper stays locked and no more time is added back. Resume or end the exam",
    "high", Date.now(), { pausedSince: Date.now() - 11 * 60_000, capMs: 10 * 60_000 });
  raiseReviewItem(store, A.cands[5].session, "CLOCK_HOLD_REVIEW", "Laptop offline with no wider outage: the time is added back only if you approve it",
    "medium", Date.now(), { offlineMs: 75_000 });
}
// Candidate page sessions: A1 (active), A3 (to be removed), A4 (finalizing)
const candA0 = await joinCandidate(A.exam.id, A.cands[0]);
const candA3 = await joinCandidate(A.exam.id, A.cands[3]);
const candA4 = await joinCandidate(A.exam.id, A.cands[4]);
// Offline laptop for cand 5 (clock hold opens, review after 60s).
A.cands[5].session.connectivity = "offline";

// Exam B: submitted results to test reopen.
const B = await makeExam("CHM-110", "Chemistry 110 quiz", { camera: true, screen: true, microphone: true, prechecks: false }, 3);
const candB = [];
for (const c of B.cands) { inExam(c); candB.push(await joinCandidate(B.exam.id, c)); }
for (const cb of candB) {
  const view = await call("GET", "/api/v1/candidate/assessment", undefined, { cookie: cb.cookie!, "x-exam-desktop": cb.proof, "x-candidate-csrf": cb.csrf });
  const saved = cookie; cookie = "";
  await call("PATCH", "/api/v1/candidate/answer", { number: 0, version: view.body?.version, value: "F = ma: force equals mass times acceleration." }, { cookie: cb.cookie!, "x-exam-desktop": cb.proof, "x-candidate-csrf": cb.csrf });
  await call("POST", "/api/v1/candidate/submit", {}, { cookie: cb.cookie!, "x-exam-desktop": cb.proof, "x-candidate-csrf": cb.csrf });
  cookie = saved;
}
// Exam C: draft, empty.
await call("POST", "/api/v1/exams", { code: "BIO-090", title: "Biology placement (draft)", policy: { camera: true, screen: true } });

const state = { base: BASE, examA: A.exam.id, examB: B.exam.id, sessionsA: A.cands.map((c: any) => c.session.id), candA0, candA3, candA4, candB };
writeFileSync(OUT + "/state.json", JSON.stringify(state, null, 2));
console.log("SEEDED", JSON.stringify(state).slice(0, 200));

// Control channel over HTTP on 18739.
const http = await import("node:http");
http.createServer(async (rq, rs) => {
  const line = (rq.url || "/").slice(1);
  try {
    if (line === "kick") { const r = await call("POST", `/api/v1/sessions/${candA3.sessionId}/commands`, { type: "KICK", idempotency_key: "kick-uij-1", body: {} }); rs.end(JSON.stringify(r.body)); return; }
    if (line === "pause") { const s = A.cands[2].session; s.desired = "PAUSED"; s.observed = "PAUSED"; }
    if (line === "pastcap") {
      // Backdate the staff pause past the 10-minute time-back limit so the cap item is raised.
      const s = A.cands[2].session; const attempt = store.examAttempts.get(s.enrollmentId);
      if (attempt && !attempt.hold) accrueClock(store, attempt, Date.now());
      if (attempt?.hold) attempt.hold.since -= 11 * 60_000;
      rs.end(JSON.stringify({ attempt: !!attempt, hold: attempt?.hold ?? null, keys: [...store.examAttempts.keys()].length })); return;
    }
    if (line === "finalizing") { const s = store.sessions.get(candA4.sessionId); s.desired = "ENDED"; s.observed = "ENDED"; }
    if (line === "queue") { rs.end(JSON.stringify([...store.triageItems.values()].map((i: any) => ({ kind: i.kind, types: i.types, reason: i.reason, status: i.status })))); return; }
    if (line === "stop") { rs.end("bye"); await rt.close(); process.exit(0); }
    rs.end("OK " + line);
  } catch (e) { rs.end("ERR " + String(e)); }
}).listen(18839, "127.0.0.1");
