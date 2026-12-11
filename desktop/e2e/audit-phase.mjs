/**
 * Running-app audit phase of the desktop e2e (docs/desktop-app/integrity-audit-spec.md).
 *
 * `--audit-probe <exe>`: a small unsigned program that exits on its own (an argument in seconds).
 * Before the app starts, one copy runs as `pp-unsigned-probe.exe` (an unsigned app); once the exam
 * runs, a second copy starts as `discord.exe` (a name on the block list). The real app must report
 * both in its integrity hints, and the server must open UNSIGNED_APP and BLOCKED_APP review items in
 * the staff queue for this session, without touching the exam. Every probe is stopped at the end.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** Copies of the probe under the names the phase needs, in a folder of their own. */
export function prepareProbes(probe) {
  const dir = join(dirname(probe), "audit-probes");
  mkdirSync(dir, { recursive: true });
  const unsigned = join(dir, "pp-unsigned-probe.exe");
  const blocked = join(dir, "discord.exe");
  copyFileSync(probe, unsigned);
  copyFileSync(probe, blocked);
  return { unsigned, blocked, running: [] };
}

/** Start one probe, hidden, for at most `seconds` (it exits by itself even if this script dies). */
export function startProbe(probes, path, seconds = 240) {
  const child = spawn(path, [String(seconds)], { stdio: "ignore", windowsHide: true, detached: false });
  probes.running.push(child);
  return child;
}

export function stopProbes(probes) {
  for (const child of probes?.running ?? []) {
    try { child.kill(); } catch { /* already gone */ }
  }
}

/**
 * During the exam: start the block-listed probe, then wait until the server holds both findings and
 * the staff queue lists a review item for each. Returns what was found.
 */
export async function auditPhase({ probes, sessionId, examId, staff, until, check, sleep }) {
  startProbe(probes, probes.blocked);
  const findings = await until("UNSIGNED_APP and BLOCKED_APP findings for the probes", async () => {
    const queue = await staff("GET", `/api/v1/exams/${examId}/queue`);
    const mine = (queue.items ?? []).filter((i) => i.session_id === sessionId);
    const all = mine.flatMap((i) => i.findings);
    const unsigned = all.find((f) => f.type === "UNSIGNED_APP" && (f.details?.unsigned ?? []).includes("pp-unsigned-probe.exe"));
    const blocked = all.find((f) => f.type === "BLOCKED_APP" && (f.details?.apps ?? []).includes("discord.exe"));
    return unsigned && blocked ? { unsigned, blocked, items: mine } : undefined;
  }, 150_000, 3000);
  check("unsigned app started before the exam reached the staff queue (UNSIGNED_APP)", true, JSON.stringify(findings.unsigned.details));
  check("block-listed app started during the exam reached the staff queue (BLOCKED_APP)", true, JSON.stringify(findings.blocked.details));
  const severities = findings.items.filter((i) => i.types.some((t) => t === "UNSIGNED_APP" || t === "BLOCKED_APP")).map((i) => i.severity);
  check("the items are review items, not automatic results", severities.every((s) => s === "medium" || s === "high"), severities.join(","));
  const detail = await staff("GET", `/api/v1/sessions/${sessionId}`);
  check("the exam keeps running", detail.session.desired === "IN_EXAM", detail.session.desired);
  // The hint keeps app names, publisher, signature state and folder kind only: never a path.
  const events = await staff("GET", `/api/v1/sessions/${sessionId}/events`);
  const hints = (events.items ?? events.events ?? []).filter((e) => (e.event_type ?? e.payload?.event_type) === "INTEGRITY_HINT");
  const text = JSON.stringify(hints);
  check("integrity hints carry no file paths", !/[A-Za-z]:\\\\|audit-probes/.test(text), `${hints.length} hints`);
  stopProbes(probes);
  await sleep(500);
  return findings;
}
