#!/usr/bin/env node
/**
 * Real-app e2e (Windows) of two lockdown pieces, against a real server:
 *
 * A. Close other apps. Notepad is open (on a marker file) before the exam. After sign-in, consent
 *    and pairing the app shows "Close your other apps" with it listed, keeps the exam window shut
 *    and the server refuses EXAM_START. "Close them for me" closes it; the exam window then opens by
 *    itself and the server has the LOCKDOWN `other_apps` event (outcome `closed`, app names only).
 * B. Virtual desktops. While the locked exam runs, an outside process switches virtual desktop
 *    the way a touchpad swipe does (desktop_tool: Win+Ctrl+D/Left/Right injected as the app's own
 *    input, so the keyboard hook lets them through, as it cannot see a gesture). After every
 *    switch the exam window must be in front again on the desktop now shown, and the server must
 *    have LOCKDOWN `returned` with `virtual_desktop` and the LOCKDOWN_ATTEMPT finding counting them.
 *
 *   node e2e/vdesktop-apps.mjs --app <phone-proctor-exam.exe (e2e build)> --native-driver <msedgedriver.exe>
 *        --tool <desktop_tool.exe> --api http://127.0.0.1:18180 --gateway ws://127.0.0.1:18181/agent
 *        --dev-secret <DEV_LOGIN_SECRET> --shots <dir> --paper <contracts/v1/examples/paper__all-types.json>
 *
 * Safe on a machine someone is using: the app only lists windows whose title has the marker
 * (PHONE_PROCTOR_E2E_OTHER_APPS, e2e builds only), so "Close them for me" can close nothing else;
 * the exam is ended within minutes and the app killed on every exit path; a detached watchdog kills
 * the app after --deadline-s (default 420) even if this script dies; the virtual desktop it created
 * is removed and the original desktop shown again. It refuses to run if the exam app or Notepad is
 * already running.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith("--") ? [...acc, [v.slice(2), all[i + 1]?.startsWith("--") ? "" : all[i + 1]]] : acc), []));
const API = args.api ?? "http://127.0.0.1:18180";
const GATEWAY = args.gateway ?? "ws://127.0.0.1:18181/agent";
const SHOTS = resolve(args.shots ?? "e2e-shots");
const DRIVER_PORT = Number(args["driver-port"] ?? 4445);
const DEBUG_PORT = Number(args["debug-port"] ?? 9233);
const DEADLINE_S = Number(args["deadline-s"] ?? 420);
const MARKER = "pp-e2e-close-me";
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
const ps = (command) => execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true }).trim();
const tool = (...a) => JSON.parse(execFileSync(args.tool, a, { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/).pop());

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
async function lockdownEvents(sessionId) {
  const out = [];
  for (let cursor = 0; ; ) {
    const page = await staff("GET", `/api/v1/sessions/${sessionId}/events?cursor=${cursor}`);
    const items = page.items ?? [];
    out.push(...items);
    if (items.length < 100) break;
    cursor = page.next_cursor;
  }
  return out.map((e) => (typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload ?? e)).filter((p) => p?.event_type === "LOCKDOWN");
}

// --- WebDriver (attached to the app's WebView2) ------------------------------------------------
let session;
async function wd(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${DRIVER_PORT}${path.startsWith("/session") || path === "/status" ? path : `/session/${session}${path}`}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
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
async function click(xpath) { await wd("POST", `/element/${await find(xpath)}/click`, {}); }
async function type(xpath, text) { await wd("POST", `/element/${await find(xpath)}/value`, { text }); }
async function textOf(xpath, timeoutMs) { return wd("GET", `/element/${await find(xpath, timeoutMs)}/text`); }
async function shot(name) {
  try { writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(await wd("GET", "/screenshot"), "base64")); console.log(`  screenshot ${name}.png`); } catch (e) { console.log(`  screenshot ${name} failed: ${e.message}`); }
}
function desktopShot(name) {
  const out = join(SHOTS, `${name}.png`).replace(/'/g, "''");
  try {
    ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('${out}')`);
    console.log(`  desktop screenshot ${name}.png`);
  } catch (e) { console.log(`  desktop screenshot failed: ${e.message}`); }
}
/** The page whose path matches (main window: anything but exam.html). */
async function switchTo(exam) {
  for (const handle of await wd("GET", "/window/handles")) {
    await wd("POST", "/window", { handle });
    const path = String(await wd("POST", "/execute/sync", { script: "return location.pathname", args: [] }));
    if (path.includes("exam") === exam) return handle;
  }
  return undefined;
}

// --- virtual desktops (registry: the order and the current one, read only) --------------------
function desktops() {
  const out = ps(`$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\VirtualDesktops'; $r=Get-ItemProperty $k; $ids=$r.VirtualDesktopIDs; $cur=$r.CurrentVirtualDesktop; ` +
    `if (-not $cur) { $s=Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SessionInfo' | Select-Object -First 1; $cur=(Get-ItemProperty (Join-Path $s.PSPath 'VirtualDesktops') -ErrorAction SilentlyContinue).CurrentVirtualDesktop }; ` +
    `$n=[int]($ids.Length/16); $idx=-1; for($i=0;$i -lt $n;$i++){ if ($cur -and ([BitConverter]::ToString($ids,$i*16,16) -eq [BitConverter]::ToString($cur))) { $idx=$i } }; "$n $idx"`);
  const [count, index] = out.split(/\s+/).map(Number);
  return { count, index };
}

async function main() {
  const started = Date.now();
  const running = ps("@(Get-Process phone-proctor-exam,notepad -ErrorAction SilentlyContinue).Count");
  if (running !== "0") throw new Error("the exam app or Notepad is already running: close them first (this test must not touch them)");
  const before = desktops();
  console.log(`  virtual desktops before: ${before.count}, current index ${before.index}`);

  // 1. Staff: a locked exam with one question, roster, sign-in details.
  const login = await api("POST", "/api/v1/auth/dev-login", {}, { "x-dev-login-secret": args["dev-secret"] });
  check("staff dev sign-in", login.status === 200, String(login.status));
  cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  csrf = login.json.csrf;
  const exam = await staff("POST", "/api/v1/exams", { code: "VDESK-" + Date.now().toString(36).toUpperCase(), title: "Lockdown: desktops and apps",
    policy: { camera: true, screen: true, phone_evidence: true, prechecks: false, network_lock_required: false, audio_beacon: false, lockdown: true } });
  const examId = exam.id ?? exam.exam?.id;
  const paper = JSON.parse(readFileSync(args.paper, "utf8"));
  const questions = paper.sections.flatMap((s) => s.questions).filter((q) => q.id === "short1");
  await staff("PUT", `/api/v1/exams/${examId}/assessment`, { schemaVersion: 2, durationMinutes: 30, instructions: "Answer, then submit.", restrictClipboard: true,
    sections: [{ id: "A", title: "One question", questions }] }, { "if-match": "0" });
  await staff("POST", `/api/v1/exams/${examId}/roster`, { rows: [{ student_external_id: "VDESK-" + Date.now().toString(36).toUpperCase(), display_name: "Desktop Candidate" }] });
  await staff("POST", `/api/v1/exams/${examId}/open`, {});
  const candidate = (await staff("POST", `/api/v1/exams/${examId}/candidate-credentials`, {})).items[0];
  check("sign-in details issued", !!candidate?.password, candidate?.user_id);

  // 2. Notepad open before the exam, on a marker file.
  const marker = join(SHOTS, `${MARKER}.txt`);
  writeFileSync(marker, "Phone-Proctor e2e: the exam app asks to close this window.\r\n");
  spawn("notepad.exe", [marker], { detached: true, stdio: "ignore" }).unref();
  const listed = await until("Notepad listed as another app", () => tool("apps").apps.find((a) => a.title.includes(MARKER)), 20_000, 500);
  check("Notepad open before the exam", !!listed, JSON.stringify(listed));

  // 3. The app, started as a candidate would, with WebView2 debugging for the driver to attach.
  writeFileSync(join(dirname(args.app), "desktop-deployment.json"), JSON.stringify({ api: API, gateway: GATEWAY, development: true }, null, 2));
  const appEnv = { ...process.env, PHONE_PROCTOR_SYNTHETIC_CAMERA: "1", PHONE_PROCTOR_WEBDRIVER: "1", PHONE_PROCTOR_E2E_OTHER_APPS: MARKER,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG_PORT}` };
  const app = spawn(args.app, [], { env: appEnv, stdio: "ignore" });
  // Watchdog: the app never outlives the deadline, even if this script dies (it holds the keyboard hook while locked).
  spawn("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
    `Start-Sleep ${DEADLINE_S}; Stop-Process -Id ${app.pid} -Force -ErrorAction SilentlyContinue`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  const driver = spawn(args["native-driver"], [`--port=${DRIVER_PORT}`], { stdio: "ignore" });
  let createdDesktop = false;
  let phoneAlive = true;
  try {
    await until("app debugging port", async () => (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).ok, 60_000, 1000);
    await until("WebDriver", async () => (await fetch(`http://127.0.0.1:${DRIVER_PORT}/status`)).ok, 30_000);
    const caps = { browserName: "webview2", "ms:edgeOptions": { debuggerAddress: `127.0.0.1:${DEBUG_PORT}` } };
    session = (await wd("POST", "/session", { capabilities: { alwaysMatch: caps }, desiredCapabilities: caps })).sessionId;
    await until("main window", () => switchTo(false), 30_000, 1000);
    check("app started, WebDriver attached", !!session, `pid ${app.pid}`);

    // 4. Sign in, consent, pair a simulated phone.
    await find("//h1[normalize-space()='Sign in to your exam']");
    await type("//input[@id='user-id']", candidate.user_id);
    await type("//input[@id='password']", candidate.password);
    await click("//button[normalize-space()='Sign in']");
    await find("//h1[normalize-space()='Before you start']", 60_000);
    await click("//label[contains(.,'I agree to camera analysis')]/input");
    await click("//label[contains(.,'I agree to integrity checks')]/input");
    await click("//label[contains(.,'I agree to share the whole display')]/input");
    await click("//button[normalize-space()='Continue']");
    await find("//h1[normalize-space()='Pair your phone']", 60_000);
    const sessionId = await textOf("(//dl[@class='pairing-manual']/dd)[1]");
    const pairCode = await textOf("(//dl[@class='pairing-manual']/dd)[2]");
    const phone = await api("POST", `/api/v1/sessions/${sessionId}/phone-pair`, { token: pairCode });
    check("phone paired", phone.status === 200 || phone.status === 201, String(phone.status));
    const phoneHeaders = { authorization: `Bearer ${phone.json.refresh_token}`, "x-device-credential-id": phone.json.device_credential_id };
    (async () => { while (phoneAlive) { await api("GET", `/api/v1/sessions/${sessionId}/phone-status`, undefined, phoneHeaders).catch(() => undefined); await sleep(4000); } })();

    // A. Close other apps.
    await find("//h1[normalize-space()='Close your other apps']", 90_000);
    const list = await textOf("//ul[@aria-label='Apps to close']");
    check("Notepad listed on the close-apps screen", list.includes(MARKER), list.replace(/\s+/g, " "));
    await shot("A1-close-apps");
    desktopShot("A1-close-apps-desktop");
    await sleep(4000);
    check("the exam window stays shut while an app is open", (await switchTo(true)) === undefined);
    await switchTo(false);
    const refused = await api("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_START", idempotency_key: "early-start-" + Date.now() });
    check("the server does not start the exam while an app is open", refused.status === 409, `${refused.status} ${JSON.stringify(refused.json).slice(0, 200)}`);
    await click("//button[normalize-space()='Close them for me']");
    await until("Notepad closed", () => !tool("apps").apps.some((a) => a.title.includes(MARKER)), 20_000, 500);
    check("Close them for me closed Notepad", true);
    const examHandle = await until("exam window", () => switchTo(true), 60_000, 1000);
    check("the exam window opened by itself once no app was left", !!examHandle);
    const other = await until("LOCKDOWN other_apps on the server", async () => (await lockdownEvents(sessionId)).find((e) => e.action === "other_apps"), 60_000, 2000);
    check("other_apps reported: closed, by app name only", other.outcome === "closed" && other.apps.some((a) => /notepad/i.test(a)) && !JSON.stringify(other).includes(MARKER),
      JSON.stringify(other));

    // B. Start the exam, then switch virtual desktops while it is locked.
    await find("//h2[normalize-space()='Waiting for your invigilator']", 60_000);
    const start = await until("EXAM_START accepted", async () => {
      const r = await api("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_START", idempotency_key: "start-" + Date.now() });
      return r.status < 300 ? r : undefined;
    }, 120_000, 3000);
    check("exam started", start.status < 300);
    await find("//*[contains(@class,'candidate-question-head')]", 60_000);
    const engaged = await until("LOCKDOWN engaged", async () => (await lockdownEvents(sessionId)).find((e) => e.action === "engaged" || e.action === "unavailable"), 60_000, 1000);
    check("lock engaged", engaged.action === "engaged", JSON.stringify(engaged));
    await sleep(1500);
    const front = async (label) => {
      const state = await until(`exam in front after ${label}`, async () => { const f = tool("front", String(app.pid)); return f.ours && f.on_current_desktop ? f : undefined; }, 8_000, 250)
        .catch(() => tool("front", String(app.pid)));
      desktopShot(`B-${label}`);
      check(`after ${label}: the exam window is in front, on the desktop shown`, state.ours && state.on_current_desktop, JSON.stringify(state));
    };
    const sw = (dir) => { const r = tool("switch", dir); console.log(`  switch ${dir}: ${JSON.stringify(r)}`); return r; };
    sw("new");
    createdDesktop = true;
    const afterNew = desktops();
    check("a new virtual desktop was created and shown", afterNew.count === before.count + 1, JSON.stringify(afterNew));
    await front("switching to a new desktop");
    sw("left");
    await front("switching left");
    sw("right");
    await front("switching right");
    const report = await until("returned with virtual_desktop on the server", async () => {
      const returned = (await lockdownEvents(sessionId)).filter((e) => e.action === "returned");
      const vd = returned.reduce((n, e) => n + (e.virtual_desktop ?? 0), 0);
      return vd >= 3 ? { virtual_desktop: vd, returned: returned.reduce((n, e) => n + (e.count ?? 0), 0) } : undefined;
    }, 30_000, 2000).catch((e) => ({ error: e.message }));
    check("every switch reported (LOCKDOWN returned, virtual_desktop)", !report.error, JSON.stringify(report));
    const finding = await until("LOCKDOWN_ATTEMPT with virtual_desktop", async () =>
      ((await staff("GET", `/api/v1/sessions/${sessionId}`)).session?.ai?.episodes ?? []).find((e) => e.type === "LOCKDOWN_ATTEMPT" && (e.details?.virtual_desktop ?? 0) >= 1), 30_000, 2000)
      .catch((e) => ({ error: e.message }));
    check("LOCKDOWN_ATTEMPT finding counts the switches", !finding.error, JSON.stringify(finding.details ?? finding));
    const typed = "still typing";
    await type("//textarea", typed).catch(() => undefined);

    // End the exam (the lock releases), then the app is closed.
    await staff("POST", "/api/v1/auth/step-up", {}); // ending an exam needs a recent step-up (development sign-in)
    await staff("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_END", idempotency_key: "end-" + Date.now() });
    const released = await until("LOCKDOWN released", async () => (await lockdownEvents(sessionId)).find((e) => e.action === "released"), 60_000, 1000).catch((e) => ({ error: e.message }));
    check("lock released when the exam ended", !released.error, JSON.stringify(released));
    writeFileSync(join(SHOTS, "lockdown-events.json"), JSON.stringify(await lockdownEvents(sessionId), null, 1));
    writeFileSync(join(SHOTS, "result.json"), JSON.stringify({ ok: true, seconds: Math.round((Date.now() - started) / 1000), results, examId, sessionId }, null, 2));
  } catch (error) {
    await shot("fail");
    desktopShot("fail-desktop");
    throw error;
  } finally {
    phoneAlive = false;
    try { if (session) await wd("DELETE", `/session/${session}`); } catch { /* app gone */ }
    driver.kill();
    try { execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* already gone */ }
    // Notepad, if "Close them for me" did not close it: only the marker window.
    try { if (tool("apps").apps.some((a) => a.title.includes(MARKER))) tool("close", MARKER); } catch { /* none */ }
    await sleep(1000);
    if (createdDesktop) {
      // Close the desktop this test created (the one shown now: the last switch went back to it),
      // then go back to the desktop that was shown before.
      try {
        let now = desktops();
        // The created desktop is the last one: show it, then close it.
        for (let i = 0; i < 8 && now.count === before.count + 1 && now.index >= 0 && now.index < now.count - 1; i++) {
          tool("switch", "right");
          await sleep(600);
          now = desktops();
        }
        if (now.count === before.count + 1 && now.index === now.count - 1) {
          tool("switch", "remove");
          await sleep(800);
          let at = desktops();
          for (let i = 0; i < 8 && at.index >= 0 && before.index >= 0 && at.index !== before.index; i++) {
            tool("switch", at.index > before.index ? "left" : "right");
            await sleep(500);
            at = desktops();
          }
          console.log(`  virtual desktops after cleanup: ${at.count}, current index ${at.index}`);
        } else {
          console.log(`  NOT removing a desktop: ${JSON.stringify(now)} (expected the new one, last, to be shown)`);
        }
      } catch (e) { console.log(`  desktop cleanup failed: ${e.message}`); }
    }
    try { if (existsSync(marker)) rmSync(marker); } catch { /* kept */ }
  }
}

main().then(() => { console.log("E2E VDESKTOP-APPS OK"); process.exit(0); }).catch((e) => {
  console.error("E2E VDESKTOP-APPS FAILED:", e.message);
  writeFileSync(join(SHOTS, "result.json"), JSON.stringify({ ok: false, error: e.message, results }, null, 2));
  process.exit(1);
});
