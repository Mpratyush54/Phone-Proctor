/**
 * Pipeline latency observer for injected events (pairs with media.py --inject).
 *
 *   npx tsx latency.ts --fixture fixture.json --inject inject.json --out out/latency.jsonl [--duration 900]
 *   npx tsx latency.ts --plan --fixture fixture.json --every 120 --first 90 --count 10 --kind face_absent \
 *       --duration-s 25 --indices 0,1,2 > inject.json      (writes an injection plan)
 *
 * As a staff console would: one /console socket subscribed to exam.queue; on every `changed` hint it
 * re-reads GET /exams/:id/queue. For each injection it records
 *   flag_started_at  the worker's first sample showing the condition (AI_FLAG started_at, worker clock)
 *   stored_at        the queue item's created_at/updated_at carrying that type (control-plane clock)
 *   console_at       when this console's re-read after a push hint first showed it (observer clock)
 * The publish time of the first switched frame comes from the media log (kind=inject, phase=start).
 */
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import { args, request, sleep, Jsonl } from "./lib.js";

const a = args();
const fixture = JSON.parse(readFileSync(a.fixture || "fixture.json", "utf8"));
const api: string = a.api || fixture.api;
const gateway: string = a.gateway || fixture.gateway;

if (a.plan) {
  const every = Number(a.every || 120) * 1000, first = Number(a.first || 90) * 1000, n = Number(a.count || 10);
  const indices = (a.indices || "0").split(",").map(Number);
  const start = Number(a.start || Date.now());
  const plan = Array.from({ length: n }, (_, k) => ({ index: indices[k % indices.length], at: start + first + k * every,
    kind: (a.kind || "face_absent").split(",")[k % (a.kind || "face_absent").split(",").length], duration: Number(a["duration-s"] || 25) }));
  console.log(JSON.stringify(plan, null, 1));
  process.exit(0);
}

const plan: { index: number; at: number; kind: string; duration: number }[] = JSON.parse(readFileSync(a.inject, "utf8"));
const out = new Jsonl(a.out || "out/latency.jsonl");
const staff = fixture.consoles[fixture.consoles.length - 1] || fixture.staff;
const H = { cookie: staff.cookie };
const TYPE: Record<string, string> = { face_absent: "FACE_ABSENT", two_faces: "MULTIPLE_FACES" };
const pending = plan.map(({ kind, ...p }) => ({ ...p, event: kind, session: fixture.candidates[p.index].session_id as string, type: TYPE[kind],
  flag_started_at: 0, stored_at: 0, console_at: 0, flag_seen_at: 0 }));
const end = Date.now() + Number(a.duration || 3600) * 1000;
let reads = 0, hints = 0;

async function readQueue(viaHint: boolean) {
  const r = await request(api, "GET", `/api/v1/exams/${fixture.exam_id}/queue`, { headers: H }).catch(() => undefined);
  reads++;
  if (r?.status !== 200) return;
  const t = Date.now();
  for (const p of pending) {
    if (p.console_at || t < p.at) continue;
    const item = r.body.items.find((i: any) => i.session_id === p.session && i.types?.includes(p.type) && Math.max(i.created_at, i.updated_at) >= p.at - 2000);
    if (item) {
      p.stored_at = item.types.length > 1 || item.updated_at > item.created_at ? item.updated_at : item.created_at;
      if (viaHint) p.console_at = t;
    }
  }
}

async function pollFlags() {
  while (Date.now() < end) {
    const t = Date.now();
    const active = pending.filter((p) => t >= p.at && t <= p.at + (p.duration + 60) * 1000 && !p.flag_seen_at);
    for (const p of active) {
      const r = await request(api, "GET", `/api/v1/sessions/${p.session}`, { headers: H }).catch(() => undefined);
      const flag = r?.body?.server_events?.find((e: any) => e.event_type === "AI_FLAG" && e.details?.type === p.type && e.details?.phase !== "end" && e.details?.started_at >= p.at - 2000);
      if (flag) { p.flag_started_at = flag.details.started_at; p.flag_seen_at = Date.now(); }
    }
    for (const p of pending) {
      if ((p.console_at && p.flag_seen_at) || Date.now() > p.at + (p.duration + 90) * 1000) {
        if (!(p as any).written) { (p as any).written = true; out.write({ kind: "latency", ...p }); }
      }
    }
    await sleep(250);
  }
}

function consoleSocket() {
  const ws = new WebSocket(`${gateway}/console`, { headers: { cookie: staff.cookie } });
  ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", topic: "exam.queue", exam_id: fixture.exam_id })));
  ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.topic === "exam.queue" && m.type === "changed") { hints++; void readQueue(true); } });
  ws.on("close", () => { if (Date.now() < end) setTimeout(consoleSocket, 1000); });
  ws.on("error", () => undefined);
}

consoleSocket();
setInterval(() => out.write({ kind: "observer", hints, reads }), 30_000).unref();
await pollFlags();
for (const p of pending) if (!(p as any).written) out.write({ kind: "latency", ...p });
await out.close();
process.exit(0);
