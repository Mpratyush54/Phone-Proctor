/**
 * The lockdown part of the desktop e2e (run-e2e.mjs --lockdown-attack <attack script>).
 *
 * While the exam runs: the server has the `engaged` event; every shortcut out of the exam window is
 * tried on the real desktop (e2e/lockdown/attack-windows.ps1 with SendInput) and must leave the app
 * in front; apps launched by themselves are pushed back; typing still reaches the exam page; the
 * server records the attempts as LOCKDOWN events and a LOCKDOWN_ATTEMPT finding.
 * After submit: the server has `released` (ended) and the desktop is free again.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Asynchronous on purpose: the simulated phone's heartbeat runs in this process and must keep
// going while an attack runs (a blocked event loop paused the exam: phone not connected).
const execFileAsync = promisify(execFile);
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { headSeq, leaveRecovery, sinceSeq } from "./leave-recovery.mjs";

const APP_PROCESS = "phone-proctor-exam";

async function allEvents(staff, sessionId) {
  const items = [];
  for (let cursor = 0; ; ) {
    const page = await staff("GET", `/api/v1/sessions/${sessionId}/events?cursor=${cursor}`);
    const batch = page.items ?? [];
    items.push(...batch);
    if (batch.length < 100) return items;
    cursor = page.next_cursor;
  }
}

async function lockdownEvents(staff, sessionId) {
  return (await allEvents(staff, sessionId)).map((e) => e.payload ?? e).filter((p) => p?.event_type === "LOCKDOWN");
}

/** attack-windows.ps1 (SendInput) or attack-linux.sh (xdotool); both write the same JSON. */
async function attack(script, expect, shots, prefix, typeText = "") {
  const out = join(shots, `${prefix}.json`);
  const [command, argv] = script.endsWith(".sh")
    ? ["bash", [script, "--target", APP_PROCESS, "--expect", expect, "--shots", shots, "--out", out, "--prefix", prefix, ...(typeText ? ["--type", typeText] : [])]]
    : ["powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Target", APP_PROCESS, "-Expect", expect, "-Shots", shots, "-Out", out, "-Prefix", prefix, ...(typeText ? ["-TypeText", typeText] : [])]];
  let log = "";
  try { log = (await execFileAsync(command, argv, { encoding: "utf8", maxBuffer: 16 << 20 })).stdout; } catch (e) { log = String(e.stdout ?? e.message); }
  console.log(log.split(/\r?\n/).filter(Boolean).map((l) => "  " + l).join("\n"));
  return JSON.parse(readFileSync(out, "utf8").replace(/^﻿/, ""));
}

/** While the exam runs (both answers saved). */
export async function lockedPhase({ script, shots, sessionId, examId, staff, check, until, wd, find, sleep }) {
  const engaged = await until("LOCKDOWN engaged on the server", async () => {
    const events = await lockdownEvents(staff, sessionId);
    return events.find((e) => e.action === "engaged") ?? (events.find((e) => e.action === "unavailable") ? { unavailable: events } : undefined);
  }, 60_000, 2000);
  check("lockdown engaged while the exam runs", engaged.action === "engaged", JSON.stringify(engaged).slice(0, 200));

  // Focus the answer box, then attack. The typed text goes through the real keyboard path.
  // The paper may end on any question type: step back until a plain answer box is shown.
  const plainBox = "//textarea[not(ancestor::*[contains(@class,'q-xterm') or contains(@class,'cm-editor')])]";
  for (let i = 0; i < 30 && !(await wd("POST", "/elements", { using: "xpath", value: plainBox })).length; i++) {
    const previous = await find("//button[normalize-space()='Previous']");
    await wd("POST", `/element/${previous}/click`, {});
    await sleep(600);
  }
  const box = await find(plainBox);
  await wd("POST", `/element/${box}/click`, {});
  const head = headSeq(await allEvents(staff, sessionId));
  const result = await attack(script, "locked", shots, "lockdown-locked", " LOCKTYPED");
  const failures = result.results.filter((r) => !r.ok).map((r) => `${r.name} => ${r.detail}`);
  // An app that held the front long enough for the leave detection is a leave: the laptop stops
  // observing (DEGRADED) and only an invigilator brings the exam back (leave-recovery.mjs).
  await sleep(2000);
  let resumed;
  const recovery = await until("the exam back after the forced apps", async () => {
    const { session } = await staff("GET", `/api/v1/sessions/${sessionId}`);
    const step = leaveRecovery(session, sinceSeq(await allEvents(staff, sessionId), head), resumed);
    if (step.action === "resume") {
      console.log(`  the laptop registered a leave (DEGRADED): resuming as the invigilator would (control generation ${step.generation})`);
      await staff("POST", `/api/v1/sessions/${sessionId}/commands`, { type: "EXAM_RESUME", idempotency_key: `leave-resume-${sessionId}-${step.generation}`,
        body: { expected_control_generation: step.generation } });
      resumed = step.generation;
      return undefined;
    }
    return step.action === "done" ? { leave: step.leave, resumed: resumed !== undefined, head } : undefined;
  }, 120_000, 1000);
  check("forced apps: a registered leave is reported, and the exam comes back once resumed", !recovery.leave || recovery.resumed, JSON.stringify(recovery));
  await find(plainBox, 60_000);
  const typed = await wd("POST", "/execute/sync", { script: "return [...document.querySelectorAll('textarea')].map((t) => t.value).join(' ')", args: [] });
  check("typing reaches the exam page while locked", String(typed).includes("LOCKTYPED"), String(typed).slice(-60));
  await find("//*[contains(@class,'candidate-save-state')][contains(.,'Saved')]", 20_000);

  const report = await until("LOCKDOWN attempts on the server", async () => {
    const events = await lockdownEvents(staff, sessionId);
    const blocked = events.filter((e) => e.action === "blocked");
    const attempts = blocked.reduce((n, e) => n + (e.attempts ?? 0), 0);
    const keys = [...new Set(blocked.flatMap((e) => e.keys ?? []))].sort();
    const returned = events.filter((e) => e.action === "returned").reduce((n, e) => n + (e.count ?? 0), 0);
    // Swallowed, not merely pulled back: the server must hold the blocked shortcuts themselves.
    const must = ["windows_key", "alt_tab", "task_manager", "task_view", "search", "show_desktop", "print_screen"];
    return attempts >= 20 && returned >= 2 && must.every((k) => keys.includes(k)) ? { attempts, keys, returned } : undefined;
  }, 30_000, 2000).catch((e) => ({ error: e.message }));
  console.log(`  server lockdown events: ${JSON.stringify(await lockdownEvents(staff, sessionId).catch(() => []))}`.slice(0, 2000));
  check(`every way out blocked (${result.results.length} checks)`, result.failed === 0, failures.join("; "));
  check("attempts reported to the server", !report.error, JSON.stringify(report));
  // Automatic findings (episodes) reach invigilators through the triage queue.
  const findings = await until("LOCKDOWN_ATTEMPT finding in the triage queue", async () => {
    const found = [];
    const walk = (value) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") {
        if (value.type === "LOCKDOWN_ATTEMPT") found.push(value);
        Object.values(value).forEach(walk);
      }
    };
    // Episodes are kept on the session (session.ai.episodes) and listed in the triage queue.
    walk((await staff("GET", `/api/v1/sessions/${sessionId}`)).session?.ai?.episodes);
    for (const status of ["open", "resolved"]) walk(await staff("GET", `/api/v1/exams/${examId}/queue?status=${status}`));
    return found.length ? found : undefined;
  }, 30_000, 2000).catch((e) => ({ error: e.message }));
  check("LOCKDOWN_ATTEMPT finding raised", Array.isArray(findings), JSON.stringify(findings).slice(0, 600));
  return { report, findings, recovery };
}

/** After submit: released, and the desktop is free. */
export async function releasedPhase({ script, shots, sessionId, staff, check, until }) {
  const released = await until("LOCKDOWN released on the server", async () => {
    const events = await lockdownEvents(staff, sessionId);
    return events.find((e) => e.action === "released");
  }, 30_000, 2000).catch((e) => ({ error: e.message }));
  check("lock released when the exam ended", released.reason === "ended", JSON.stringify(released));
  const result = await attack(script, "free", shots, "lockdown-free");
  check("desktop free after the exam", result.failed === 0, result.results.map((r) => `${r.name}=${r.ok}`).join("; "));
}
