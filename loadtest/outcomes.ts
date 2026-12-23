/**
 * What the exam recorded, read from the control plane's own state (decrypted `control_state`, #91):
 * exam-clock credits and pending time by reason, queue items and system alarms (media outage,
 * gateway outage, AI worker), findings by type with their times, and clock/resume timeline events.
 * Used after a fault run to check credits, alarms and false flags end to end.
 *
 *   cd loadtest && DATABASE_URL=postgres://... node --import tsx outcomes.ts --exam EXAM_ID [--out outcomes.json]
 *
 * Same keyring as the server (development defaults unless SESSION_SECRET / CHECKPOINT_KEY are set).
 */
import { writeFileSync } from "node:fs";
import pg from "pg";
import { loadConfig } from "../server/src/config.js";
import { Keyring } from "../server/src/keyring.js";
import { openRow } from "../server/src/db/incremental.js";
import { args } from "./lib.js";

const a = args();
const cfg = loadConfig({ ...process.env, NODE_ENV: "development" });
const keys = Keyring.fromEnv(cfg as unknown as Parameters<typeof Keyring.fromEnv>[0]);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const want = ["examAttempts", "triageItems", "sessions"];
const rows = (await client.query("SELECT collection, key, body FROM control_state WHERE collection = ANY($1::text[])", [want])).rows as
  Array<{ collection: string; key: string; body: string }>;
await client.end();
const by: Record<string, any[]> = { examAttempts: [], triageItems: [], sessions: [] };
for (const row of rows) {
  const value = JSON.parse(openRow(keys, row.collection, row.key, row.body).json);
  for (const v of Array.isArray(value) ? value : [value]) by[row.collection].push(v);
}
const exam = a.exam;
const sessions = by.sessions.filter((s) => !exam || s.examId === exam);
const ids = new Set(sessions.map((s) => s.id));
const attempts = by.examAttempts.filter((x) => ids.has(x.sessionId));
const items = by.triageItems.filter((i) => !exam || i.examId === exam);

const group = <T>(list: T[], key: (x: T) => string, ms: (x: T) => number) => {
  const out: Record<string, { n: number; total_ms: number; max_ms: number; sessions: number }> = {};
  const seen: Record<string, Set<string>> = {};
  for (const x of list) {
    const k = key(x);
    const slot = out[k] ??= { n: 0, total_ms: 0, max_ms: 0, sessions: 0 };
    slot.n++; slot.total_ms += ms(x); slot.max_ms = Math.max(slot.max_ms, ms(x));
    (seen[k] ??= new Set()).add((x as any).sessionId);
    slot.sessions = seen[k].size;
  }
  return out;
};
const adjustments = attempts.flatMap((x) => (x.adjustments ?? []).map((adj: any) => ({ ...adj, sessionId: x.sessionId })));
const pending = attempts.flatMap((x) => (x.pendingCredits ?? []).map((p: any) => ({ ...p, sessionId: x.sessionId })));
const episodes = sessions.flatMap((s) => (s.ai?.episodes ?? []).map((e: any) => ({ session: s.id, type: e.type, detector: e.detector, source: e.source ?? "worker",
  started_at: e.startedAt, ended_at: e.endedAt ?? null, reason: e.details?.reason ?? null, stream: e.details?.stream ?? e.evidence?.[0]?.stream ?? null })));
const TIMELINE = new Set(["EXAM_CLOCK_STOPPED", "EXAM_CLOCK_ADJUSTED", "EXAM_CLOCK_CREDIT_DENIED", "EXAM_GATE_SET", "EXAM_GATE_CLEARED", "EXAM_OUTAGE_CONFIRMED",
  "EXAM_RECONNECT_WINDOW_ENDED", "EXAM_RESCAN_REQUIRED", "LAPTOP_AUTO_RESUMED", "DISCONNECTED", "RECONNECTED", "STREAM_LOST", "STREAM_RESTORED", "PHONE_LOST", "PHONE_RESTORED"]);
const timeline = sessions.flatMap((s) => (s.timeline ?? []).filter((e: any) => TIMELINE.has(e.event_type))
  .map((e: any) => ({ session: s.id, at: e.at, event_type: e.event_type, reason: e.details?.reason ?? e.details?.source ?? null, credited_ms: e.details?.credited_ms ?? null })));
const count = (list: any[], key: (x: any) => string) => list.reduce((acc: Record<string, number>, x) => { acc[key(x)] = (acc[key(x)] ?? 0) + 1; return acc; }, {});

const report = {
  exam, at: Date.now(), sessions: sessions.length, attempts: attempts.length,
  submitted: attempts.filter((x) => x.receipt).length,
  credited: { sessions: attempts.filter((x) => (x.creditedMs ?? 0) > 0).length, total_ms: attempts.reduce((s, x) => s + (x.creditedMs ?? 0), 0),
    by_reason: group(adjustments, (x) => `${x.reason}${x.approvedBy ? ":approved" : ""}${x.capReached ? ":cap" : ""}`, (x) => x.creditedMs) },
  pending: group(pending, (x) => x.reason, (x) => x.ms),
  open_holds: count(attempts.filter((x) => x.hold), (x) => x.hold.reason),
  gates: count(attempts.flatMap((x) => Object.keys(x.gates ?? {}).map((g) => ({ g }))), (x) => x.g),
  observed: count(sessions, (s) => s.observed ?? "?"),
  queue: {
    by_kind_status: count(items, (i) => `${i.kind}:${i.status}`),
    types: count(items.flatMap((i) => i.types.map((t: string) => ({ t }))), (x) => x.t),
    system: items.filter((i) => i.kind === "system").map((i) => ({ id: i.id, types: i.types, severity: i.severity, status: i.status, reason: i.reason,
      alarm: i.alarm ?? null, created_at: i.createdAt, updated_at: i.updatedAt })),
    clock_reviews: items.filter((i) => i.review).map((i) => ({ session: i.sessionId, status: i.status, review: i.review, created_at: i.createdAt })),
  },
  findings: { by_type: count(episodes, (e) => e.type), episodes },
  timeline: { by_type: count(timeline, (e) => `${e.event_type}${e.reason ? ":" + e.reason : ""}`), events: timeline },
};
const text = JSON.stringify(report);
if (a.out) writeFileSync(a.out, text);
const { episodes: _e, ...findings } = report.findings;
const { events: _t, ...tl } = report.timeline;
console.log(JSON.stringify({ ...report, findings, timeline: tl }, null, 1));
