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
 *
 * Phase 2 (media + exam UI): the paper is a v2 paper with every question type (contracts example
 * paper__all-types.json, --paper); each question is photographed; the coding question is answered in
 * CodeMirror and run in the sandbox terminal (xterm.js through the Rust relay, --runner on the
 * server), the SQL question runs on the sample data and in the SQL console; the screen-code badge
 * must not cover a control. With --livekit-url the exam publishes over LiveKit: the server must
 * record the laptop's live camera and screen tracks (signed webhooks) and the media server must list
 * them (--livekit-key/--livekit-secret for its API).
 */
import { spawn, execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lockedPhase, releasedPhase } from "./lockdown-phase.mjs";
import { auditPhase, prepareProbes, startProbe, stopProbes } from "./audit-phase.mjs";

// An option followed by another option is empty (Windows PowerShell drops "" arguments).
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith("--") ? [...acc, [v.slice(2), all[i + 1]?.startsWith("--") ? "" : all[i + 1]]] : acc), []));
const API = args.api ?? "http://127.0.0.1:18180";
const GATEWAY = args.gateway ?? "ws://127.0.0.1:18181/agent";
const SHOTS = args.shots ?? "e2e-shots";
const DRIVER_PORT = 4444;
/** --netlock-service <path>: the exam requires the network lock; the app must engage it and tampering must reach the server. */
const NETLOCK = args["netlock-service"];
/**
 * --audit-probe <exe>: the running-app audit phase (e2e/audit-phase.mjs): an unsigned app running
 * before the exam and a block-listed one started during it must reach the staff queue.
 * --audit-only: after that phase, submit at once (no question walk-through): a short run.
 */
const AUDIT_PROBE = args["audit-probe"];
const AUDIT_ONLY = "audit-only" in args;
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

// --- network lock (NETLOCK runs only) ----------------------------------------------------------
async function allEvents(sessionId) {
  const out = [];
  for (let cursor = 0; ; ) {
    const page = await staff("GET", `/api/v1/sessions/${sessionId}/events?cursor=${cursor}`);
    const items = page.items ?? [];
    out.push(...items);
    if (items.length < 100) return out;
    cursor = page.next_cursor;
  }
}
async function lockEvents(sessionId) {
  return (await allEvents(sessionId)).map((x) => (typeof x.payload === "string" ? JSON.parse(x.payload) : x.payload ?? x))
    .filter((p) => p.event_type === "NETWORK_LOCK");
}
/** The first NETWORK_LOCK event after index `after` with this state (and reason). Returns [index, payload]. */
async function waitLock(sessionId, state, reason, after = -1, ms = 90_000) {
  return until(`NETWORK_LOCK ${state}/${reason ?? "*"}`, async () => {
    const events = await lockEvents(sessionId);
    const i = events.findIndex((p, n) => n > after && p.state === state && (!reason || p.reason === reason));
    return i >= 0 ? [i, events[i]] : undefined;
  }, ms, 2000);
}
function sh(cmd, argv) {
  try { return execFileSync(cmd, argv, { encoding: "utf8", windowsHide: true }).trim(); } catch (e) { return `exit ${e.status}: ${(e.stdout || "").trim()} ${(e.stderr || "").trim()}`; }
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
/** Click an element after centring it (scrolled to the top it would sit under the exam page's sticky header). */
async function click(xpath) {
  const element = await find(xpath);
  const ref = { "element-6066-11e4-a52e-4f735466cecf": element };
  await wd("POST", "/execute/sync", { script: "arguments[0].scrollIntoView({ block: 'center' })", args: [ref] }).catch(() => undefined);
  await wd("POST", `/element/${element}/click`, {});
}
async function type(xpath, text) { await wd("POST", `/element/${await find(xpath)}/value`, { text }); }
async function textOf(xpath, timeoutMs) { return wd("GET", `/element/${await find(xpath, timeoutMs)}/text`); }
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
/** Keys for WebDriver's element/value (W3C key codes). */
const KEY = { enter: "\uE007", ctrl: "\uE009", end: "\uE010", release: "\uE000" };
/** Type into a CodeMirror editor at the end of its document. */
async function typeCode(label, text) {
  const editor = await find(`//*[contains(@class,'cm-content')][@aria-label='${label}']`);
  await wd("POST", `/element/${editor}/click`, {});
  await wd("POST", `/element/${editor}/value`, { text: KEY.ctrl + KEY.end + KEY.release + text });
}
/** Type into whatever has the keyboard focus (xterm.js reads key events, not an element's value). */
async function pressKeys(text) {
  const actions = [...text].flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]);
  await wd("POST", "/actions", { actions: [{ type: "key", id: "keyboard", actions }] });
  await wd("DELETE", "/actions");
}
/** Focus the open terminal and type a line into it. */
async function typeTerminal(text) {
  await click("//*[contains(@class,'q-xterm')]");
  await sleep(300);
  await pressKeys(text);
}
const js = (script, ...a) => wd("POST", "/execute/sync", { script, args: a });
/** The LiveKit server API (Twirp) with a server token signed by the API secret. */
/** Bytes the LiveKit server has received (its Prometheus metrics), when --livekit-metrics is given. */
async function livekitIncoming() {
  if (!args["livekit-metrics"]) return undefined;
  const text = await (await fetch(args["livekit-metrics"], { signal: AbortSignal.timeout(8000) })).text();
  return text.split(/\r?\n/).filter((l) => l.startsWith("livekit_packet_bytes{") && l.includes('direction="incoming"')).reduce((sum, l) => sum + Number(l.trim().split(/\s+/).pop()), 0);
}

async function livekitParticipants(room) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT" }), body = b64({ iss: args["livekit-key"], nbf: now - 5, exp: now + 300, video: { roomAdmin: true, roomList: true, room } });
  const sig = createHmac("sha256", args["livekit-secret"]).update(`${head}.${body}`).digest("base64url");
  const http = args["livekit-url"].replace(/^ws/, "http");
  const res = await fetch(`${http}/twirp/livekit.RoomService/ListParticipants`, { method: "POST", headers: { authorization: `Bearer ${head}.${body}.${sig}`, "content-type": "application/json" }, body: JSON.stringify({ room }) });
  return res.json();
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
  const livekit = !!args["livekit-url"];
  const exam = await staff("POST", "/api/v1/exams", { code, title: "Tauri desktop e2e", policy: { camera: true, screen: true,
    // Over LiveKit a paired phone counts as connected only once its camera is live, which a simulated
    // phone cannot do: the LiveKit run checks the laptop's media and leaves the phone out.
    phone_evidence: !livekit, prechecks: false, network_lock_required: !!NETLOCK, audio_beacon: false, ...(livekit ? { media_transport: "livekit" } : {}),
    lockdown: !!args["lockdown-attack"] } });
  const examId = exam.id ?? exam.exam?.id;
  // Every question type in one section (the phone-photo answer of `handwritten` and the second,
  // pick-one written section are left out: they need a phone or a section choice).
  const allTypes = JSON.parse(readFileSync(args.paper, "utf8"));
  const questions = allTypes.sections.flatMap((section) => section.questions).filter((q) => !["hand1", "long2"].includes(q.id));
  await staff("PUT", `/api/v1/exams/${examId}/assessment`, {
    schemaVersion: 2, durationMinutes: 60, instructions: "Answer every question you can, then submit.", restrictClipboard: true,
    sections: [{ id: "A", title: "Every question type", questions }],
  }, { "if-match": "0" });
  await staff("POST", `/api/v1/exams/${examId}/roster`, { rows: [{ student_external_id: "TAURI-001", display_name: "Tauri Candidate" }] });
  await staff("POST", `/api/v1/exams/${examId}/open`, {});
  const creds = await staff("POST", `/api/v1/exams/${examId}/candidate-credentials`, {});
  const candidate = creds.items[0];
  check("sign-in details issued", !!candidate?.password, candidate?.user_id);

  // 1b. The audit phase's unsigned app runs before the candidate opens the exam app.
  const probes = AUDIT_PROBE ? prepareProbes(AUDIT_PROBE) : undefined;
  if (probes) startProbe(probes, probes.unsigned);

  // 2. Deployment file beside the app, then the app through tauri-driver.
  writeFileSync(join(dirname(args.app), "desktop-deployment.json"), JSON.stringify({ api: API, gateway: GATEWAY, development: true }, null, 2));
  // --attach-port N: this script starts the app itself (as a candidate would, in the logged-on
  // session) with WebView2 remote debugging on that port (e2e builds only), and msedgedriver only
  // attaches to drive the pages. Otherwise tauri-driver/msedgedriver launch the app.
  const attachPort = args["attach-port"];
  const appEnv = { ...process.env, PHONE_PROCTOR_SYNTHETIC_CAMERA: "1", PHONE_PROCTOR_WEBDRIVER: "1" };
  let appProcess;
  if (attachPort) {
    appProcess = spawn(args.app, [], { env: { ...appEnv, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${attachPort}` }, stdio: "ignore" });
    await until("app debugging port", async () => (await fetch(`http://127.0.0.1:${attachPort}/json/version`)).ok, 60_000, 1000);
  }
  const driver = attachPort
    ? spawn(args["native-driver"], [`--port=${DRIVER_PORT}`], { env: appEnv, stdio: "inherit" })
    : spawn(args.driver, ["--port", String(DRIVER_PORT), "--native-driver", args["native-driver"]], { env: appEnv, stdio: "inherit" });
  try {
    await until("WebDriver", async () => (await fetch(`http://127.0.0.1:${DRIVER_PORT}/status`)).ok, 30_000);
    const caps = attachPort
      ? { browserName: "webview2", "ms:edgeOptions": { debuggerAddress: `127.0.0.1:${attachPort}` } }
      : { "tauri:options": { application: args.app }, browserName: "wry" };
    const created = await wd("POST", "/session", { capabilities: { alwaysMatch: caps }, desiredCapabilities: caps });
    session = created.sessionId;
    check(attachPort ? "app started by the harness, WebDriver attached" : "app launched under WebDriver", !!session);
    if (attachPort) {
      // Attached sessions start on whichever page target came first: use the main (non-exam) page.
      await until("main window", async () => {
        for (const handle of await wd("GET", "/window/handles")) {
          await wd("POST", "/window", { handle });
          const path = await wd("POST", "/execute/sync", { script: "return location.pathname", args: [] });
          if (!String(path).includes("exam")) return handle;
        }
        return undefined;
      }, 30_000, 1000);
    }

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
    let sessionId;
    let phoneAlive = true;
    if (!livekit) {
      await find("//h1[normalize-space()='Pair your phone']", 60_000);
      sessionId = await textOf("(//dl[@class='pairing-manual']/dd)[1]");
      failSession = sessionId;
      const pairCode = await textOf("(//dl[@class='pairing-manual']/dd)[2]");
      check("pairing code shown", /^[0-9a-f-]{36}$/.test(sessionId) && pairCode.length > 3, `${sessionId} ${pairCode}`);
      await shot("04-pair-your-phone");
      const phone = await api("POST", `/api/v1/sessions/${sessionId}/phone-pair`, { token: pairCode });
      check("phone paired with the laptop's code", phone.status === 200 || phone.status === 201, String(phone.status));
      const phoneHeaders = { authorization: `Bearer ${phone.json.refresh_token}`, "x-device-credential-id": phone.json.device_credential_id };
      (async () => { while (phoneAlive) { await api("GET", `/api/v1/sessions/${sessionId}/phone-status`, undefined, phoneHeaders).catch(() => undefined); await sleep(4000); } })();
    } else {
      sessionId = await until("the candidate's session", async () => {
        const list = await staff("GET", `/api/v1/exams/${examId}/sessions`);
        return (list.items ?? list.sessions ?? list)[0]?.id ?? (list.items ?? list.sessions ?? list)[0]?.session_id;
      }, 60_000, 1000);
      failSession = sessionId;
      check("no phone needed for this exam: straight on to the exam window", true, sessionId);
    }

    // 6. The exam window opens (full screen) and waits for the invigilator.
    const examHandle = await until("exam window", () => switchTo("exam.html"), 90_000, 1000);
    check("exam window opened after pairing", !!examHandle);
    await find("//h2[normalize-space()='Waiting for your invigilator']", 60_000);
    await shot("05-exam-waiting");
    if (NETLOCK) {
      const [, ready] = await waitLock(sessionId, "ready");
      check("network lock service reachable before the start", ready.available === true, JSON.stringify(ready));
    }

    // 7. Staff starts the exam (the app must report desktop-v1 readiness with camera + screen).
    const start = await until("EXAM_START accepted", async () => {
      const r = await api("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_START", idempotency_key: "start-" + Date.now() });
      return r.status < 300 ? r : (console.log(`  start: ${r.status} ${JSON.stringify(r.json)}`), undefined);
    }, 90_000, 3000);
    check("exam started", start.status < 300);
    await find("//*[contains(@class,'candidate-question-head')]", 60_000);

    // 7b. Live media: the laptop publishes its camera and screen from Rust; the server records them.
    if (livekit) {
      const tracks = await until("live laptop tracks at the server", async () => {
        const s = await staff("GET", `/api/v1/sessions/${sessionId}`);
        const live = Object.values(s.session.media?.tracks ?? {}).filter((t) => t.live).map((t) => `${t.kind}:${t.source}`);
        return live.includes("laptop:camera") && live.includes("laptop:screen_share") ? live : undefined;
      }, 90_000, 2000);
      check("server received the laptop's live camera and screen (LiveKit webhooks)", true, tracks.join(","));
      const listed = await livekitParticipants(`exam-${examId}`).catch((e) => ({ error: e.message }));
      const laptop = (listed.participants ?? []).find((p) => String(p.identity).startsWith(`${sessionId}:`));
      const sources = (laptop?.tracks ?? []).map((t) => `${t.source}:${t.type}`);
      check("the media server lists the laptop's published tracks", sources.length >= 2, JSON.stringify({ identity: laptop?.identity, sources, error: listed.error, rooms: listed.participants?.length }));
      writeFileSync(join(SHOTS, "livekit-participants.json"), JSON.stringify(listed, null, 2));
    }

    if (NETLOCK) {
      let [at, engaged] = await waitLock(sessionId, "engaged", "start");
      check("network lock engaged when the exam started", engaged.filters > 0, JSON.stringify(engaged));
      const summary = (await staff("GET", `/api/v1/sessions/${sessionId}`)).network;
      check("server sees the lock engaged", summary?.lock?.state === "engaged", JSON.stringify(summary));
      // Everything else is blocked for every program on the laptop, this test runner included.
      for (const url of ["https://www.google.com", "https://1.1.1.1"]) {
        const outside = await fetch(url, { signal: AbortSignal.timeout(8000) }).then(() => "open", () => "blocked");
        check(`other traffic is blocked while the lock is on (${url} from this laptop)`, outside === "blocked", outside);
      }
      if (livekit) {
        // The publisher told the lock where its media goes (LiveKit URL, ICE/TURN peers): it keeps flowing.
        const media = (await lockEvents(sessionId)).filter((p) => p.state === "engaged").map((p) => `${p.reason}:${p.endpoints}`);
        console.log(`  lock engagements: ${media.join(", ")}`);
        const before = await livekitIncoming();
        await sleep(20_000);
        const after = await livekitIncoming();
        const listed = await livekitParticipants(`exam-${examId}`).catch((e) => ({ error: e.message }));
        const laptop = (listed.participants ?? []).find((p) => String(p.identity).startsWith(`${sessionId}:`));
        const live = Object.values((await staff("GET", `/api/v1/sessions/${sessionId}`)).session.media?.tracks ?? {}).filter((t) => t.live).map((t) => `${t.kind}:${t.source}`);
        check("live media keeps flowing to the remote LiveKit server under the lock", (laptop?.tracks ?? []).length >= 2 && live.includes("laptop:camera") && (before === undefined || after > before),
          JSON.stringify({ livekit_incoming_bytes: { before, after, per_s: before === undefined ? null : Math.round((after - before) / 20) }, tracks: (laptop?.tracks ?? []).map((t) => t.source), server_live: live }));
      }
      // Tamper 1: an administrator removes the filters with the documented recovery command.
      console.log("  tamper: " + (sh(NETLOCK, ["--release"]) || "netlock-service --release"));
      let tampered;
      [at, tampered] = await waitLock(sessionId, "tampered", "filters_removed", at);
      check("removed filters reported as tampered", tampered.observations?.restored === true, JSON.stringify(tampered));
      [at] = await waitLock(sessionId, "engaged", "restored", at);
      // Tamper 2: a VPN-style split-default route.
      const gw = sh("powershell", ["-NoProfile", "-Command", "(Get-NetRoute -DestinationPrefix 0.0.0.0/0 | Sort-Object RouteMetric | Select-Object -First 1).NextHop"]);
      console.log("  tamper: route add 128.0.0.0/1 via " + gw + " -> " + sh("route", ["add", "128.0.0.0", "mask", "128.0.0.0", gw, "metric", "1"]));
      [at, tampered] = await waitLock(sessionId, "tampered", "routes_changed", at);
      check("a new default-like route reported as tampered", tampered.observations?.routes_added?.length > 0, JSON.stringify(tampered));
      console.log("  undo: " + sh("route", ["delete", "128.0.0.0", "mask", "128.0.0.0", gw]));
      [at] = await waitLock(sessionId, "engaged", "restored", at);
      // Tamper 3: the service is stopped mid-exam, then started again.
      console.log("  tamper: sc stop -> " + sh("sc.exe", ["stop", "PhoneProctorNetLock"]).split(/\r?\n/).find((l) => l.includes("STATE")));
      [at, tampered] = await waitLock(sessionId, "tampered", "service_stopped", at);
      check("stopped service reported as tampered", !!tampered, JSON.stringify(tampered));
      console.log("  undo: sc start -> " + sh("sc.exe", ["start", "PhoneProctorNetLock"]).split(/\r?\n/).find((l) => l.includes("STATE")));
      [at, engaged] = await waitLock(sessionId, "engaged", "start", at);
      check("the lock re-engaged after the service came back", engaged.filters > 0, JSON.stringify(engaged));
      // Held conditions become review episodes on the session (signals.ts); staff findings are the fallback.
      const episode = await until("NETWORK_LOCK_TAMPERED episode", async () => {
        const d = await staff("GET", `/api/v1/sessions/${sessionId}`);
        const e = (d.session.ai?.episodes ?? []).filter((x) => x.type === "NETWORK_LOCK_TAMPERED");
        if (e.length) return e;
        const f = await staff("GET", `/api/v1/findings?exam_id=${examId}`).catch(() => ({ items: [] }));
        const found = (f.items ?? []).filter((x) => x.type === "NETWORK_LOCK_TAMPERED");
        return found.length ? found : undefined;
      }, 60_000, 3000).catch((e) => e);
      const detail = await staff("GET", `/api/v1/sessions/${sessionId}`);
      writeFileSync(join(SHOTS, "netlock-server.json"), JSON.stringify({ network: detail.network, conditions: detail.session.signals?.conditions, episodes: episode instanceof Error ? String(episode) : episode, lock_events: await lockEvents(sessionId) }, null, 1));
      check("server raised NETWORK_LOCK_TAMPERED", !(episode instanceof Error), episode instanceof Error ? JSON.stringify(detail.session.signals?.conditions) : episode.map((e) => `${e.id} ${JSON.stringify(e.details ?? {})}`).join("; "));
    }

    // 7c (audit). The running-app audit reaches the staff queue.
    if (probes) await auditPhase({ probes, sessionId, examId, staff, until, check, sleep });
    if (AUDIT_ONLY) {
      await click("//button[normalize-space()='Submit exam']");
      await click("//dialog//button[normalize-space()='Submit exam']");
      await find("//*[contains(@class,'candidate-done')]", 60_000);
      await shot("audit-submitted");
      const ended = await until("session ENDED", async () => { const s = await staff("GET", `/api/v1/sessions/${sessionId}`); return s.session.desired === "ENDED" ? s : undefined; }, 30_000, 1000);
      check("session ended after submit", ended.session.desired === "ENDED");
      const queue = await staff("GET", `/api/v1/exams/${examId}/queue`);
      writeFileSync(join(SHOTS, "audit-queue.json"), JSON.stringify(queue.items.filter((i) => i.session_id === sessionId), null, 1));
      phoneAlive = false;
      writeFileSync(join(SHOTS, "result.json"), JSON.stringify({ ok: true, seconds: Math.round((Date.now() - started) / 1000), results, examId, sessionId }, null, 2));
      return;
    }

    // 7c. Every question type: photograph it, answer the interesting ones.
    const total = await js("return Number(((document.querySelector('.candidate-question-head span') || {}).textContent || '').match(/of ([0-9]+)/)?.[1] || 0)");
    check("v2 paper with every question type", total >= 15, String(total));
    const seenTypes = [];
    for (let n = 0; n < total; n++) {
      const head = await textOf("(//*[contains(@class,'candidate-question-head')]/span)[1]");
      const prompt = await textOf("//main//h2");
      const kind = await js(`const q = document.querySelector('.q-question'); if (!q) return 'v1';
        for (const [cls, name] of [['q-coding','coding'],['q-sql','sql'],['q-design','system_design'],['q-expression','math'],['q-blanks','fill_blanks'],['q-match','match'],['q-ordering','ordering'],['q-passage','passage']]) if (q.querySelector('.' + cls)) return name;
        return q.querySelector('input[type=checkbox]') ? 'mcq-multiple' : q.querySelector('input[type=radio]') ? 'mcq' : q.querySelector('textarea') ? 'text-long' : 'text';`);
      const id = prompt.includes("sum 1 + 2") ? "code2" : prompt.includes("parking lot") ? "lld1" : prompt.includes("indices of the two numbers") ? "code1"
        : prompt.includes("department") ? "sql1" : prompt.includes("URL shortener") ? "hld1" : prompt.includes("Differentiate") ? "math1" : kind;
      seenTypes.push(`${id}:${kind}`);
      console.log(`  ${head}: ${id} (${kind})`);
      // Coding and SQL run on the code runner (Linux only, windows-run.ps1 -RunnerUrl): without one they are skipped, said so.
      const runner = !!process.env.RUNNER_URL;
      if (!runner && (id === "code2" || id === "sql1")) console.log(`  ${id}: skipped (no code runner configured)`);
      if (id === "code2" && runner) {
        // CodeMirror: finish the starter, run the samples on the server, then use the terminal.
        await typeCode("Your code", "print(n * (n + 1) // 2)");
        await find("//*[contains(@class,'candidate-save-state')][contains(.,'Saved')]", 20_000);
        await click("//button[normalize-space()='Run sample tests']");
        const sample = await textOf("//*[contains(@class,'q-results')]", 90_000).catch(async () => textOf("//*[@role='alert']"));
        check("coding: Run on the server's sandbox passes the sample", /Sample s1: passed/.test(sample), sample.slice(0, 200));
        await click("//summary[normalize-space()='Terminal']");
        await click("//button[normalize-space()='Open terminal']");
        await find("//button[normalize-space()='Stop']", 60_000);
        await typeTerminal("10" + KEY.enter);
        const output = await until("terminal output", async () => { const t = await js("return document.querySelector('.q-xterm .xterm-rows')?.textContent || ''"); return /55/.test(t) && /exited with code 0/.test(t) ? t : undefined; }, 60_000, 1000);
        check("coding: the sandbox terminal ran the program interactively (xterm.js via the Rust relay)", true, output.replace(/\s+/g, " ").slice(0, 200));
        await shot(`q-${String(n + 1).padStart(2, "0")}-coding-terminal`);
      } else if (id === "sql1" && runner) {
        await typeCode("Your SQL", "SELECT d.name, count(e.id) AS n FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY d.name ORDER BY n DESC, d.name");
        await click("//button[normalize-space()='Run on sample data']");
        const verdict = await textOf("//*[contains(@class,'q-sql')]//*[@role='status']", 90_000);
        check("sql: the query runs on the sample data and matches", verdict.includes("Matches the expected result"), verdict.slice(0, 200));
        await click("//summary[normalize-space()='SQL console']");
        await click("//button[normalize-space()='Open SQL console']");
        await find("//button[normalize-space()='Stop']", 60_000);
        await typeTerminal("SELECT count(*) AS employees FROM emp;" + KEY.enter);
        // psql reading a pipe may hold its output until end of input: end the session to flush it.
        await sleep(4000);
        // The console now lives for the session (runner 015daff): end the input so it exits cleanly.
        await click("//button[normalize-space()='Send end of input']");
        // The console session (relay, server, runner) must run the typed statement and end cleanly; the
        // query's own output is recorded (the Postgres console prints it only if psql flushes it).
        const output = await until("SQL console session", async () => { const t = await js("return document.querySelector('.q-xterm .xterm-rows')?.textContent || ''"); return /exited with code 0/.test(t) ? t : undefined; }, 60_000, 1000);
        const answered = /\b3\b/.test(output.split("SELECT count")[1] || "");
        check("sql: the interactive SQL console ran the typed statement in the sandbox and ended cleanly", output.includes("SELECT count(*) AS employees FROM emp;"), output.replace(/\s+/g, " ").slice(0, 240));
        console.log(`  SQL console printed the query result: ${answered}`);
        writeFileSync(join(SHOTS, "sql-console.txt"), output);
        await shot(`q-${String(n + 1).padStart(2, "0")}-sql-console`);
      } else if (id === "hld1") {
        for (const [componentType, name] of [["client", "Browser"], ["lb", "Load balancer"], ["service", "URL service"], ["db", "Links DB"]]) {
          await wd("POST", `/element/${await find("//select[@aria-label='Component type']")}/value`, { text: componentType });
          await type("//input[@aria-label='Component name']", name);
          await click("//button[normalize-space()='Add component']");
        }
        await click("//button[normalize-space()='Connect']");
        await click("//*[@role='button'][starts-with(@aria-label,'Browser')]");
        await click("//*[@role='button'][starts-with(@aria-label,'Load balancer')]");
        await find("//*[contains(@class,'candidate-save-state')][contains(.,'Saved')]", 20_000);
        check("system design: components and an arrow drawn on the canvas", (await js("return document.querySelectorAll('.q-diagram-canvas .q-canvas-node').length + ':' + document.querySelectorAll('.q-diagram-canvas .q-edge').length")) === "4:1");
      } else if (id === "math1") {
        await type("//input[contains(@class,'mono')]", "2x sin(x) + x^2 cos(x)");
        await find("//*[@aria-label='How your expression reads']//*[contains(@class,'katex')]", 10_000);
      } else if (kind === "mcq") {
        await click("(//fieldset[contains(@class,'candidate-options')]//input)[1]");
      }
      if (!["code2", "sql1"].includes(id)) await shot(`q-${String(n + 1).padStart(2, "0")}-${id}`);
      // The screen-code badge must never cover a control (Phase 1 bug: it hid Submit exam).
      const overlap = await js(`const b = document.querySelector('[aria-label^="Screen code"]'); if (!b) return 'no badge';
        const r = b.getBoundingClientRect(); const hit = [...document.querySelectorAll('button, input, select, textarea, summary, [role=button], .cm-content')].filter((e) => { const c = e.getBoundingClientRect(); return c.width && c.height && c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top; });
        return hit.map((e) => e.textContent?.trim() || e.getAttribute('aria-label') || e.tagName).join('|');`);
      check(`screen code covers no control (question ${n + 1})`, overlap === "" || overlap === "no badge", overlap);
      if (n + 1 < total) await click("//button[normalize-space()='Next question']");
      await sleep(800);
    }
    writeFileSync(join(SHOTS, "question-types.json"), JSON.stringify(seenTypes, null, 2));
    await shot("07-last-question");

    // 7b. Lockdown (--lockdown-attack e2e/lockdown/attack-windows.ps1): try every way out for real.
    const lockdown = args["lockdown-attack"] ? { script: args["lockdown-attack"], shots: SHOTS, sessionId, examId, staff, check, until, wd, find, sleep } : undefined;
    const locked = lockdown ? await lockedPhase(lockdown) : undefined;
    if (locked?.recovery?.resumed && livekit) {
      // After a resume the publisher joins LiveKit again: a fresh media token from the server and a
      // new signalling and ICE connection, all of it through the network lock when it is on.
      const back = await until("media published again after the resume", async () => {
        const events = (await allEvents(sessionId)).filter((e) => (e.seq_no ?? e.seq) > locked.recovery.head).map((e) => e.payload ?? e);
        const stopped = events.findIndex((p) => p.event_type === "MEDIA_PUBLISHING" && !(p.sources ?? []).length);
        return stopped >= 0 && events.slice(stopped + 1).find((p) => p.event_type === "MEDIA_PUBLISHING" && (p.sources ?? []).length > 0);
      }, 60_000, 2000);
      const before = await livekitIncoming();
      await sleep(10_000);
      const after = await livekitIncoming();
      check(`media flows again after the resume${NETLOCK ? " (under the network lock)" : ""}`, before === undefined || after > before,
        JSON.stringify({ sources: back.sources, livekit_incoming_bytes: { before, after, per_s: before === undefined ? null : Math.round((after - before) / 10) } }));
    }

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
    if (NETLOCK) {
      const [, released] = await waitLock(sessionId, "released", "end");
      check("network lock released when the exam ended", released.available === true, JSON.stringify(released));
    }
    const expectedEvents = ["APP_INTEGRITY", "NETWORK_LOCK", "COMMAND_RECEIPT", "LIFECYCLE", "WARNING_DISPLAYED", ...(livekit ? ["MEDIA_PUBLISHING"] : [])];
    const events = await until("laptop events", async () => {
      const e = await staff("GET", `/api/v1/sessions/${sessionId}/events`);
      const types = new Set((e.items ?? e.events ?? []).map((x) => x.event_type ?? x.payload?.event_type ?? x.type));
      return expectedEvents.every((t) => types.has(t)) ? types : undefined;
    }, 30_000, 2000).catch((e) => e);
    check("journal events reached the server", events instanceof Set, events instanceof Set ? [...events].join(",") : String(events));
    // The whole journal and the server's own events, passed or not, to compare runs (lifecycle, leaves, lock).
    const final = await staff("GET", `/api/v1/sessions/${sessionId}`);
    writeFileSync(join(SHOTS, "session-events.json"), JSON.stringify({ session: final.session, commands: final.commands, server_events: final.server_events, events: await allEvents(sessionId) }, null, 1));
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
        const events = await allEvents(failSession);
        writeFileSync(join(SHOTS, "fail-session.json"), JSON.stringify({ session: detail.session, commands: detail.commands, server_events: detail.server_events, events }, null, 1));
      } catch (e) { console.log(`  session dump failed: ${e.message}`); }
    }
    throw error;
  } finally {
    stopProbes(probes);
    try { if (session) await wd("DELETE", `/session/${session}`); } catch { /* app may have exited */ }
    driver.kill();
    appProcess?.kill();
  }
}

main().then(() => { console.log("E2E OK"); process.exit(0); }).catch((e) => {
  console.error("E2E FAILED:", e.message);
  writeFileSync(join(SHOTS, "result.json"), JSON.stringify({ ok: false, error: e.message, results }, null, 2));
  process.exit(1);
});
