import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { startGateway } from "../src/gateway.js";
import { Store } from "../src/store.js";
import { FINDING_LABELS, FINDING_TYPES, RISK, WORKER_FINDING_TYPES, findingSchema } from "../src/triage.js";
import { LOCKDOWN_MERGE_MS, lockdownAssistive, noteLockdownEvent, prepareLockdownEvent } from "../src/signals.js";
import { policySchema, SECURE_DEFAULT_POLICY } from "../src/validation.js";
import { grantConsent } from "./helpers/consent.js";

// In-memory stores only (like integrity.test.ts): these fixtures are never written to PostgreSQL.
delete process.env.DATABASE_URL;

/**
 * Windows exam lockdown (desktop app): the `lockdown` policy flag reaches the laptop in the gateway's
 * resumed message, and the laptop's LOCKDOWN events (blocked shortcuts, forced returns, the secure
 * desktop, an unavailable lock) become LOCKDOWN_ATTEMPT and LOCKDOWN_UNAVAILABLE findings.
 */

function fixture(policy: Record<string, unknown> = { ...SECURE_DEFAULT_POLICY }, consent = true) {
  const store = new Store();
  const { orgId, userId } = store.seedDev();
  const ctx = store.lookupStaff(store.createStaffSession(orgId, userId).raw)!;
  const exam = store.createExam(ctx, "LOCK", "Lockdown exam", policy);
  store.importRoster(ctx, exam.id, [{ student_external_id: "s1", display_name: "Candidate 1" }]);
  store.openExam(ctx, exam.id);
  const enrollment = [...store.enrollments.values()][0];
  const laptop = store.redeemEnrollment(store.issueToken(ctx, enrollment.id).token, "fp-1");
  const session = store.sessions.get(laptop.session_id)!;
  session.connectivity = "online";
  if (consent) grantConsent(store, session.id, laptop.device_credential_id);
  session.desired = session.observed = "IN_EXAM";
  return { store, ctx, exam, session, laptop };
}

let seq = 0;
function ingest(f: ReturnType<typeof fixture>, payload: Record<string, unknown>) {
  seq += 1;
  return f.store.ingestEvent(f.session.id, (f.store.cursors.get(f.session.id) ?? 0) + 1, `lock-${seq}-${randomUUID()}`, "b".repeat(64),
    { event_type: "LOCKDOWN", capability: "workspace", observed_at: Date.now() / 1000, ...payload });
}
const episodes = (f: ReturnType<typeof fixture>, type: string) => (f.store.sessions.get(f.session.id)!.ai?.episodes ?? []).filter((e) => e.type === type);
const storedPayloads = (f: ReturnType<typeof fixture>) => f.store.events.filter((e) => e.sessionId === f.session.id).map((e) => e.payload as Record<string, unknown>);

// ---------------------------------------------------------------- policy

test("lockdown is on in the secure default policy, validated, and off for an older policy without it", () => {
  assert.equal(SECURE_DEFAULT_POLICY.lockdown, true);
  assert.equal(policySchema.safeParse(SECURE_DEFAULT_POLICY).success, true);
  assert.equal(policySchema.safeParse({ capabilities: { lockdown: true, lockdown_assistive: ["narrator"] } }).success, true);
  assert.equal(policySchema.safeParse({ lockdown: "yes" }).success, false);
  assert.equal(policySchema.safeParse({ lockdown_assistive: ["screen_reader"] }).success, false);
  assert.equal(policySchema.safeParse({ lockdown_assistive: ["narrator", "narrator"] }).success, false);
  const fresh = fixture();
  assert.equal(fresh.store.capturePolicy(fresh.exam.id).lockdown, true);
  assert.deepEqual(fresh.store.capturePolicy(fresh.exam.id).lockdownAssistive, ["narrator", "magnifier", "on_screen_keyboard"]);
  const older = fixture({ camera: true, screen: true });
  assert.equal(older.store.capturePolicy(older.exam.id).lockdown, false);
  const narratorOnly = fixture({ capabilities: { camera: true, lockdown: true, lockdown_assistive: ["narrator"] } });
  assert.deepEqual(narratorOnly.store.capturePolicy(narratorOnly.exam.id).lockdownAssistive, ["narrator"]);
  assert.deepEqual(lockdownAssistive([]), []);
  assert.deepEqual(lockdownAssistive(["magnifier", "bogus"]), ["magnifier"]);
});

test("the policy contract and the OpenAPI finding types list lockdown", () => {
  for (const path of ["../../contracts/v1/policy.schema.json", "../../contracts/v1/schemas/policy.schema.json"]) {
    const schema = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
    assert.equal(schema.properties.capabilities.properties.lockdown.type, "boolean");
    assert.deepEqual(schema.properties.capabilities.properties.lockdown_assistive.items.enum, ["narrator", "magnifier", "on_screen_keyboard"]);
  }
  const openapi = readFileSync(new URL("../../contracts/v1/openapi.yaml", import.meta.url), "utf8");
  for (const type of ["LOCKDOWN_ATTEMPT", "LOCKDOWN_UNAVAILABLE", "APPS_LEFT_OPEN"]) {
    assert.match(openapi, new RegExp(`enum: \\[[^\\]]*\\b${type}\\b`));
    assert.ok((FINDING_TYPES as readonly string[]).includes(type));
    assert.ok(!(WORKER_FINDING_TYPES as readonly string[]).includes(type), "the AI worker cannot report it");
    assert.ok(RISK.severity[type as "LOCKDOWN_ATTEMPT"].weight > 0 && !RISK.severity[type as "LOCKDOWN_ATTEMPT"].immediate);
    assert.doesNotMatch(FINDING_LABELS[type as "LOCKDOWN_ATTEMPT"], /cheat|suspicious|violation|fraud/i);
  }
  const worker = { finding_id: "finding-001", episode_id: "episode-001", session_id: "00000000-0000-4000-8000-000000000000", type: "LOCKDOWN_ATTEMPT",
    phase: "instant", confidence: 1, started_at: Date.now(), detector: { name: "x", version: "1" } };
  assert.equal(findingSchema.safeParse(worker).success, false);
});

// ---------------------------------------------------------------- events

test("blocked shortcuts, forced returns and Ctrl+Alt+Del become one LOCKDOWN_ATTEMPT episode with totals", () => {
  const f = fixture();
  ingest(f, { action: "engaged", assistive: ["narrator"] });
  assert.equal(episodes(f, "LOCKDOWN_ATTEMPT").length, 0, "engaging is timeline only");
  ingest(f, { action: "blocked", attempts: 3, keys: ["alt_tab", "windows_key"] });
  ingest(f, { action: "returned", count: 1 });
  ingest(f, { action: "secure_desktop", count: 1, ctrl_alt_del: 1 });
  ingest(f, { action: "blocked", attempts: 1, keys: ["task_manager"] });
  const [episode, ...rest] = episodes(f, "LOCKDOWN_ATTEMPT");
  assert.equal(rest.length, 0);
  assert.equal(episode.source, "laptop");
  assert.deepEqual(episode.details, { attempts: 4, keys: ["alt_tab", "task_manager", "windows_key"], returns: 1, secure_desktop: 1, ctrl_alt_del: 1 });
});

test("attempts more than 2 minutes apart are separate episodes", () => {
  const f = fixture();
  const t = Date.now();
  noteLockdownEvent(f.store, f.session.id, { action: "blocked", attempts: 1, keys: ["alt_tab"] }, t);
  noteLockdownEvent(f.store, f.session.id, { action: "blocked", attempts: 1, keys: ["alt_tab"] }, t + 60_000);
  assert.equal(episodes(f, "LOCKDOWN_ATTEMPT").length, 1);
  noteLockdownEvent(f.store, f.session.id, { action: "blocked", attempts: 1, keys: ["alt_tab"] }, t + 60_000 + LOCKDOWN_MERGE_MS + 1);
  assert.equal(episodes(f, "LOCKDOWN_ATTEMPT").length, 2);
});

test("an unavailable lock is a LOCKDOWN_UNAVAILABLE finding with its reason", () => {
  const f = fixture();
  ingest(f, { action: "unavailable", reason: "hook_refused" });
  const [episode] = episodes(f, "LOCKDOWN_UNAVAILABLE");
  assert.deepEqual(episode.details, { reason: "hook_refused" });
  ingest(f, { action: "unavailable", reason: "something new" });
  assert.deepEqual(episodes(f, "LOCKDOWN_UNAVAILABLE")[1].details, { reason: "other" });
});

test("nothing is raised outside the live exam (paused, ended, not started)", () => {
  for (const state of ["PAUSED", "ENDED", "READY"] as const) {
    const f = fixture();
    f.session.desired = state;
    ingest(f, { action: "blocked", attempts: 2, keys: ["alt_tab"] });
    ingest(f, { action: "unavailable", reason: "hook_refused" });
    assert.equal(episodes(f, "LOCKDOWN_ATTEMPT").length + episodes(f, "LOCKDOWN_UNAVAILABLE").length, 0, state);
  }
});

test("the server keeps only known fields and values, and nothing without integrity consent", () => {
  const f = fixture();
  ingest(f, { action: "blocked", attempts: 2, keys: ["alt_tab", "typed: hello"], window_title: "Bank - private", vk: [65, 66] });
  const kept = storedPayloads(f).at(-1)!;
  assert.deepEqual({ ...kept, observed_at: 0 }, { event_type: "LOCKDOWN", capability: "workspace", action: "blocked", attempts: 2, keys: ["alt_tab"], observed_at: 0 });
  const prepared = prepareLockdownEvent(f.store, f.session.id, { event_type: "LOCKDOWN", action: "nonsense", attempts: 5 });
  assert.deepEqual(prepared, { payload: { event_type: "LOCKDOWN", capability: "workspace", action: "unknown" }, apply: false });
  assert.equal(prepareLockdownEvent(f.store, f.session.id, { event_type: "LOCKDOWN", action: "blocked", attempts: -3 }).payload.attempts, 0);

  const without = fixture(SECURE_DEFAULT_POLICY, false);
  ingest(without, { action: "blocked", attempts: 2, keys: ["alt_tab"] });
  assert.deepEqual(storedPayloads(without).at(-1), { event_type: "LOCKDOWN", withheld: "no_consent" });
  assert.equal(episodes(without, "LOCKDOWN_ATTEMPT").length, 0);
});

// ---------------------------------------------------------------- virtual desktops and other apps

test("switches to another virtual desktop are counted on the LOCKDOWN_ATTEMPT episode", () => {
  const f = fixture();
  ingest(f, { action: "returned", count: 3, virtual_desktop: 2 });
  ingest(f, { action: "returned", count: 1, virtual_desktop: 9 });
  const kept = storedPayloads(f).at(-1)!;
  assert.equal(kept.virtual_desktop, 1, "never more than the returns it is part of");
  const [episode] = episodes(f, "LOCKDOWN_ATTEMPT");
  assert.deepEqual(episode.details, { attempts: 0, keys: [], returns: 4, secure_desktop: 0, ctrl_alt_del: 0, virtual_desktop: 3 });
  ingest(f, { action: "returned", count: 1 });
  assert.equal(storedPayloads(f).at(-1)!.virtual_desktop, undefined, "an older app's event is unchanged");
});

test("other_apps keeps app names only, and apps left open before the exam are a finding once it is live", () => {
  const f = fixture();
  f.session.desired = "READY";
  ingest(f, { action: "other_apps", outcome: "closed", apps: ["notepad", "File Explorer"], left_open: [], titles: ["secret.docx"] });
  assert.deepEqual({ ...storedPayloads(f).at(-1)!, observed_at: 0 },
    { event_type: "LOCKDOWN", capability: "workspace", action: "other_apps", outcome: "closed", apps: ["File Explorer", "notepad"], left_open: [], observed_at: 0 });
  assert.equal(episodes(f, "APPS_LEFT_OPEN").length, 0, "closed: nothing for staff to look at");

  ingest(f, { action: "other_apps", outcome: "left_open", apps: ["tool", "x\u0000y"], left_open: ["tool", 42, "tool"] });
  assert.deepEqual(storedPayloads(f).at(-1)!.left_open, ["tool"]);
  assert.equal(episodes(f, "APPS_LEFT_OPEN").length, 0, "not live yet: kept for the start");
  f.session.desired = "IN_EXAM";
  ingest(f, { action: "engaged", assistive: [] });
  const [episode, ...rest] = episodes(f, "APPS_LEFT_OPEN");
  assert.equal(rest.length, 0);
  assert.deepEqual(episode.details, { apps: ["tool"] });
  assert.equal(episode.source, "laptop");
  ingest(f, { action: "engaged", assistive: [] });
  assert.equal(episodes(f, "APPS_LEFT_OPEN").length, 1, "raised once");
  // A new app left open (the exam window waited, the candidate answered again) is raised again.
  ingest(f, { action: "other_apps", outcome: "left_open", apps: ["chat"], left_open: ["chat", "tool"] });
  assert.deepEqual(episodes(f, "APPS_LEFT_OPEN").at(-1)!.details, { apps: ["chat", "tool"] });
  assert.equal(prepareLockdownEvent(f.store, f.session.id, { event_type: "LOCKDOWN", action: "other_apps", outcome: "bogus" }).payload.outcome, "unknown");
  assert.match(FINDING_LABELS.APPS_LEFT_OPEN, /left other apps open/);
});

// ---------------------------------------------------------------- gateway

function listen(server: http.Server) {
  return new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("address");
    resolve(`ws://127.0.0.1:${address.port}`);
  }));
}

async function resumed(policy: Record<string, unknown>) {
  const f = fixture(policy);
  const server = startGateway(f.store, { listen: false });
  const url = await listen(server);
  const ws = new WebSocket(url);
  try {
    await new Promise((r) => ws.once("open", r));
    const recv = () => new Promise<Record<string, any>>((resolve) => ws.once("message", (d) => resolve(JSON.parse(String(d)))));
    ws.send(JSON.stringify({ v: 1, type: "hello", msg_id: "1", ts: "2026-01-01T00:00:00Z", payload: { device_credential_id: f.laptop.device_credential_id, session_id: f.laptop.session_id } }));
    assert.equal((await recv()).type, "hello-ok");
    ws.send(JSON.stringify({ v: 1, type: "resume", msg_id: "2", ts: "2026-01-01T00:00:00Z", payload: { device_credential_id: f.laptop.device_credential_id,
      refresh_token: f.laptop.refresh_token, session_id: f.laptop.session_id, last_acked_seq: 0 } }));
    const message = await recv();
    assert.equal(message.type, "resumed");
    ws.send(JSON.stringify({ v: 1, type: "event", seq_no: 1, batch_id: `lock-gw-${randomUUID()}`, payload_hash: "c".repeat(64),
      payload: { event_type: "LOCKDOWN", capability: "workspace", action: "blocked", attempts: 1, keys: ["windows_key"] } }));
    assert.equal((await recv()).type, "ack");
    return { payload: message.payload, f };
  } finally {
    ws.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test("the gateway's resumed message tells the laptop to lock, and a LOCKDOWN event over the socket raises the finding", async () => {
  const on = await resumed({ ...SECURE_DEFAULT_POLICY });
  assert.equal(on.payload.lockdown_enabled, true);
  assert.deepEqual(on.payload.lockdown_assistive, ["narrator", "magnifier", "on_screen_keyboard"]);
  assert.equal(episodes(on.f, "LOCKDOWN_ATTEMPT").length, 1);
  const off = await resumed({ camera: true, lockdown: false });
  assert.equal(off.payload.lockdown_enabled, false);
});
