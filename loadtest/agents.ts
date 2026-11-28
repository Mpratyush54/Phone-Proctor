/**
 * Simulated candidates (laptop agent + candidate exam page) and staff consoles against a real
 * control plane, over the production protocols.
 *
 *   npx tsx agents.ts --fixture fixture.json [--offset 0 --count N] [--duration 600] [--ramp 60]
 *     [--event-every 10] [--answer-every 20] [--poll-every 5.25] [--consoles 3] [--submit 1]
 *     [--auto-resume 1] [--invigilator-after 30] [--out out/agents-0] [--label run1]
 *
 * Per candidate (timings follow the shipped clients, agent/remote.py and admin/src/pages/Candidate.tsx):
 *   gateway  hello -> resume -> agent-status READY (desktop-v1) -> heartbeat every 5 s, events
 *            (METRICS / CAMERA_OBSERVATION) every --event-every s with WAL replay of unacknowledged
 *            events after a reconnect, command receipts for staff commands;
 *   page     desktop proof -> candidate code (minted with the staff cookie, as an invigilator
 *            would) -> join -> poll GET /candidate/assessment every 4.5-6 s, POST /candidate/open
 *            to move to the next question about once a minute -> autosave PATCH
 *            every --answer-every s -> submit at the end;
 *   staff    one EXAM_START per candidate once it is ready (spread by --ramp); after a reconnect
 *            leaves a candidate DEGRADED and the server has not resumed it by itself (#127) within
 *            --invigilator-after s (default 30), an EXAM_RESUME as an invigilator would (--auto-resume).
 * Consent for every device is recorded at provisioning (provision.ts, #123).
 * Consoles: staff /console sockets subscribed to exam.deltas, exam.queue and livedesk.
 *
 * Output (--out prefix): <out>.metrics.jsonl every 10 s, <out>.ledger.jsonl (every acknowledged
 * answer save: the loss check), <out>.events.jsonl (reconnects, recoveries, errors), <out>.summary.json.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { args, request, sleep, Histogram, Jsonl, cookieFrom } from "./lib.js";

const a = args();
const fixture = JSON.parse(readFileSync(a.fixture || "fixture.json", "utf8"));
const api: string = a.api || fixture.api;
const gateway: string = a.gateway || fixture.gateway;
const offset = Number(a.offset || 0);
const count = Number(a.count || fixture.candidates.length - offset);
const durationS = Number(a.duration || 600);
const rampS = Number(a.ramp || 30);
const eventEvery = Number(a["event-every"] || 10);
const answerEvery = Number(a["answer-every"] || 20);
const pollEvery = Number(a["poll-every"] || 5.25);
const consoleCount = Number(a.consoles ?? 2);
const submit = a.submit !== "0";
const autoResume = a["auto-resume"] !== "0";
const invigilatorAfterS = Number(a["invigilator-after"] ?? 30);
const outPrefix = a.out || "out/agents";
const label = a.label || "";
const mic = !!fixture.policy?.microphone;
const examId: string = fixture.exam_id;
const staffH = { cookie: fixture.staff.cookie, "x-csrf-token": fixture.staff.csrf };

const metrics = new Jsonl(outPrefix + ".metrics.jsonl");
const ledger = new Jsonl(outPrefix + ".ledger.jsonl");
const log = new Jsonl(outPrefix + ".events.jsonl");

const H = {
  ack: new Histogram(), heartbeat: new Histogram(), save: new Histogram(), poll: new Histogram(), join: new Histogram(),
  start: new Histogram(), downtime: new Histogram(), recovery: new Histogram(), command: new Histogram(),
};
const total = Object.fromEntries(Object.keys(H).map((k) => [k, new Histogram()])) as Record<keyof typeof H, Histogram>;
const counters: Record<string, number> = {};
const bump = (key: string, by = 1) => { counters[key] = (counters[key] || 0) + by; };
const errorKey = (prefix: string, status: number, body: any) => `${prefix}.${status}${body?.code ? "." + body.code : ""}`;
const rnd = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
let stopping = false;

type Cred = { session_id: string; device_credential_id: string; refresh_token: string };

function sha(payload: unknown) {
  // agent/observation_sink.py payload_hash: sorted keys, compact separators.
  const sort = (v: any): any => Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v;
  return createHash("sha256").update(JSON.stringify(sort(payload))).digest("hex");
}

class Candidate {
  ws?: WebSocket;
  seq = 0;
  acked = 0;
  sentAt = new Map<number, number>();
  wal = new Map<number, any>();
  proof = "";
  cookie = "";
  csrf = "";
  version = 0;
  joined = false;
  state = "new";
  observed = "";
  controlGen = 0;
  inExam = false;
  submitted = false;
  current = 0;
  reached = 0;
  total = 0;
  options = new Map<number, string[]>();
  lastAnswers = new Map<number, string>();
  /** Values sent after the last acknowledged one (a timed-out save may still have committed). */
  attempted = new Map<number, Set<string>>();
  disconnectedAt = 0;
  degradedAt = 0;
  hbSent = 0;
  connects = 0;
  timers: ReturnType<typeof setTimeout>[] = [];
  startRequested = false;
  closedByUs = false;
  constructor(readonly index: number, readonly row: { session_id: string; enrollment_id: string; laptop: Cred }) {}

  get id() { return this.row.session_id; }

  async run(startDelayMs: number) {
    await sleep(startDelayMs);
    if (stopping) return;
    await this.renewProof();
    this.connect();
    await this.join();
    this.every(() => this.renewProof(), 15 * 60_000);
    this.loop(() => this.poll(), () => rnd(4500, 6000));
    this.loop(() => this.autosave(), () => rnd(0.5, 1.5) * answerEvery * 1000);
    this.loop(() => this.sendEvent(), () => rnd(0.5, 1.5) * eventEvery * 1000);
    this.every(() => this.heartbeat(), 5000);
  }

  every(fn: () => unknown, ms: number) {
    const tick = () => { if (stopping || this.submitted) return; void Promise.resolve(fn()).catch(() => undefined); this.timers.push(setTimeout(tick, ms)); };
    this.timers.push(setTimeout(tick, ms * Math.random()));
  }
  loop(fn: () => Promise<unknown>, gap: () => number) {
    const tick = async () => {
      if (stopping || this.submitted) return;
      await fn().catch(() => undefined);
      this.timers.push(setTimeout(tick, gap()));
    };
    this.timers.push(setTimeout(tick, gap()));
  }

  laptopHeaders() {
    return { authorization: `Bearer ${this.row.laptop.refresh_token}`, "x-device-credential-id": this.row.laptop.device_credential_id };
  }

  async renewProof() {
    for (let attempt = 0; attempt < 30 && !stopping; attempt++) {
      const r = await request(api, "POST", `/api/v1/desktop/${this.id}/open`, { headers: this.laptopHeaders() }).catch(() => undefined);
      if (r?.status === 200) { this.proof = r.body.desktop_proof; return; }
      if (r?.status === 403) { bump("proof.closed"); return; }
      bump(r ? errorKey("proof", r.status, r.body) : "proof.neterr");
      await sleep(1000 + attempt * 500);
    }
  }

  connect() {
    if (stopping) return;
    this.connects += 1;
    const ws = new WebSocket(`${gateway}/agent`, { headers: { "x-session-id": this.id, "x-device-credential-id": this.row.laptop.device_credential_id,
      authorization: `Bearer ${this.row.laptop.refresh_token}` }, handshakeTimeout: 15_000 });
    this.ws = ws;
    ws.on("open", () => ws.send(JSON.stringify({ v: 1, type: "hello" })));
    ws.on("message", (data) => this.onMessage(ws, JSON.parse(String(data))));
    ws.on("error", (error) => { bump("ws.error." + ((error as { code?: string }).code || error.message.slice(0, 40))); });
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.state = "disconnected";
      if (stopping || this.closedByUs) return;
      bump("ws.close." + code);
      if (!this.disconnectedAt) this.disconnectedAt = Date.now();
      log.write({ kind: "disconnect", i: this.index, code });
      // Same shape as the shipped agent: jittered backoff, capped.
      const delay = Math.min(10_000, 500 * 2 ** Math.min(4, this.connects % 6)) * rnd(0.5, 1);
      this.timers.push(setTimeout(() => this.connect(), delay));
    });
  }

  onMessage(ws: WebSocket, msg: any) {
    switch (msg.type) {
      case "hello-ok":
        ws.send(JSON.stringify({ v: 1, type: "resume", payload: this.row.laptop }));
        break;
      case "resumed": {
        const p = msg.payload;
        this.state = "connected";
        this.controlGen = p.control_generation;
        this.observed = p.observed_lifecycle_state;
        this.acked = Math.max(this.acked, p.acked_through || 0);
        if (this.seq < this.acked) this.seq = this.acked;
        if (this.disconnectedAt) {
          const down = Date.now() - this.disconnectedAt;
          H.downtime.add(down); total.downtime.add(down);
          log.write({ kind: "reconnected", i: this.index, down_ms: down, observed: this.observed });
          this.disconnectedAt = 0;
        }
        // WAL replay: everything after the server's cursor, in order.
        let replayed = 0;
        for (const [seq, event] of [...this.wal].sort((x, y) => x[0] - y[0])) {
          if (seq <= this.acked) { this.wal.delete(seq); continue; }
          ws.send(JSON.stringify(event)); this.sentAt.set(seq, Date.now()); replayed++;
        }
        if (replayed) bump("wal.replayed", replayed);
        const status = this.observed === "IN_EXAM" || this.observed === "DEGRADED" ? "DEGRADED" : this.observed === "PAUSED" ? "PAUSED" : "READY";
        if (this.observed === "ENDED") { this.submitted = true; break; }
        // #127: like the shipped agent, a laptop that was running the exam when its connection
        // dropped reports resume_ready with its journal head; the server resumes it by itself once
        // the replay above is acknowledged.
        const clean = status === "DEGRADED" && (this.inExam || this.resumeClaim);
        this.resumeClaim = clean;
        this.sendStatus(ws, status, clean ? { resume_ready: true, wal_through: this.seq } : {});
        if (status === "DEGRADED") { this.inExam = false; this.degradedAt ||= Date.now(); }
        break;
      }
      case "agent-status-ok":
        this.statusPending = undefined;
        this.observed = msg.payload.observed_lifecycle_state;
        if (this.observed === "READY") void this.requestStart();
        // An invigilator steps in only if the server did not resume it within --invigilator-after s.
        if (this.observed === "DEGRADED" && autoResume) {
          const gen = this.connects;
          this.timers.push(setTimeout(() => { if (this.connects === gen && this.observed === "DEGRADED") { bump("resume.invigilator"); void this.requestResume(); } }, invigilatorAfterS * 1000));
        }
        break;
      case "heartbeat-ok": {
        const rtt = Date.now() - this.hbSent; H.heartbeat.add(rtt); total.heartbeat.add(rtt); break;
      }
      case "ack": {
        const through = msg.payload.acked_through as number;
        for (const [seq, at] of this.sentAt) if (seq <= through) { const ms = Date.now() - at; H.ack.add(ms); total.ack.add(ms); this.sentAt.delete(seq); this.wal.delete(seq); }
        this.acked = Math.max(this.acked, through);
        bump("events.acked");
        break;
      }
      case "nack":
        bump("nack." + msg.payload.code);
        // A refused status leaves the candidate DEGRADED. The shipped agent reconnects and re-sends it
        // (agent/remote.py, retryable nack with a status pending); here it is re-sent after 2 s.
        if (this.statusPending && msg.payload.code === "UNAVAILABLE") {
          const pending = this.statusPending;
          this.timers.push(setTimeout(() => { if (this.ws === ws && this.statusPending === pending) this.sendStatus(ws, pending, this.statusExtra); }, 2000));
        }
        if (msg.payload.code === "RATE_LIMITED") bump("nack.rate_limited");
        break;
      case "command": {
        const p = msg.payload;
        const next = ["EXAM_START", "START", "EXAM_RESUME", "RESUME"].includes(p.type) ? "IN_EXAM"
          : ["EXAM_PAUSE", "PAUSE"].includes(p.type) ? "PAUSED" : ["EXAM_END", "END", "KICK"].includes(p.type) ? "ENDED" : this.observed;
        ws.send(JSON.stringify({ v: 1, type: "command-result", payload: { command_id: p.command_id, ok: true, observed_lifecycle_state: next, displayed_at: Date.now() } }));
        bump("command." + p.type);
        if (["EXAM_START", "START", "EXAM_RESUME", "RESUME", "EXAM_PAUSE", "PAUSE", "EXAM_END", "END", "KICK"].includes(p.type)) this.resumeClaim = false;
        if (next === "IN_EXAM") {
          const since = this.degradedAt || this.startedAskAt;
          if (since) {
            const ms = Date.now() - since;
            if (this.degradedAt) { H.recovery.add(ms); total.recovery.add(ms); log.write({ kind: "recovered", i: this.index, ms }); }
            else { H.start.add(ms); total.start.add(ms); }
          }
          this.degradedAt = 0;
          this.inExam = true;
          this.version = this.version; // refreshed by the next poll
        }
        if (next === "ENDED") { this.inExam = false; }
        this.observed = next;
        break;
      }
      case "live-demand": case "command-result-ok": break;
      default: bump("msg." + msg.type);
    }
  }

  statusPending?: string;
  resumeClaim = false;
  statusExtra: Record<string, unknown> = {};
  sendStatus(ws: WebSocket, status: string, extra: Record<string, unknown> = {}) {
    this.statusPending = status;
    this.statusExtra = extra;
    ws.send(JSON.stringify({ v: 1, type: "agent-status", payload: { observed_lifecycle_state: status,
      allowed_capabilities: mic ? ["camera", "screen", "microphone"] : ["camera", "screen"], observation_mode: "desktop-v1", ...extra } }));
  }

  startedAskAt = 0;
  async requestStart() {
    if (this.startRequested || !this.joined) return;
    this.startRequested = true;
    this.startedAskAt = Date.now();
    const r = await request(api, "POST", `/api/v1/sessions/${this.id}/commands`, { headers: staffH, body: { type: "EXAM_START", idempotency_key: `start-${this.id}` } }).catch(() => undefined);
    if (!r || r.status >= 300) { bump(r ? errorKey("start", r.status, r.body) : "start.neterr"); this.startRequested = false; this.timers.push(setTimeout(() => void this.requestStart(), 3000)); }
  }

  resumeInFlight = false;
  async requestResume() {
    if (this.resumeInFlight) return;
    this.resumeInFlight = true;
    try {
      for (let attempt = 0; attempt < 20 && !stopping && this.observed === "DEGRADED"; attempt++) {
        const r = await request(api, "POST", `/api/v1/sessions/${this.id}/commands`, { headers: staffH,
          body: { type: "EXAM_RESUME", idempotency_key: `resume-${this.id}-${this.controlGen}-${randomBytes(3).toString("hex")}`, body: { expected_control_generation: this.controlGen } } }).catch(() => undefined);
        if (r && r.status < 300) { bump("resume.sent"); return; }
        bump(r ? errorKey("resume", r.status, r.body) : "resume.neterr");
        // A changed control generation: read it back from the session and retry.
        const s = await request(api, "GET", `/api/v1/sessions/${this.id}`, { headers: staffH }).catch(() => undefined);
        if (s?.status === 200 && s.body?.session?.controlGen !== undefined) this.controlGen = s.body.session.controlGen;
        await sleep(1000 + attempt * 500);
      }
    } finally { this.resumeInFlight = false; }
  }

  candidateHeaders(write = false) {
    return { cookie: this.cookie, "x-exam-desktop": this.proof, ...(write ? { "x-candidate-csrf": this.csrf } : {}) };
  }

  async join() {
    for (let attempt = 0; attempt < 40 && !stopping; attempt++) {
      const started = Date.now();
      const code = await request(api, "POST", `/api/v1/exams/${examId}/candidate-codes`, { headers: staffH, body: { enrollmentId: this.row.enrollment_id } }).catch(() => undefined);
      if (code?.status === 201) {
        const r = await request(api, "POST", "/api/v1/candidate/join", { headers: { "x-exam-desktop": this.proof }, body: { code: code.body.code } }).catch(() => undefined);
        if (r?.status === 200) {
          this.cookie = cookieFrom(r.headers, "pp_candidate"); this.csrf = r.body.csrf; this.version = r.body.version ?? 0;
          this.joined = true; const ms = Date.now() - started; H.join.add(ms); total.join.add(ms);
          this.absorb(r.body);
          if (this.observed === "READY") void this.requestStart();
          return;
        }
        bump(r ? errorKey("join", r.status, r.body) : "join.neterr");
        if (r?.status === 403) await this.renewProof();
      } else bump(code ? errorKey("code", code.status, code.body) : "code.neterr");
      await sleep(1000 + attempt * 500);
    }
  }

  absorb(view: any) {
    if (!view || typeof view !== "object") return;
    if (typeof view.version === "number") this.version = view.version;
    if (typeof view.total === "number") this.total = view.total;
    if (view.question && typeof view.question.number === "number") {
      if (Array.isArray(view.question.options)) this.options.set(view.question.number, view.question.options.map((o: { id: string }) => o.id));
    }
    if (view.csrf) this.csrf = view.csrf;
  }

  async poll() {
    if (!this.joined) return;
    // The candidate moves to another question about once a minute.
    // Questions open in order (#118): usually the next one, sometimes back to one already seen.
    // Moving on is a checkpointed write, POST /candidate/open (#121 J3), as the page's Next button
    // does; a read (GET) serves only questions already reached, so it is the refresh poll.
    let open = false;
    if (this.total && this.inExam && Math.random() < pollEvery / 60) {
      const next = Math.random() < 0.8 ? Math.min(this.total - 1, this.reached + 1) : Math.floor(Math.random() * (this.reached + 1));
      open = next > this.reached;
      this.current = next;
    }
    const r = open
      ? await request(api, "POST", "/api/v1/candidate/open", { headers: this.candidateHeaders(true), body: { number: this.current } }).catch(() => undefined)
      : await request(api, "GET", `/api/v1/candidate/assessment?number=${this.current}`, { headers: this.candidateHeaders() }).catch(() => undefined);
    if (r?.status === 200 && open) this.reached = Math.max(this.reached, this.current);
    else if (open) this.current = this.reached;
    if (!r) { bump("poll.neterr"); return; }
    H.poll.add(r.ms); total.poll.add(r.ms);
    if (r.status !== 200) { bump(errorKey("poll", r.status, r.body)); if (r.status === 403 && r.body?.code === "DESKTOP_REQUIRED") await this.renewProof(); return; }
    this.absorb(r.body);
  }

  finishing = false;
  saving: Promise<unknown> = Promise.resolve();
  autosave() {
    if (this.finishing) return Promise.resolve();
    return this.saving = this.saveOnce();
  }

  async saveOnce() {
    if (!this.joined || !this.inExam || !this.total) return;
    const number = this.current;
    const options = this.options.get(number);
    const value = options?.length ? options[Math.floor(Math.random() * options.length)]
      : `Synthetic answer ${this.index}/${number} r${randomBytes(3).toString("hex")} ` + "lorem ipsum ".repeat(Math.floor(rnd(5, 40)));
    const sent = this.version;
    if (!this.attempted.has(number)) this.attempted.set(number, new Set());
    this.attempted.get(number)!.add(value);
    const r = await request(api, "PATCH", "/api/v1/candidate/answer", { headers: this.candidateHeaders(true), body: { number, value, version: sent } }).catch(() => undefined);
    if (!r) { bump("save.neterr"); return; }
    if (r.status === 200) {
      H.save.add(r.ms); total.save.add(r.ms);
      this.absorb(r.body);
      this.lastAnswers.set(number, value);
      this.attempted.set(number, new Set());
      ledger.write({ i: this.index, s: this.id, n: number, v: value, ver: this.version });
      bump("save.ok");
      return;
    }
    bump(errorKey("save", r.status, r.body));
    if (r.status === 409) await this.poll();
  }

  async sendEvent() {
    if (this.state !== "connected" || !this.ws) return;
    const seq = ++this.seq;
    const payload = seq % 6 === 0
      ? { event_type: "CAMERA_OBSERVATION", face_count: 1, method: "loadtest", brightness: Math.round(rnd(80, 160)), observed_at: Date.now() / 1000 }
      : { event_type: "METRICS", gaze_h: Number(rnd(-0.3, 0.3).toFixed(3)), gaze_v: Number(rnd(-0.2, 0.2).toFixed(3)), face_count: 1, fps: 8, observed_at: Date.now() / 1000 };
    const event = { v: 1, type: "event", seq_no: seq, batch_id: `${this.id}:${seq}`, payload_hash: sha(payload), payload };
    this.wal.set(seq, event);
    this.sentAt.set(seq, Date.now());
    this.ws.send(JSON.stringify(event));
    bump("events.sent");
  }

  heartbeat() {
    if (this.state !== "connected" || !this.ws) return;
    this.hbSent = Date.now();
    this.ws.send(JSON.stringify({ v: 1, type: "heartbeat", payload: { session_id: this.id, ts: Date.now() } }));
  }

  /** Read back every acknowledged answer before submitting: a mismatch is a lost acknowledged answer. */
  async audit() {
    let checked = 0, lost = 0;
    for (const [number, value] of this.lastAnswers) {
      const r = await request(api, "GET", `/api/v1/candidate/assessment?number=${number}`, { headers: this.candidateHeaders() }).catch(() => undefined);
      if (r?.status !== 200 || r.body.state !== "active" || !r.body.question) { bump("audit.unreadable"); continue; }
      checked++;
      const got = r.body.question.answer ?? "";
      if (got !== value && this.attempted.get(number)?.has(got)) { bump("audit.later_unacked_value"); continue; }
      if (got !== value) { lost++; log.write({ kind: "lost_answer", i: this.index, n: number, expected: value.slice(0, 40), got: String(r.body.question?.answer ?? "").slice(0, 40) }); }
    }
    bump("audit.checked", checked); bump("audit.lost", lost);
  }

  async finish() {
    for (const t of this.timers) clearTimeout(t);
    // An autosave still in flight must land before the read-back, or the audit races it.
    this.finishing = true;
    await this.saving.catch(() => undefined);
    if (this.joined && submit && !this.submitted) {
      // A candidate left DEGRADED by an outage cannot read answers until it is resumed: wait for that.
      for (let k = 0; k < 60 && !this.inExam && this.observed !== "ENDED"; k++) await sleep(1000);
      await this.audit();
      await this.poll();
      const r = await request(api, "POST", "/api/v1/candidate/submit", { headers: this.candidateHeaders(true), body: { version: this.version } }).catch(() => undefined);
      bump(r?.status === 200 ? "submit.ok" : r ? errorKey("submit", r.status, r.body) : "submit.neterr");
      this.submitted = r?.status === 200;
      await sleep(1500);
    } else if (this.joined) await this.audit();
    this.closedByUs = true;
    this.ws?.close(1000);
  }
}

/** Staff console: push topics for the exam, as the console page subscribes. */
function startConsole(i: number, session: { cookie: string }) {
  const stats = { messages: 0, bytes: 0, deltas: 0, queue: 0, reconnects: 0 };
  const open = () => {
    if (stopping) return;
    const ws = new WebSocket(`${gateway}/console`, { headers: { cookie: session.cookie } });
    ws.on("open", () => { for (const topic of ["exam.deltas", "exam.queue", "livedesk"]) ws.send(JSON.stringify({ type: "subscribe", topic, exam_id: examId })); });
    ws.on("message", (data) => {
      const text = String(data); stats.messages++; stats.bytes += text.length;
      const m = JSON.parse(text);
      if (m.type === "deltas") stats.deltas++;
      if (m.topic === "exam.queue") stats.queue++;
    });
    ws.on("error", () => undefined);
    ws.on("close", () => { if (!stopping) { stats.reconnects++; setTimeout(open, 2000); } });
  };
  open();
  return stats;
}

const rows = fixture.candidates.slice(offset, offset + count);
const candidates = rows.map((row: any, k: number) => new Candidate(offset + k, row));
const consoles = Array.from({ length: Math.min(consoleCount, fixture.consoles.length) }, (_, i) => startConsole(i, fixture.consoles[i]));
const t0 = Date.now();
log.write({ kind: "start", label, offset, count, durationS, rampS });
candidates.forEach((c: Candidate, k: number) => void c.run(rampS * 1000 * k / Math.max(1, candidates.length)));

const sampler = setInterval(() => {
  const states: Record<string, number> = {};
  for (const c of candidates as Candidate[]) { const key = c.inExam ? "in_exam" : c.state; states[key] = (states[key] || 0) + 1; }
  const row: Record<string, unknown> = { label, elapsed_s: Math.round((Date.now() - t0) / 1000), states, counters: { ...counters },
    consoles: consoles.reduce((acc, s) => ({ messages: acc.messages + s.messages, bytes: acc.bytes + s.bytes, reconnects: acc.reconnects + s.reconnects }), { messages: 0, bytes: 0, reconnects: 0 }) };
  for (const [k, h] of Object.entries(H)) { if (h.count) row[k] = h.summary(); h.reset(); }
  metrics.write(row);
  if (process.env.LOADTEST_QUIET !== "1") console.error(JSON.stringify({ t: row.elapsed_s, states, ack: row.ack, save: row.save, poll: row.poll }));
}, 10_000);

const finish = async () => {
  if (stopping) return;
  log.write({ kind: "finishing" });
  clearInterval(sampler);
  // Audit and submit with the generators still able to talk; then stop.
  await Promise.all((candidates as Candidate[]).map((c, k) => sleep((k % 50) * 40).then(() => c.finish())));
  stopping = true;
  const summary = { label, offset, count, duration_s: (Date.now() - t0) / 1000, counters,
    histograms: Object.fromEntries(Object.entries(total).map(([k, h]) => [k, h.summary()])),
    consoles: consoles.map((s) => ({ ...s })) };
  writeFileSync(outPrefix + ".summary.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
  await Promise.all([metrics.close(), ledger.close(), log.close()]);
  process.exit(0);
};
setTimeout(() => void finish(), durationS * 1000);
process.on("SIGINT", () => void finish());
process.on("SIGTERM", () => void finish());
