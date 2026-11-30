#!/usr/bin/env node
/**
 * End-to-end test of the real app binary against a real server.
 *
 *   node e2e/run-e2e.mjs --app <phone-proctor-exam.exe> --driver <tauri-driver.exe> --native-driver <msedgedriver.exe>
 *        --api http://127.0.0.1:18180 --gateway ws://127.0.0.1:18181/agent --dev-secret <DEV_LOGIN_SECRET> --shots <dir>
 *
 * The server must already run (e2e/windows-run.ps1 starts PostgreSQL, the server and this script). The app must be the `e2e` feature build (development
 * deployments). Steps: staff creates an exam with a paper, roster and sign-in details; the app signs in,
 * consents, shows the pairing code; a simulated phone pairs and stays connected (HTTP, as
 * server/tests/runtime.integration.test.ts); the exam window opens; staff starts the exam; the candidate
 * answers, gets an invigilator warning and submits; the server's records are checked.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { lockedPhase, releasedPhase } from "./lockdown-phase.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith("--") ? [...acc, [v.slice(2), all[i + 1]]] : acc), []));
const API = args.api ?? "http://127.0.0.1:18180";
const GATEWAY = args.gateway ?? "ws://127.0.0.1:18181/agent";
const SHOTS = args.shots ?? "e2e-shots";
const DRIVER_PORT = 4444;
mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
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

// --- server API ------------------------------------------------------------------------------
let cookie = "", csrf = "";
async function api(method, path, body, headers = {}) {
  const res = await fetch(API + path, {
    method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
async function staff(method, path, body, headers) {
  const r = await api(method, path, body, headers);
  if (r.status >= 400) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

// --- WebDriver ---------------------------------------------------------------------------------
let session;
let failSession;
async function wd(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${DRIVER_PORT}${path.startsWith("/session") || path === "/status" ? path : `/session/${session}${path}`}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status >= 400) throw new Error(`webdriver ${method} ${path}: ${res.status} ${JSON.stringify(json.value ?? json).slice(0, 300)}`);
  return json.value;
}
// The W3C element reference is the only value of the returned object (its key is a fixed UUID-like string).
async function find(xpath, timeoutMs = 30_000) {
  return until(`element ${xpath}`, async () => {
    const found = await wd("POST", "/element", { using: "xpath", value: xpath });
    return found && typeof found === "object" ? Object.values(found)[0] : undefined;
  }, timeoutMs);
}
async function click(xpath) { await wd("POST", `/element/${await find(xpath)}/click`, {}); }
async function type(xpath, text) { await wd("POST", `/element/${await find(xpath)}/value`, { text }); }
async function textOf(xpath) { return wd("GET", `/element/${await find(xpath)}/text`); }
async function shot(name) {
  const png = await wd("GET", "/screenshot");
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(png, "base64"));
  console.log(`  screenshot ${name}.png`);
}
/** Full desktop screenshot (native dialogs are outside the webview). Windows only. */
function desktopShot(name) {
  if (process.platform !== "win32") return;
  const out = join(SHOTS, `${name}.png`).replace(/'/g, "''");
  const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('${out}'); `;
  try { execFileSync("powershell", ["-NoProfile", "-Command", ps]); console.log(`  desktop screenshot ${name}.png`); } catch (e) { console.log(`  desktop screenshot failed: ${e.message}`); }
}
async function switchTo(label) {
  const handles = await wd("GET", "/window/handles");
  for (const handle of handles) {
    await wd("POST", "/window", { handle });
    const href = await wd("POST", "/execute/sync", { script: "return location.pathname", args: [] });
    if (href.includes(label)) return handle;
  }
  return undefined;
}

async function main() {
  const started = Date.now();
  // 1. Staff: exam, paper, roster, sign-in details.
  const login = await api("POST", "/api/v1/auth/dev-login", {}, { "x-dev-login-secret": args["dev-secret"] });
  check("staff dev sign-in", login.status === 200, String(login.status));
  cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  csrf = login.json.csrf;
  const code = "TAURI-" + Date.now().toString(36).toUpperCase();
  const exam = await staff("POST", "/api/v1/exams", { code, title: "Tauri desktop e2e", policy: { camera: true, screen: true, phone_evidence: true, prechecks: false, network_lock_required: false, audio_beacon: false, lockdown: !!args["lockdown-attack"] } });
  const examId = exam.id ?? exam.exam?.id;
  await staff("PUT", `/api/v1/exams/${examId}/assessment`, {
    durationMinutes: 30, instructions: "Answer both questions, then submit.", restrictClipboard: true,
    questions: [
      { type: "choice", prompt: "What is 2 + 2?", options: ["3", "4", "5"], correct: 1 },
      { type: "written", prompt: "Explain why the sky is blue in one sentence." },
    ],
  }, { "if-match": "0" });
  await staff("POST", `/api/v1/exams/${examId}/roster`, { rows: [{ student_external_id: "TAURI-001", display_name: "Tauri Candidate" }] });
  await staff("POST", `/api/v1/exams/${examId}/open`, {});
  const creds = await staff("POST", `/api/v1/exams/${examId}/candidate-credentials`, {});
  const candidate = creds.items[0];
  check("sign-in details issued", !!candidate?.password, candidate?.user_id);

  // 2. Deployment file beside the app, then the app through tauri-driver.
  writeFileSync(join(dirname(args.app), "desktop-deployment.json"), JSON.stringify({ api: API, gateway: GATEWAY, development: true }, null, 2));
  const driver = spawn(args.driver, ["--port", String(DRIVER_PORT), "--native-driver", args["native-driver"]], {
    env: { ...process.env, PHONE_PROCTOR_SYNTHETIC_CAMERA: "1", PHONE_PROCTOR_WEBDRIVER: "1" }, stdio: "inherit",
  });
  try {
    await until("tauri-driver", async () => (await fetch(`http://127.0.0.1:${DRIVER_PORT}/status`)).ok, 30_000);
    const caps = { "tauri:options": { application: args.app }, browserName: "wry" };
    const created = await wd("POST", "/session", { capabilities: { alwaysMatch: caps }, desiredCapabilities: caps });
    session = created.sessionId;
    check("app launched under WebDriver", !!session);

    // 3. Sign in.
    await find("//h1[normalize-space()='Sign in to your exam']");
    await shot("01-sign-in");
    await click("//button[normalize-space()='Sign in']");
    check("missing fields are explained", (await textOf("//*[@role='alert']")).includes("Enter your User ID and password"));
    await type("//input[@id='user-id']", candidate.user_id);
    await type("//input[@id='password']", "WRONG-PASS");
    await click("//button[normalize-space()='Sign in']");
    await until("refusal", async () => (await textOf("//*[@role='alert']")).includes("isn't right"));
    await shot("02-sign-in-refused");
    await wd("POST", `/element/${await find("//input[@id='password']")}/clear`, {});
    await type("//input[@id='password']", candidate.password);
    await click("//button[normalize-space()='Sign in']");

    // 4. Consent.
    await find("//h1[normalize-space()='Before you start']", 60_000);
    await shot("03-consent");
    await click("//label[contains(.,'I agree to camera analysis')]/input");
    await click("//label[contains(.,'I agree to integrity checks')]/input");
    await click("//label[contains(.,'I agree to share the whole display')]/input");
    await click("//button[normalize-space()='Continue']");

    // 5. Pair your phone: read the manual fallback, pair a simulated phone.
    await find("//h1[normalize-space()='Pair your phone']", 60_000);
    const sessionId = await textOf("(//dl[@class='pairing-manual']/dd)[1]");
    failSession = sessionId;
    const pairCode = await textOf("(//dl[@class='pairing-manual']/dd)[2]");
    check("pairing code shown", /^[0-9a-f-]{36}$/.test(sessionId) && pairCode.length > 3, `${sessionId} ${pairCode}`);
    await shot("04-pair-your-phone");
    const phone = await api("POST", `/api/v1/sessions/${sessionId}/phone-pair`, { token: pairCode });
    check("phone paired with the laptop's code", phone.status === 200 || phone.status === 201, String(phone.status));
    const phoneHeaders = { authorization: `Bearer ${phone.json.refresh_token}`, "x-device-credential-id": phone.json.device_credential_id };
    let phoneAlive = true;
    (async () => { while (phoneAlive) { await api("GET", `/api/v1/sessions/${sessionId}/phone-status`, undefined, phoneHeaders).catch(() => undefined); await sleep(4000); } })();

    // 6. The exam window opens (full screen) and waits for the invigilator.
    const examHandle = await until("exam window", () => switchTo("exam.html"), 90_000, 1000);
    check("exam window opened after pairing", !!examHandle);
    await find("//h2[normalize-space()='Waiting for your invigilator']", 60_000);
    await shot("05-exam-waiting");

    // 7. Staff starts the exam (the app must report desktop-v1 readiness with camera + screen).
    const start = await until("EXAM_START accepted", async () => {
      const r = await api("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_START", idempotency_key: "start-" + Date.now() });
      return r.status < 300 ? r : (console.log(`  start: ${r.status} ${JSON.stringify(r.json)}`), undefined);
    }, 90_000, 3000);
    check("exam started", start.status < 300);
    // The server may present the questions in either order: answer whichever is shown, twice.
    await find("//h2[normalize-space()='What is 2 + 2?' or contains(.,'sky is blue')]", 60_000);
    await shot("06-question-1");
    for (let i = 0; i < 2; i++) {
      const choice = await wd("POST", "/elements", { using: "xpath", value: "//h2[normalize-space()='What is 2 + 2?']" });
      if (choice.length) await click("//label[.//span[normalize-space()='4']]/input");
      else await type("//textarea", "Rayleigh scattering scatters short blue wavelengths more than red ones.");
      await find("//*[contains(@class,'candidate-save-state')][contains(.,'Saved')]", 20_000);
      if (i === 0) {
        await click("//button[normalize-space()='Next question']");
        await find(choice.length ? "//h2[contains(.,'sky is blue')]" : "//h2[normalize-space()='What is 2 + 2?']");
      }
    }
    // The written answer's box is the one the lockdown phase types into.
    if (!(await wd("POST", "/elements", { using: "xpath", value: "//textarea" })).length) {
      await click("//button[normalize-space()='Previous']");
      await find("//textarea");
    }
    await shot("07-question-2-saved");

    // 7b. Lockdown (--lockdown-attack e2e/lockdown/attack-windows.ps1): try every way out for real.
    const lockdown = args["lockdown-attack"] ? { script: args["lockdown-attack"], shots: SHOTS, sessionId, examId, staff, check, until, wd, find, sleep } : undefined;
    if (lockdown) await lockedPhase(lockdown);

    // 8. An invigilator warning is shown natively over the exam and acknowledged with displayed_at.
    const warn = await staff("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "WARN", idempotency_key: "warn-" + Date.now(), body: { message: "Keep your eyes on your own screen." } });
    await sleep(4000);
    desktopShot("08-invigilator-warning");
    check("warning command accepted", !!warn);

    // 9. Submit.
    await click("//button[normalize-space()='Submit exam']");
    await click("//dialog//button[normalize-space()='Submit exam']");
    await find("//*[contains(@class,'candidate-done')]", 60_000);
    await shot("09-submitted-receipt");

    // 10. Server state.
    const subs = await staff("GET", `/api/v1/exams/${examId}/submissions`);
    const sub = subs.items?.[0];
    check("submission recorded", !!sub, JSON.stringify(sub ?? subs).slice(0, 200));
    const detail = await until("session ENDED", async () => { const s = await staff("GET", `/api/v1/sessions/${sessionId}`); return s.session.desired === "ENDED" ? s : undefined; }, 30_000, 1000);
    check("session ended after submit", detail.session.desired === "ENDED");
    const events = await until("laptop events", async () => {
      const e = await staff("GET", `/api/v1/sessions/${sessionId}/events`);
      const types = new Set((e.items ?? e.events ?? []).map((x) => x.event_type ?? x.payload?.event_type ?? x.type));
      return ["APP_INTEGRITY", "NETWORK_LOCK", "COMMAND_RECEIPT", "LIFECYCLE", "WARNING_DISPLAYED"].every((t) => types.has(t)) ? types : undefined;
    }, 30_000, 2000).catch((e) => e);
    check("journal events reached the server", events instanceof Set, events instanceof Set ? [...events].join(",") : String(events));
    if (lockdown) await releasedPhase(lockdown);
    phoneAlive = false;
    writeFileSync(join(SHOTS, "result.json"), JSON.stringify({ ok: true, seconds: Math.round((Date.now() - started) / 1000), results, examId, sessionId }, null, 2));
  } catch (error) {
    // Evidence for the failure: what the webview shows and its markup, plus the whole desktop.
    try { await shot("fail"); } catch { /* no session */ }
    try { writeFileSync(join(SHOTS, "fail.html"), String(await wd("GET", "/source"))); } catch { /* no session */ }
    try { writeFileSync(join(SHOTS, "fail-url.txt"), String(await wd("GET", "/url"))); } catch { /* no session */ }
    desktopShot("fail-desktop");
    if (failSession) {
      try {
        const detail = await staff("GET", `/api/v1/sessions/${failSession}`);
        const events = await staff("GET", `/api/v1/sessions/${failSession}/events`);
        writeFileSync(join(SHOTS, "fail-session.json"), JSON.stringify({ session: detail.session, commands: detail.commands, events }, null, 1));
      } catch (e) { console.log(`  session dump failed: ${e.message}`); }
    }
    throw error;
  } finally {
    try { if (session) await wd("DELETE", `/session/${session}`); } catch { /* app may have exited */ }
    driver.kill();
  }
}

main().then(() => { console.log("E2E OK"); process.exit(0); }).catch((e) => {
  console.error("E2E FAILED:", e.message);
  writeFileSync(join(SHOTS, "result.json"), JSON.stringify({ ok: false, error: e.message, results }, null, 2));
  process.exit(1);
});
