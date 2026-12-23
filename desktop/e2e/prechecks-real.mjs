#!/usr/bin/env node
/**
 * Real-device run of the laptop pre-exam checks (id_face, gaze_calibration, voice_sample) on Windows:
 * the real webcam and microphone, a local control plane, LiveKit and the AI worker.
 *
 *   node desktop/e2e/prechecks-real.mjs --app <phone-proctor-exam.exe (e2e build)> --native-driver <msedgedriver.exe>
 *        --pg-bin <PostgreSQL bin dir> --livekit <livekit-server.exe> --python <python with ai_worker deps>
 *        --models <dir with the worker's ONNX models> --shots <dir> [--speak]
 *
 * Starts a throwaway PostgreSQL cluster, the server from this checkout, livekit-server and the AI
 * worker; creates an exam whose policy requires the three laptop steps (plus room_scan, to show a
 * phone step on the screen); starts the app (WebDriver attaches to it); signs in, consents, allows
 * the microphone (the native question, through UI Automation, no keystrokes); does each laptop step
 * through the app's checks screen and waits for the worker's verdict on each one. With --speak the
 * sentence of the voice sample is read aloud through the speakers (Windows speech) so the laptop
 * microphone hears speech. Then staff approve what needs a person (id_face never passes on its own;
 * room_scan has no phone here), the exam window must open and EXAM_START must be accepted, and
 * everything is stopped: app, worker, LiveKit, server, database. Results go to <shots>/results.json.
 * Bounded: about 3 to 5 minutes; every process it starts is stopped on exit, also on failure.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, copyFileSync, rmSync, mkdtempSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith("--") ? [...acc, [v.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "1" : all[i + 1]]] : acc), []));
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = resolve(args.shots ?? "prechecks-shots");
const API_PORT = 18280, GATEWAY_PORT = 18281, WORKER_PORT = 18282, PG_PORT = 55497, LK_PORT = 7980, DRIVER_PORT = 4445, DEBUG_PORT = 9232;
const API = `http://127.0.0.1:${API_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secret = (n = 24) => randomBytes(n).toString("hex");
mkdirSync(SHOTS, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "pp-prechecks-"));
const children = [];
const results = { started_at: new Date().toISOString(), checks: [], steps: {} };

function check(name, ok, detail = "") {
  results.checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
  if (!ok) throw new Error(`check failed: ${name} ${detail}`);
}
async function until(what, fn, timeoutMs = 60_000, every = 500) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}
function start(name, cmd, argv, opts = {}) {
  const child = spawn(cmd, argv, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts });
  const log = join(work, `${name}.log`);
  const chunks = [];
  child.stdout?.on("data", (d) => chunks.push(d));
  child.stderr?.on("data", (d) => chunks.push(d));
  child.on("exit", () => { try { writeFileSync(log, Buffer.concat(chunks)); } catch { /* temp dir gone */ } });
  children.push({ name, child, chunks });
  return child;
}
function stopAll() {
  for (const { name, child, chunks } of children.reverse()) {
    if (child.exitCode === null) { try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ } }
    try { writeFileSync(join(SHOTS, `${name}.log`), Buffer.concat(chunks).toString("utf8").slice(-200_000)); } catch { /* ignore */ }
  }
  children.length = 0;
}

// --- server API ---------------------------------------------------------------------------------
let cookie = "", csrf = "";
async function api(method, path, body, headers = {}) {
  const res = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
async function staff(method, path, body, headers) {
  const r = await api(method, path, body, headers);
  if (r.status >= 400) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

// --- WebDriver (attached to the app's WebView2) --------------------------------------------------
let session;
async function wd(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${DRIVER_PORT}${path.startsWith("/session") || path === "/status" ? path : `/session/${session}${path}`}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (res.status >= 400) throw new Error(`webdriver ${method} ${path}: ${res.status} ${JSON.stringify(json.value ?? json).slice(0, 300)}`);
  return json.value;
}
async function find(xpath, timeoutMs = 30_000) {
  return until(`element ${xpath}`, async () => {
    const found = await wd("POST", "/element", { using: "xpath", value: xpath });
    return found && typeof found === "object" ? Object.values(found)[0] : undefined;
  }, timeoutMs);
}
async function click(xpath, timeoutMs) { await wd("POST", `/element/${await find(xpath, timeoutMs)}/click`, {}); }
async function type(xpath, text) { await wd("POST", `/element/${await find(xpath)}/value`, { text }); }
async function shot(name) {
  const png = await wd("GET", "/screenshot");
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(png, "base64"));
  console.log(`  screenshot ${name}.png`);
}
const js = (script, ...a) => wd("POST", "/execute/sync", { script, args: a });

/** The native microphone question (tauri dialog): press its "Allow the microphone" button through UI Automation. */
function allowMicrophone() {
  const ps = `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes;
$root=[Windows.Automation.AutomationElement]::RootElement;
$cond=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty,'Allow the microphone');
$b=$root.FindFirst([Windows.Automation.TreeScope]::Descendants,$cond);
if($b){$b.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke();'pressed'}else{'none'}`;
  try { return execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim(); } catch { return "error"; }
}
function speak(text) {
  const ps = `Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate=-1; $s.Volume=80; $s.Speak('${text.replace(/'/g, "''")}'); $s.Speak('${text.replace(/'/g, "''")}')`;
  return start("speech", "powershell", ["-NoProfile", "-Command", ps]);
}

async function checkState(examId, sessionId, step) {
  const page = await staff("GET", `/api/v1/exams/${examId}/checks?session_id=${sessionId}`);
  return (page.items?.[0]?.steps ?? []).find((s) => s.step === step);
}
async function verdict(examId, sessionId, step) {
  // The worker answers a few seconds after the window closes (SETTLE + its 2 s poll); 150 s at most (its timeout is 120 s).
  const row = await until(`${step} verdict`, async () => {
    const r = await checkState(examId, sessionId, step);
    return r && ["passed", "needs_review", "failed"].includes(r.state) ? r : undefined;
  }, 150_000, 1500);
  results.steps[step] = { state: row.state, reasons: row.reasons, decided_via: row.decided_via, window_ms: row.ended_at && row.started_at ? row.ended_at - row.started_at : null };
  console.log(`  ${step}: ${row.state} via ${row.decided_via} [${(row.reasons ?? []).join(", ")}]`);
  return row;
}
async function backToList() { await find("//h1[normalize-space()='Before your exam']", 60_000); }

async function main() {
  // 1. PostgreSQL (throwaway cluster), LiveKit, server.
  const pg = join(work, "pg");
  execFileSync(join(args["pg-bin"], "initdb.exe"), ["-D", pg, "-U", "postgres", "-A", "trust", "-E", "UTF8"], { stdio: "ignore" });
  execFileSync(join(args["pg-bin"], "pg_ctl.exe"), ["-D", pg, "-o", `-p ${PG_PORT} -c listen_addresses=127.0.0.1`, "-l", join(work, "pg.log"), "-w", "start"], { stdio: "ignore" });
  execFileSync(join(args["pg-bin"], "createdb.exe"), ["-h", "127.0.0.1", "-p", String(PG_PORT), "-U", "postgres", "proctor"], { stdio: "ignore" });
  const lkKey = "prechecks", lkSecret = secret();
  const lkConfig = join(work, "livekit.yaml");
  writeFileSync(lkConfig, `port: ${LK_PORT}\nbind_addresses: ["127.0.0.1"]\nrtc:\n  tcp_port: ${LK_PORT + 1}\n  udp_port: ${LK_PORT + 2}\n  use_external_ip: false\n  node_ip: 127.0.0.1\nkeys:\n  ${lkKey}: ${lkSecret}\nwebhook:\n  api_key: ${lkKey}\n  urls: ["${API}/api/v1/media/livekit-webhook"]\n`);
  start("livekit", args.livekit, ["--bind", "127.0.0.1", "--config", lkConfig]);
  const devSecret = secret(), workerToken = secret(24);
  const env = { ...process.env, DATABASE_URL: `postgres://postgres@127.0.0.1:${PG_PORT}/proctor`, API_PORT: String(API_PORT), GATEWAY_PORT: String(GATEWAY_PORT), WORKER_PORT: String(WORKER_PORT),
    NODE_ENV: "development", DEV_LOGIN_ENABLED: "true", DEV_LOGIN_SECRET: devSecret, LIVEKIT_URL: `ws://127.0.0.1:${LK_PORT}`, LIVEKIT_API_KEY: lkKey, LIVEKIT_API_SECRET: lkSecret,
    ORIGIN_ALLOWLIST: API, TOKEN_PEPPER: secret(), SESSION_SECRET: secret(), WORKER_SERVICE_TOKEN: workerToken, EVIDENCE_DIR: join(work, "evidence") };
  start("server", process.execPath, ["--import", "tsx", "src/runtime.ts"], { cwd: join(REPO, "server"), env });
  await until("server ready", async () => (await fetch(`${API}/health/ready`)).ok, 120_000, 1000);
  check("local control plane, PostgreSQL and LiveKit started", true, API);

  // 2. Staff: an exam that requires the laptop checks (LiveKit, microphone; no phone in this run).
  const login = await api("POST", "/api/v1/auth/dev-login", {}, { "x-dev-login-secret": devSecret });
  cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  csrf = login.json.csrf;
  const exam = await staff("POST", "/api/v1/exams", { code: "PRECHK-" + Date.now().toString(36).toUpperCase(), title: "Laptop checks (real device)", policy: {
    camera: true, screen: true, microphone: true, phone_evidence: false, media_transport: "livekit", audio_beacon: false, lockdown: false, network_lock_required: false,
    prechecks: { required: ["id_face", "gaze_calibration", "voice_sample", "room_scan"] } } });
  const examId = exam.id ?? exam.exam?.id;
  await staff("PUT", `/api/v1/exams/${examId}/assessment`, { schemaVersion: 2, durationMinutes: 30, instructions: "Checks run.", restrictClipboard: false, sections: [{ id: "A", title: "One", questions: [
    { id: "mcq1", type: "mcq", prompt: "Which of these is a prime number?", options: ["21", "23", "25", "27"], correct: [1], multiple: false, points: 2 }] }] }, { "if-match": "0" }).catch((e) => console.log(`  paper: ${e.message}`));
  await staff("POST", `/api/v1/exams/${examId}/roster`, { rows: [{ student_external_id: "PRE-001", display_name: "Checks Candidate" }] });
  await staff("POST", `/api/v1/exams/${examId}/open`, {});
  const candidate = (await staff("POST", `/api/v1/exams/${examId}/candidate-credentials`, {})).items[0];
  check("exam requires id_face, gaze_calibration, voice_sample (+ room_scan shown as a phone step)", !!candidate?.password, examId);

  // 3. AI worker for this exam.
  start("worker", args.python, ["-m", "ai_worker", "--exam", examId, "--api", API], { cwd: REPO,
    env: { ...process.env, WORKER_SERVICE_TOKEN: workerToken, AI_WORKER_MODEL_DIR: args.models, AI_WORKER_OUTBOX: "off", AI_WORKER_LOG_LEVEL: "INFO", PYTHONPATH: REPO } });

  // 4. The app (real webcam: no synthetic camera), WebDriver attached.
  const appDir = join(work, "app");
  mkdirSync(appDir);
  const exe = join(appDir, "phone-proctor-exam.exe");
  copyFileSync(args.app, exe);
  writeFileSync(join(appDir, "desktop-deployment.json"), JSON.stringify({ api: API, gateway: `ws://127.0.0.1:${GATEWAY_PORT}/agent`, development: true }));
  const appEnv = { ...process.env, PHONE_PROCTOR_WEBDRIVER: "1", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG_PORT}` };
  delete appEnv.PHONE_PROCTOR_SYNTHETIC_CAMERA;
  start("app", exe, [], { env: appEnv, cwd: appDir, windowsHide: false });
  await until("app debugging port", async () => (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).ok, 90_000, 1000);
  start("msedgedriver", args["native-driver"], [`--port=${DRIVER_PORT}`]);
  await until("WebDriver", async () => (await fetch(`http://127.0.0.1:${DRIVER_PORT}/status`)).ok, 30_000);
  const caps = { browserName: "webview2", "ms:edgeOptions": { debuggerAddress: `127.0.0.1:${DEBUG_PORT}` } };
  session = (await wd("POST", "/session", { capabilities: { alwaysMatch: caps } })).sessionId;
  await until("main window", async () => {
    for (const handle of await wd("GET", "/window/handles")) {
      await wd("POST", "/window", { handle });
      if (!String(await js("return location.pathname")).includes("exam")) return handle;
    }
  }, 30_000, 1000);

  // 5. Sign in and consent.
  await find("//h1[normalize-space()='Sign in to your exam']", 60_000);
  await type("//input[@id='user-id']", candidate.user_id);
  await type("//input[@id='password']", candidate.password);
  await click("//button[normalize-space()='Sign in']");
  await find("//h1[normalize-space()='Before you start']", 60_000);
  await click("//label[contains(.,'I agree to camera analysis')]/input");
  await click("//label[contains(.,'I agree to integrity checks')]/input");
  await click("//label[contains(.,'I agree to share the whole display')]/input");
  await click("//button[normalize-space()='Continue']");
  const sessionId = await until("the candidate's session", async () => {
    const list = await staff("GET", `/api/v1/exams/${examId}/sessions`);
    const rows = list.items ?? list.sessions ?? list;
    return rows[0]?.id ?? rows[0]?.session_id;
  }, 60_000, 1000);
  results.session_id = sessionId;

  // 6. The checks screen; the microphone question comes up once the exam's policy is known.
  await backToList();
  // Answered once the voice-sample row no longer asks for the microphone (the dialog may close before UIA reports back).
  const mic = await until("microphone allowed", async () => {
    const asking = await js("return document.body.innerText.includes('Allow the microphone first')");
    const button = await js("return !!document.querySelector(\"button[aria-label*='Read a sentence aloud']\")");
    if (!asking && button) return "allowed";
    allowMicrophone();
  }, 90_000, 1500).catch(() => "not allowed");
  check("microphone allowed through the app's own question", mic === "allowed", mic);
  await find("//button[contains(@aria-label,'Read a sentence aloud')]", 30_000);
  await shot("01-checks-list");
  check("checks screen lists the laptop steps and the phone step", (await js("return document.querySelectorAll('.checks-row').length")) === 4);

  // 7a. id_face.
  await click("//button[contains(@aria-label,'Show your ID card and face')]");
  await find("//button[normalize-space()='Take photo']", 60_000);
  await sleep(1500);
  await shot("02-id-face-hold-card");
  const live = await until("webcam live at the server", async () => {
    const s = await staff("GET", `/api/v1/sessions/${sessionId}`);
    const tracks = Object.values(s.session.media?.tracks ?? {}).filter((t) => t.live).map((t) => `${t.kind}:${t.source}`);
    return tracks.includes("laptop:camera") ? tracks : undefined;
  }, 30_000, 1000).catch((e) => e);
  check("laptop webcam published to LiveKit during the id_face window (before the exam)", Array.isArray(live), Array.isArray(live) ? live.join(",") : String(live));
  await sleep(2500); // the worker polls every 2 s: let it see the open window with frames
  await click("//button[normalize-space()='Take photo']");
  await find("//figure[contains(@class,'checks-photo')]", 15_000);
  await shot("03-id-face-look-at-camera");
  await backToList();
  await shot("04-after-id-face");
  const idFace = await verdict(examId, sessionId, "id_face");
  check("id_face: worker verdict (a pass becomes review: a person compares the ID)", idFace.decided_via === "worker", `${idFace.state} [${idFace.reasons.join(",")}]`);

  // 7b. gaze_calibration.
  await click("//button[contains(@aria-label,'Look at the dots')]");
  await find("//button[normalize-space()='Start the dots']", 60_000);
  await shot("05-gaze-ready");
  await sleep(2500);
  await click("//button[normalize-space()='Start the dots']");
  await sleep(4000);
  await shot("06-gaze-dots");
  await backToList();
  const gaze = await verdict(examId, sessionId, "gaze_calibration");
  check("gaze_calibration: worker verdict", gaze.decided_via === "worker", `${gaze.state} [${gaze.reasons.join(",")}]`);

  // 7c. voice_sample.
  await click("//button[contains(@aria-label,'Read a sentence aloud')]");
  await find("//button[normalize-space()='Start reading']", 60_000);
  await shot("07-voice-ready");
  await sleep(2500);
  await click("//button[normalize-space()='Start reading']");
  if (args.speak) speak("I will do this exam on my own, without notes, other people or other devices.");
  await sleep(2500);
  await shot("08-voice-reading");
  await backToList();
  const voice = await verdict(examId, sessionId, "voice_sample");
  check("voice_sample: worker verdict", voice.decided_via === "worker", `${voice.state} [${voice.reasons.join(",")}]`);
  await sleep(2500);
  await shot("09-checks-after-verdicts");

  // 8. Staff approve what needs a person; the exam then opens and may start.
  for (const step of ["id_face", "gaze_calibration", "voice_sample", "room_scan"]) {
    const row = await checkState(examId, sessionId, step);
    if (row?.state !== "passed") await staff("POST", `/api/v1/sessions/${sessionId}/checks/${step}/approve`, { note: "prechecks real-device run" });
  }
  const opened = await until("exam window", async () => {
    for (const handle of await wd("GET", "/window/handles")) {
      await wd("POST", "/window", { handle });
      if (String(await js("return location.pathname")).includes("exam")) return handle;
    }
  }, 60_000, 1000).catch(() => undefined);
  check("exam window opened once every required check passed", !!opened);
  const started = await until("EXAM_START accepted", async () => {
    const r = await api("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_START", idempotency_key: "start-" + Date.now() });
    return r.status < 300 ? r : (console.log(`  start: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`), undefined);
  }, 60_000, 3000).catch((e) => ({ status: 0, json: String(e) }));
  check("EXAM_START accepted (no PRECHECK_INCOMPLETE)", started.status < 300 && started.status > 0, String(started.status));
  await sleep(3000);
  await shot("10-exam-started");
  await api("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_END", idempotency_key: "end-" + Date.now() }).catch(() => undefined);
}

let code = 0;
try { await main(); } catch (error) { code = 1; console.log(`ERROR ${error.message}`); results.error = error.message; }
finally {
  try { if (session) await wd("DELETE", `/session/${session}`).catch(() => undefined); } catch { /* ignore */ }
  stopAll();
  try { execFileSync(join(args["pg-bin"], "pg_ctl.exe"), ["-D", join(work, "pg"), "-m", "immediate", "-w", "stop"], { stdio: "ignore" }); } catch { /* not started */ }
  results.finished_at = new Date().toISOString();
  writeFileSync(join(SHOTS, "results.json"), JSON.stringify(results, null, 2));
  try { rmSync(work, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
  console.log(`done (${code === 0 ? "ok" : "failed"}); results in ${join(SHOTS, "results.json")}`);
  process.exit(code);
}
