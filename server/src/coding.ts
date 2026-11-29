import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";
import type { Express, Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import type { AppConfig } from "./config.js";
import { ApiError, type StaffContext, type Store } from "./store.js";
import { paperLeaves, sectionAt, sectionOpen, type CandidateRoutes, type ExamAttempt } from "./assessment.js";
import { isV2, questionMax, type CodingQuestion, type Language, type LeafQuestion, type SqlQuestion } from "./questions/model.js";
import { parseAnswer, starterCode, type Grading, type Leaf } from "./questions/paper.js";
import { buildProgram, compareOutput, limitsFor, splitResult, type Program } from "./questions/harness.js";
import { parseCsv, sameResult, sqlIssue } from "./questions/sql.js";
import { similarPairs } from "./questions/winnow.js";
import { raiseReviewItem } from "./triage.js";

/**
 * Code and SQL questions: the candidate's Run (visible samples only) and interactive terminal, hidden-test
 * grading after submission, and the code-similarity check. Code never runs on the laptop: the server
 * sends it to the runner service (runner/, an isolated Linux sandbox, contracts/v1/schemas/runner.schema.json)
 * over an authenticated internal HTTP API. Runs are limited per attempt (never per address: a whole
 * college shares one), and every run and terminal session is logged for staff with its input and output.
 */

// ---------------------------------------------------------------- runner protocol

export type TestStatus = "ok" | "runtime_error" | "time_limit" | "memory_limit" | "output_limit" | "compile_error" | "internal";
export type ProgramRun = {
  kind: "program"; language: Language; files: { path: string; content: string }[]; entry: string;
  tests: { id: string; stdin: string }[];
  limits: { timeMs: number; memoryMb: number; outputBytes: number };
  /** Custom checker (compare mode "checker"): a Python program given input, expected and actual output. */
  checker?: { code: string; expected: Record<string, string> };
};
export type ProgramResult = {
  compile: { ok: boolean; output: string };
  results: { id: string; status: TestStatus; exitCode: number | null; stdout: string; stderr: string; timeMs: number; memoryKb: number; checkerPassed?: boolean }[];
};
export type SqlRun = {
  kind: "sql"; engine: "postgres" | "sqlite"; setup: string; query: string; check?: string; readOnly: boolean;
  limits: { timeMs: number; rows: number; outputBytes: number };
};
export type SqlResult = { status: "ok" | "error" | "time_limit" | "output_limit" | "internal"; error?: string; output: string; check?: string; timeMs: number };
export type TerminalStart = { kind: "program"; language: Language; files: { path: string; content: string }[]; entry: string; limits: { timeMs: number; memoryMb: number; outputBytes: number } }
  | { kind: "sql"; engine: "postgres" | "sqlite"; setup: string; readOnly: boolean; limits: { timeMs: number; rows: number; outputBytes: number } };
/** Messages of contracts/v1/schemas/terminal.schema.json. */
export type TerminalClientMessage = { type: "start"; language?: string; code?: string; files?: { path: string; content: string }[] } | { type: "stdin"; data: string } | { type: "eof" } | { type: "kill" } | { type: "resize"; cols: number; rows: number };
export type TerminalServerMessage = { type: "ready"; session: string; limits: Record<string, number> } | { type: "compile"; ok: boolean; output: string }
  | { type: "stdout" | "stderr"; data: string } | { type: "exit"; code: number | null; timeMs: number; memoryKb: number }
  | { type: "killed"; reason: string } | { type: "error"; message: string };
export interface TerminalSession { send(message: TerminalClientMessage): void; close(): void; onMessage(cb: (m: TerminalServerMessage) => void): void; onClose(cb: () => void): void }

export interface RunnerClient {
  run(request: ProgramRun): Promise<ProgramResult>;
  sql(request: SqlRun): Promise<SqlResult>;
  terminal(start: TerminalStart): TerminalSession;
}

/** Request signature (runner/src/auth.mjs verifies the same): HMAC-SHA256 over time, method, path and the body's SHA-256. */
export function signRunnerRequest(secret: string, method: string, path: string, body: string, at = Date.now()) {
  const digest = createHash("sha256").update(body).digest("hex");
  const signature = createHmac("sha256", secret).update(`${at}\n${method.toUpperCase()}\n${path}\n${digest}`).digest("hex");
  return { "x-runner-time": String(at), "x-runner-signature": signature };
}

/** The runner service over its internal HTTP API (RUNNER_URL, RUNNER_SECRET). */
export class HttpRunner implements RunnerClient {
  constructor(private url: string, private secret: string, private timeoutMs = 120_000) {}
  private async post<T>(path: string, body: unknown): Promise<T> {
    const text = JSON.stringify(body);
    let response: globalThis.Response;
    try {
      response = await fetch(new URL(path, this.url), { method: "POST", body: text, signal: AbortSignal.timeout(this.timeoutMs),
        headers: { "content-type": "application/json", ...signRunnerRequest(this.secret, "POST", path, text) } });
    } catch { throw new ApiError("UNAVAILABLE", "The code runner is unavailable. Try again in a moment.", 503); }
    if (response.status === 429) throw new ApiError("QUOTA", "The code runner is busy. Try again in a moment.", 429);
    if (!response.ok) throw new ApiError("UNAVAILABLE", "The code runner could not run this.", 503);
    return await response.json() as T;
  }
  run(request: ProgramRun) { return this.post<ProgramResult>("/v1/run", request); }
  sql(request: SqlRun) { return this.post<SqlResult>("/v1/sql", request); }
  terminal(start: TerminalStart): TerminalSession {
    const target = new URL("/v1/terminal", this.url);
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    const body = JSON.stringify(start);
    const socket = new WebSocket(target, { headers: signRunnerRequest(this.secret, "GET", "/v1/terminal", body) });
    const queue: string[] = [body];
    const listeners: ((m: TerminalServerMessage) => void)[] = [];
    const closers: (() => void)[] = [];
    socket.on("open", () => { for (const m of queue.splice(0)) socket.send(m); });
    socket.on("message", (data) => { try { const m = JSON.parse(String(data)); for (const l of listeners) l(m); } catch { /* ignore */ } });
    socket.on("close", () => { for (const c of closers) c(); });
    socket.on("error", () => { for (const l of listeners) l({ type: "error", message: "The code runner is unavailable." }); socket.terminate(); });
    return {
      send: (m) => { const t = JSON.stringify(m); if (socket.readyState === WebSocket.OPEN) socket.send(t); else queue.push(t); },
      close: () => socket.close(),
      onMessage: (cb) => listeners.push(cb),
      onClose: (cb) => closers.push(cb),
    };
  }
}

/** The configured runner, or undefined (runs then answer 503). */
export function runnerFromEnv(env = process.env): RunnerClient | undefined {
  if (!env.RUNNER_URL) return undefined;
  if (!env.RUNNER_SECRET || env.RUNNER_SECRET.length < 32) throw new Error("RUNNER_SECRET (32+ characters) is required with RUNNER_URL");
  return new HttpRunner(env.RUNNER_URL, env.RUNNER_SECRET);
}

// ---------------------------------------------------------------- per-attempt limits

/**
 * Runs and terminal sessions per attempt (process-local; a restart only resets the window): one at a
 * time, at most `perMinute` in a minute and `perAttempt` in total. Keyed by attempt, never by address.
 */
export const RUN_LIMITS = { perMinute: 10, perAttempt: 300 } as const;
export class RunLimiter {
  private active = new Set<string>();
  private times = new Map<string, number[]>();
  private totals = new Map<string, number>();
  constructor(private limits: { perMinute: number; perAttempt: number } = RUN_LIMITS) {}
  /** Take a slot or throw 429; release it with the returned function. */
  acquire(attempt: string, now = Date.now()): () => void {
    if (this.active.has(attempt)) throw new ApiError("QUOTA", "Your previous run is still going. Wait for it to finish.", 429);
    const recent = (this.times.get(attempt) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= this.limits.perMinute) throw new ApiError("QUOTA", "Too many runs in the last minute. Wait a moment and run again.", 429);
    if ((this.totals.get(attempt) ?? 0) >= this.limits.perAttempt) throw new ApiError("QUOTA", "You have used all the runs for this exam.", 429);
    recent.push(now);
    this.times.set(attempt, recent);
    this.totals.set(attempt, (this.totals.get(attempt) ?? 0) + 1);
    this.active.add(attempt);
    let released = false;
    return () => { if (!released) { released = true; this.active.delete(attempt); } };
  }
}

// ---------------------------------------------------------------- logs and reports

export type CodeRunLog = {
  id: string; at: number; attemptId: string; question: number; kind: "run" | "terminal" | "sql";
  language?: string; codeSha256: string;
  /** The code, when it differs from the previous logged run's (capped). */
  code?: string;
  /** Custom input the candidate typed (capped). */
  input?: string;
  results?: { id: string; status: string; passed?: boolean }[];
  /** Terminal: what was typed and printed, interleaved (capped). */
  transcript?: string;
  durationMs?: number;
  outcome?: string;
};
export type SimilarityReport = { at: number; by: string; threshold: number; pairs: { question: number; language: string; a: string; b: string; score: number; shared: number }[] };

const LOG_CAP = 300;
const cap = (text: string, n: number) => text.length > n ? text.slice(0, n) + `\n… (${text.length - n} more characters)` : text;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function logRun(store: Store, enrollmentId: string, entry: Omit<CodeRunLog, "id">) {
  const rows = store.codeRuns.get(enrollmentId) ?? [];
  const previous = [...rows].reverse().find((r) => r.question === entry.question);
  const row: CodeRunLog = { id: randomUUID(), ...entry };
  if (previous?.codeSha256 === entry.codeSha256) delete row.code;
  rows.push(row);
  store.codeRuns.set(enrollmentId, rows.slice(-LOG_CAP));
  return row;
}

// ---------------------------------------------------------------- programs and SQL from answers

const OUTPUT_BYTES = 64_000;
const SQL_DEFAULTS = { timeMs: 3000, rows: 1000 };
type Answer = { language?: Language; code?: string; files?: { path: string; content: string }[]; sql?: string };
const answerOf = (stored: string | undefined): Answer | undefined => { try { return stored ? JSON.parse(stored) : undefined; } catch { return undefined; } };
const codeText = (a: Answer) => a.sql ?? a.code ?? (a.files ?? []).map((f) => `// ${f.path}\n${f.content}`).join("\n");

function programRequest(q: CodingQuestion, a: Answer, tests: { id: string; input: string }[], expected?: Record<string, string>): ProgramRun {
  const program: Program = buildProgram(q, a.language!, { code: a.code, files: a.files });
  const limits = limitsFor(q, a.language!);
  return { kind: "program", language: program.language, files: program.files, entry: program.entry, tests: tests.map((t) => ({ id: t.id, stdin: t.input })),
    limits: { ...limits, outputBytes: OUTPUT_BYTES }, ...(q.compare?.mode === "checker" && expected ? { checker: { code: q.compare.checker ?? "", expected } } : {}) };
}
/** Whether one test passed, and the candidate's own output to show. */
function judge(q: CodingQuestion, result: ProgramResult["results"][number], expected: string) {
  if (result.status !== "ok") return { passed: false, own: result.stdout };
  if (q.compare?.mode === "checker") return { passed: result.checkerPassed === true, own: result.stdout };
  if (q.mode === "function") {
    const { own, result: value } = splitResult(result.stdout);
    return { passed: value !== undefined && compareOutput(expected, value, q.compare?.mode, q.compare?.tolerance, true), own, value };
  }
  return { passed: compareOutput(expected, result.stdout, q.compare?.mode, q.compare?.tolerance), own: result.stdout };
}
const sqlLimits = (q: SqlQuestion) => ({ timeMs: q.limits?.timeMs ?? SQL_DEFAULTS.timeMs, rows: q.limits?.rows ?? SQL_DEFAULTS.rows, outputBytes: OUTPUT_BYTES });
const sqlRequest = (q: SqlQuestion, seed: string, query: string, withCheck: boolean): SqlRun => ({ kind: "sql", engine: q.dialect, setup: `${q.schema}\n${seed}`, query,
  ...(withCheck && q.task === "dml" && q.checkQuery ? { check: q.checkQuery } : {}), readOnly: q.task === "select", limits: sqlLimits(q) });
const sqlOutcome = (q: SqlQuestion, r: SqlResult) => q.task === "dml" ? r.check ?? "" : r.output;

/** Grade one submitted coding or SQL answer on its hidden tests (or variants). `cache` holds expected SQL results. */
export async function gradeLeaf(runner: RunnerClient, q: CodingQuestion | SqlQuestion, stored: string | undefined, cache = new Map<string, SqlResult>()): Promise<Grading> {
  const a = answerOf(stored);
  const at = Date.now();
  if (q.type === "coding") {
    const max = q.hidden.reduce((s, t) => s + (t.points ?? 0), 0);
    if (!a?.language) return { at, points: 0, max, tests: q.hidden.map((t) => ({ id: t.id, passed: false, points: 0, status: "no_answer" })) };
    const run = await runner.run(programRequest(q, a, q.hidden, Object.fromEntries(q.hidden.map((t) => [t.id, t.output]))));
    const tests = q.hidden.map((t) => {
      const r = run.results.find((x) => x.id === t.id);
      const verdict = r ? judge(q, r, t.output) : { passed: false };
      return { id: t.id, passed: verdict.passed, points: verdict.passed ? t.points ?? 0 : 0, status: run.compile.ok ? r?.status ?? "internal" : "compile_error", timeMs: r?.timeMs };
    });
    return { at, points: tests.reduce((s, t) => s + t.points, 0), max, tests };
  }
  const max = q.hidden.reduce((s, t) => s + t.points, 0);
  if (!a?.sql || sqlIssue(a.sql)) return { at, points: 0, max, tests: q.hidden.map((t) => ({ id: t.id, passed: false, points: 0, status: a?.sql ? "refused" : "no_answer" })) };
  const tests: Grading["tests"] = [];
  for (const variant of q.hidden) {
    const key = `${q.dialect}\u0000${q.schema}\u0000${variant.seed}\u0000${q.expected}\u0000${q.checkQuery ?? ""}`;
    let expected = cache.get(key);
    if (!expected) { expected = await runner.sql(sqlRequest(q, variant.seed, q.expected, true)); cache.set(key, expected); }
    const actual = await runner.sql(sqlRequest(q, variant.seed, a.sql, true));
    const passed = expected.status === "ok" && actual.status === "ok" && sameResult(parseCsv(sqlOutcome(q, expected)), parseCsv(sqlOutcome(q, actual)), q).equal;
    tests.push({ id: variant.id, passed, points: passed ? variant.points : 0, status: actual.status, timeMs: actual.timeMs });
  }
  return { at, points: tests.reduce((s, t) => s + t.points, 0), max, tests };
}

// ---------------------------------------------------------------- routes

type Mutate = <T>(work: () => T | Promise<T>) => Promise<T>;
export type CodingOptions = { runner?: RunnerClient; mutate: Mutate; limiter?: RunLimiter; terminalLimits?: Partial<typeof TERMINAL_LIMITS> };
export const TERMINAL_LIMITS = { sessionMs: 10 * 60_000, ticketMs: 30_000, inputBytes: 64_000, stdinChunk: 4_000, outputBytes: 1_000_000, transcript: 32_000, startMs: 5_000 };

export function installCoding(app: Express, store: Store, cfg: AppConfig, staff: (req: Request) => StaffContext, routes: CandidateRoutes, opts: CodingOptions) {
  const limiter = opts.limiter ?? new RunLimiter();
  const terminalLimits = { ...TERMINAL_LIMITS, ...opts.terminalLimits };
  const runnerOrFail = () => {
    if (!opts.runner) throw new ApiError("UNAVAILABLE", "Running code is not available for this exam right now. Your answer is saved.", 503);
    return opts.runner;
  };
  const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: (e?: unknown) => void) => { fn(req, res).catch(next); };

  /** The candidate's coding or SQL question at `number`, open for answers now (a read: nothing changes). */
  function candidateQuestion(req: Request) {
    const { enrollmentId } = routes.candidate(req, true);
    const number = req.body?.number;
    if (typeof number !== "number" || !Number.isInteger(number) || number < 0 || number > 199) throw new ApiError("VALIDATION", "Invalid question number.", 400);
    const { attempt, state, paper } = routes.assessmentView(enrollmentId, number);
    if (!attempt || state !== "active" || !attempt.id) throw new ApiError("CONFLICT", "Running code is paused. Check your session status.", 409);
    // Only the current section's questions, and only while it is open.
    if (attempt.layout && (sectionAt(attempt, number) !== (attempt.current ?? 0) || !sectionOpen(store, attempt, paper, sectionAt(attempt, number), Date.now()))) {
      throw new ApiError("CONFLICT", "This question is not in the open section.", 409);
    }
    if (number > (attempt.reached ?? 0)) throw new ApiError("CONFLICT", "Open this question first.", 409);
    const index = attempt.order[number];
    const leaf = paperLeaves(paper)[index];
    if (!leaf || !isV2(paper) || (leaf.question.type !== "coding" && leaf.question.type !== "sql")) throw new ApiError("VALIDATION", "This question has no code to run.", 400);
    return { enrollmentId, attempt: attempt as ExamAttempt & { id: string }, leaf, index };
  }
  /** The code to run, parsed exactly like a saved answer (languages, read-only files, size limits). */
  function parsedCode(leaf: Leaf, attempt: ExamAttempt, value: unknown): Answer {
    let stored: string | undefined;
    try { stored = parseAnswer(leaf, value, () => ""); } catch (error) { throw new ApiError("VALIDATION", (error as Error).message, 400); }
    const a = answerOf(stored);
    if (!a) throw new ApiError("VALIDATION", "Write some code first.", 400);
    if (a.sql) { const issue = sqlIssue(a.sql); if (issue) throw new ApiError("VALIDATION", issue, 400); }
    void attempt;
    return a;
  }

  /**
   * Run: the visible sample tests (or the candidate's own input) only. Hidden tests are never run here
   * and their results never reach the candidate. Self-managed (db/checkpoint.ts): the runner call is
   * outside the write queue; the log entry is a short write after it.
   */
  app.post("/api/v1/candidate/run", wrap(async (req, res) => {
    const { enrollmentId, attempt, leaf, index } = candidateQuestion(req);
    const q = leaf.question as CodingQuestion | SqlQuestion;
    const answer = parsedCode(leaf, attempt, req.body?.answer);
    const custom = req.body?.stdin;
    if (custom !== undefined && (typeof custom !== "string" || custom.length > 20_000)) throw new ApiError("VALIDATION", "Custom input is limited to 20,000 characters.", 400);
    const runner = runnerOrFail();
    const release = limiter.acquire(attempt.id);
    const started = Date.now();
    try {
      if (q.type === "sql") {
        const mine = await runner.sql(sqlRequest(q, q.seed, answer.sql!, true));
        const expected = await runner.sql(sqlRequest(q, q.seed, q.expected, true));
        const ours = parseCsv(sqlOutcome(q, mine)), theirs = parseCsv(sqlOutcome(q, expected));
        const matches = mine.status === "ok" && expected.status === "ok" && sameResult(theirs, ours, q).equal;
        await opts.mutate(() => logRun(store, enrollmentId, { at: started, attemptId: attempt.id, question: index, kind: "sql", codeSha256: sha(answer.sql!),
          code: cap(answer.sql!, 16_000), results: [{ id: "sample", status: mine.status, passed: matches }], durationMs: Date.now() - started, outcome: mine.status }));
        // The expected query's text never leaves the server; its result on the visible data is the sample.
        res.json({ kind: "sql", status: mine.status, ...(mine.error ? { error: cap(mine.error, 4000) } : {}), result: ours, expected: theirs, matches, timeMs: mine.timeMs });
        return;
      }
      const tests = custom !== undefined ? [{ id: "custom", input: custom, output: "" }] : q.samples;
      const run = await runner.run(programRequest(q, answer, tests, Object.fromEntries(tests.map((t) => [t.id, t.output]))));
      const results = tests.map((t) => {
        const r = run.results.find((x) => x.id === t.id);
        if (!r) return { id: t.id, status: run.compile.ok ? "internal" : "compile_error" };
        const verdict = custom !== undefined ? { passed: undefined, own: q.mode === "function" ? splitResult(r.stdout).own : r.stdout, value: q.mode === "function" ? splitResult(r.stdout).result : undefined } : judge(q, r, t.output);
        return { id: t.id, status: r.status, ...(custom === undefined ? { passed: verdict.passed, input: t.input, expected: t.output } : {}),
          stdout: cap(verdict.own, 16_000), ...("value" in verdict && verdict.value !== undefined ? { returned: cap(verdict.value, 16_000) } : {}),
          stderr: cap(r.stderr, 8_000), exitCode: r.exitCode, timeMs: r.timeMs, memoryKb: r.memoryKb };
      });
      const code = codeText(answer);
      await opts.mutate(() => logRun(store, enrollmentId, { at: started, attemptId: attempt.id, question: index, kind: "run", language: answer.language, codeSha256: sha(code),
        code: cap(code, 16_000), ...(custom !== undefined ? { input: cap(custom, 4_000) } : {}), durationMs: Date.now() - started,
        results: results.map((r) => ({ id: r.id, status: r.status, ...("passed" in r && r.passed !== undefined ? { passed: r.passed } : {}) })) }));
      res.json({ kind: "program", compile: { ok: run.compile.ok, output: cap(run.compile.output, 8_000) }, results });
    } finally { release(); }
  }));

  // ---------------------------------------------------------------- terminal

  type Ticket = { enrollmentId: string; attemptId: string; number: number; index: number; expires: number };
  const tickets = new Map<string, Ticket>();
  /** A one-time ticket for the terminal socket (a socket cannot carry the exam page's headers). */
  app.post("/api/v1/candidate/terminal", wrap(async (req, res) => {
    const { enrollmentId, attempt, leaf, index } = candidateQuestion(req);
    const q = leaf.question as CodingQuestion | SqlQuestion;
    if (q.terminal === false) throw new ApiError("CONFLICT", "This question has no terminal.", 409);
    runnerOrFail();
    const now = Date.now();
    for (const [k, t] of tickets) if (t.expires < now) tickets.delete(k);
    const ticket = randomBytes(32).toString("hex");
    tickets.set(ticket, { enrollmentId, attemptId: attempt.id, number: req.body.number, index, expires: now + terminalLimits.ticketMs });
    res.status(201).json({ ticket, url: `/api/v1/candidate/terminal?ticket=${ticket}`, expires: now + terminalLimits.ticketMs, limits: terminalLimits });
  }));

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  function upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? "", "http://local");
    const raw = url.searchParams.get("ticket") ?? "";
    const ticket = [...tickets.entries()].find(([k]) => k.length === raw.length && timingSafeEqual(Buffer.from(k), Buffer.from(raw)))?.[1];
    if (ticket) tickets.delete(raw);
    if (!ticket || ticket.expires < Date.now()) { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return; }
    sockets.handleUpgrade(req, socket, head, (ws) => runTerminal(ws, ticket));
  }

  function runTerminal(ws: WebSocket, ticket: Ticket) {
    const send = (m: TerminalServerMessage) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    let session: TerminalSession | undefined;
    let release: (() => void) | undefined;
    let transcript = "", input = 0, output = 0, ended = false, outcome = "closed", codeSha = "", code = "", language: string | undefined;
    let sqlConsole = false, sqlLine = "";
    const started = Date.now();
    const note = (text: string) => { if (transcript.length < terminalLimits.transcript) transcript += text; };
    const stillActive = () => {
      const attempt = store.examAttempts.get(ticket.enrollmentId);
      if (!attempt || attempt.id !== ticket.attemptId || attempt.receipt) return false;
      const { state, paper } = routes.assessmentView(ticket.enrollmentId);
      return state === "active" && (!attempt.layout || sectionOpen(store, attempt, paper, sectionAt(attempt, ticket.number), Date.now()));
    };
    const finish = (reason?: string) => {
      if (ended) return;
      ended = true;
      if (reason) { outcome = reason; send({ type: "killed", reason }); }
      clearInterval(watch); clearTimeout(startTimer);
      session?.close(); release?.();
      if (session) void opts.mutate(() => logRun(store, ticket.enrollmentId, { at: started, attemptId: ticket.attemptId, question: ticket.index, kind: "terminal",
        ...(language ? { language } : {}), codeSha256: codeSha, code: cap(code, 16_000), transcript: cap(transcript, terminalLimits.transcript), durationMs: Date.now() - started, outcome })).catch(() => undefined);
      ws.close();
    };
    const watch = setInterval(() => {
      if (Date.now() - started > terminalLimits.sessionMs) finish("session_limit");
      else { try { if (!stillActive()) finish("exam_paused"); } catch { finish("exam_paused"); } }
    }, 2_000);
    const startTimer = setTimeout(() => { if (!session) finish("no_start"); }, terminalLimits.startMs);
    ws.on("close", () => finish());
    ws.on("message", (data) => {
      let m: TerminalClientMessage;
      try { m = JSON.parse(String(data)); } catch { send({ type: "error", message: "Malformed message." }); return; }
      if (!session) {
        if (m.type !== "start") { send({ type: "error", message: "Send start first." }); return; }
        try {
          const attempt = store.examAttempts.get(ticket.enrollmentId);
          const paper = store.assessments.get(store.sessions.get(attempt?.sessionId ?? "")?.examId ?? "");
          const leaf = paperLeaves(paper)[ticket.index];
          if (!attempt || !leaf || !stillActive()) throw new ApiError("CONFLICT", "Your exam is not active.", 409);
          const q = leaf.question as CodingQuestion | SqlQuestion;
          let start: TerminalStart;
          if (q.type === "sql") {
            // Interactive SQL console on a throwaway database with the question's schema and visible data.
            start = { kind: "sql", engine: q.dialect, setup: `${q.schema}\n${q.seed}`, readOnly: q.task === "select", limits: sqlLimits(q) };
            sqlConsole = true; codeSha = sha(""); language = q.dialect;
          } else {
            const a = parsedCode(leaf, attempt, { language: m.language, ...(m.files ? { files: m.files } : { code: m.code ?? "" }) });
            const program = buildProgram(q, a.language!, { code: a.code, files: a.files });
            code = codeText(a); codeSha = sha(code); language = a.language;
            start = { kind: "program", language: program.language, files: program.files, entry: program.entry, limits: { ...limitsFor(q, a.language!), outputBytes: terminalLimits.outputBytes } };
          }
          release = limiter.acquire(ticket.attemptId);
          session = runnerOrFail().terminal(start);
        } catch (error) { send({ type: "error", message: error instanceof ApiError ? error.message : "The terminal could not start." }); finish("refused"); return; }
        clearTimeout(startTimer);
        session.onMessage((out) => {
          if (out.type === "stdout" || out.type === "stderr") {
            output += out.data.length;
            note(out.data);
            if (output > terminalLimits.outputBytes) { finish("output_limit"); return; }
          }
          if (out.type === "exit") outcome = `exit ${out.code}`;
          if (out.type === "killed") outcome = out.reason;
          send(out);
          if (out.type === "exit" || out.type === "killed") finish();
        });
        session.onClose(() => finish());
        return;
      }
      if (m.type === "stdin") {
        if (typeof m.data !== "string" || m.data.length > terminalLimits.stdinChunk) { send({ type: "error", message: "Input chunks are limited to 4,000 characters." }); return; }
        input += m.data.length;
        if (input > terminalLimits.inputBytes) { finish("input_limit"); return; }
        if (sqlConsole) {
          // SQL console: whole lines only, and never a client command (psql \…, sqlite3 .…) or a refused statement.
          sqlLine += m.data;
          const lines = sqlLine.split("\n");
          sqlLine = lines.pop() ?? "";
          for (const line of lines) {
            const refused = /^\s*[\\.]/.test(line) ? "Client commands are not available in the exam." : sqlIssue(line);
            if (refused) { send({ type: "stderr", data: refused + "\n" }); note(line + "\n[refused]\n"); continue; }
            note(line + "\n");
            session.send({ type: "stdin", data: line + "\n" });
          }
          return;
        }
        note(m.data);
        session.send({ type: "stdin", data: m.data });
      } else if (m.type === "eof" || m.type === "resize") session.send(m);
      else if (m.type === "kill") finish("candidate");
    });
  }

  // ---------------------------------------------------------------- staff: grading, similarity, run log

  function examFor(req: Request, permission: string) {
    const ctx = req.staff || staff(req);
    const exam = store.exams.get(String(req.params.id));
    if (!exam) throw new ApiError("NOT_FOUND", "not found", 404);
    store.assertOrg(ctx, exam.orgId);
    return { ctx: store.requireOnExam(ctx, permission, exam.id), exam, paper: store.assessments.get(exam.id) };
  }

  /**
   * Run hidden tests and hidden SQL variants on submitted answers not graded yet (all of them with
   * `force`). Self-managed: runner calls happen outside the write queue; results land in one short write.
   */
  app.post("/api/v1/exams/:id/results/grade", wrap(async (req, res) => {
    const { ctx, exam, paper } = examFor(req, "results.mark");
    const runner = runnerOrFail();
    const force = req.body?.force === true;
    const only = typeof req.body?.enrollmentId === "string" ? req.body.enrollmentId : undefined;
    const jobs: { enrollmentId: string; attemptId?: string; index: number; q: CodingQuestion | SqlQuestion; stored?: string }[] = [];
    for (const enrollment of store.enrollments.values()) {
      if (enrollment.examId !== exam.id || (only && enrollment.id !== only)) continue;
      const attempt = store.examAttempts.get(enrollment.id);
      if (!attempt?.receipt) continue;
      const grades = store.codeGrades.get(enrollment.id) ?? {};
      for (const leaf of paperLeaves(paper)) {
        const q = leaf.question;
        if ((q.type !== "coding" && q.type !== "sql") || !attempt.order.includes(leaf.index) || (q.type === "coding" && !q.hidden.length)) continue;
        if (grades[leaf.index] && !force) continue;
        jobs.push({ enrollmentId: enrollment.id, attemptId: attempt.id, index: leaf.index, q, stored: attempt.answers[leaf.index] });
      }
    }
    const cache = new Map<string, SqlResult>();
    const done: { job: typeof jobs[number]; grading: Grading }[] = [];
    let failed = 0;
    const queue = [...jobs];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        try { done.push({ job, grading: await gradeLeaf(runner, job.q, job.stored, cache) }); } catch { failed++; }
      }
    }));
    await opts.mutate(() => {
      for (const { job, grading } of done) {
        const attempt = store.examAttempts.get(job.enrollmentId);
        // The candidate's data may have been erased, or the attempt replaced, while the runner worked.
        if (!attempt?.receipt || attempt.id !== job.attemptId || attempt.answers[job.index] !== job.stored) continue;
        const grades = store.codeGrades.get(job.enrollmentId) ?? {};
        grades[job.index] = grading;
        store.codeGrades.set(job.enrollmentId, grades);
      }
      store.auditAccess({ orgId: exam.orgId, actorId: ctx.userId, action: "results.code_graded", payload: { examId: exam.id, graded: done.length, failed, force } });
    });
    res.json({ graded: done.length, failed, pending: jobs.length - done.length - failed });
  }));

  /**
   * Code similarity across candidates of the same question (winnowing). Raises a low-severity review
   * item per candidate involved: a reason for a person to compare, never a mark or a verdict.
   */
  app.post("/api/v1/exams/:id/results/similarity", (req, res, next) => {
    try {
      const { ctx, exam, paper } = examFor(req, "results.mark");
      const threshold = typeof req.body?.threshold === "number" && req.body.threshold >= 0.5 && req.body.threshold <= 1 ? req.body.threshold : 0.8;
      const now = Date.now();
      const pairs: SimilarityReport["pairs"] = [];
      const submitted = [...store.enrollments.values()].filter((e) => e.examId === exam.id && store.examAttempts.get(e.id)?.receipt);
      for (const leaf of paperLeaves(paper)) {
        const q = leaf.question as LeafQuestion;
        if (q.type !== "coding" && q.type !== "sql") continue;
        const byLanguage = new Map<string, { id: string; code: string }[]>();
        for (const e of submitted) {
          const a = answerOf(store.examAttempts.get(e.id)!.answers[leaf.index]);
          if (!a) continue;
          const lang = q.type === "sql" ? "sql" : a.language ?? "";
          byLanguage.set(lang, [...(byLanguage.get(lang) ?? []), { id: e.id, code: codeText(a) }]);
        }
        for (const [lang, subs] of byLanguage) {
          const starter = q.type === "coding" ? starterCode(q, lang as Language) : "";
          for (const p of similarPairs(subs, starter, threshold)) pairs.push({ question: leaf.index, language: lang, ...p });
        }
      }
      store.codeSimilarity.set(exam.id, { at: now, by: ctx.userId, threshold, pairs });
      const flagged = new Map<string, number[]>();
      for (const p of pairs) for (const id of [p.a, p.b]) flagged.set(id, [...new Set([...(flagged.get(id) ?? []), p.question + 1])]);
      for (const [enrollmentId, questions] of flagged) {
        const session = store.sessions.get(store.examAttempts.get(enrollmentId)?.sessionId ?? "");
        if (!session) continue;
        raiseReviewItem(store, session, "CODE_SIMILARITY",
          `Code very similar to another candidate's on question ${questions.join(", ")}. Compare them in Results: similarity is a reason to look, not a finding.`, "low", now);
      }
      store.audit.push({ orgId: exam.orgId, actorId: ctx.userId, action: "results.similarity_checked", payload: { examId: exam.id, pairs: pairs.length, threshold } });
      res.json({ at: now, threshold, pairs });
    } catch (error) { next(error); }
  });

  /** A candidate's runs and terminal sessions with their input and output (evidence for staff). */
  app.get("/api/v1/exams/:id/results/:enrollmentId/runs", (req, res, next) => {
    try {
      const { exam } = examFor(req, "results.mark");
      const enrollment = store.enrollments.get(String(req.params.enrollmentId));
      if (!enrollment || enrollment.examId !== exam.id) throw new ApiError("NOT_FOUND", "Candidate not found for this exam", 404);
      res.json({ items: store.codeRuns.get(enrollment.id) ?? [] });
    } catch (error) { next(error); }
  });

  void cfg; void questionMax;
  return { upgrade };
}
