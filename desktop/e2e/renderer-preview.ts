/**
 * The bundled exam renderer against the real control-plane code, without the Rust shell: a test
 * stand-in for the app's IPC (renderer-shots.py drives the built desktop/dist in a headless browser).
 *
 *   cd server && node --import tsx ../desktop/e2e/renderer-preview.ts
 *
 * Starts the server app in memory with the every-question-type paper (contracts example) and a
 * candidate in a running exam, then answers POST /invoke {command, args} the way the Rust core
 * does: candidate_call ops become the same validated candidate API requests, and terminal_open /
 * terminal_send / terminal_close relay the terminal WebSocket (messages are fetched with __poll).
 * The runner is the server tests' FakeRunner (no sandbox: local only, never shipped).
 * Prints one JSON line {port} when ready.
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import { createApp } from "../../server/src/app.js";
import { loadConfig } from "../../server/src/config.js";
import { LiveDesk } from "../../server/src/live-desk.js";
import { Store } from "../../server/src/store.js";
import { startedCandidate } from "../../server/tests/helpers/candidate.js";
import { FakeRunner } from "../../server/tests/helpers/fake-runner.js";

delete process.env.DATABASE_URL;
const paper = JSON.parse(readFileSync(new URL("../../contracts/v1/examples/paper__all-types.json", import.meta.url), "utf8"));
const store = new Store("renderer-preview-pepper");
const live = new LiveDesk(store);
const app = createApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), store, live, { runner: new FakeRunner() });
const server = http.createServer(app);
server.on("upgrade", (req, socket, head) => app.locals.terminalUpgrade(req, socket, head));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const { port } = server.address() as import("node:net").AddressInfo;
const base = `http://127.0.0.1:${port}/api/v1`;
const c = await startedCandidate(store, base, { ...structuredClone(paper), version: 1 });
const headers: Record<string, string> = { ...c.candidateHeaders };

async function candidate(method: string, route: string, body?: unknown) {
  const res = await fetch(`${base}/candidate/${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (json && typeof json.csrf === "string") { headers["x-candidate-csrf"] = json.csrf; delete json.csrf; }
  if (!res.ok) throw { status: res.status, code: json?.code ?? "", message: json?.error ?? "" };
  return json;
}

/** pp_core::api::CandidateCall::to_request, op by op. */
function request(call: Record<string, unknown>): [string, string, unknown?] {
  switch (call.op) {
    case "assessment": return ["GET", `assessment?number=${Number(call.number)}`];
    case "open": return ["POST", "open", { number: call.number }];
    case "answer": return ["PATCH", "answer", { number: call.number, value: call.value, version: call.version }];
    case "submit": return ["POST", "submit", { version: call.version }];
    case "section": return ["POST", "section", { index: call.index, version: call.version }];
    case "run": return ["POST", "run", { number: call.number, answer: call.answer, ...(typeof call.stdin === "string" ? { stdin: call.stdin } : {}) }];
    case "signal": return ["POST", "signal", { kind: call.kind, ...(call.extra as object) }];
    case "screen_code": return ["GET", "screen-code"];
    default: throw { status: 400, code: "VALIDATION", message: "unknown call" };
  }
}

const terminals = new Map<string, { ws: WebSocket; queue: unknown[] }>();
let nextTerminal = 1;

async function invoke(command: string, args: Record<string, any>): Promise<unknown> {
  switch (command) {
    case "exam_context": return { signed_in: false };
    case "candidate_call": { const [method, route, body] = request(args.call); return candidate(method, route, body); }
    case "exam_policy": case "candidate_sign_in_again": case "copy_receipt": return null;
    case "terminal_open": {
      const { url } = await candidate("POST", "terminal", { number: args.number });
      const ws = new WebSocket(`ws://127.0.0.1:${port}${url}`);
      const id = String(nextTerminal++);
      const entry = { ws, queue: [] as unknown[] };
      terminals.set(id, entry);
      ws.on("message", (data) => entry.queue.push(JSON.parse(String(data))));
      ws.on("close", () => entry.queue.push({ type: "closed" }));
      await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      ws.send(JSON.stringify({ type: "start", ...args.start }));
      return { id };
    }
    case "terminal_send": terminals.get(String(args.id))?.ws.send(JSON.stringify(args.message)); return null;
    case "terminal_close": terminals.get(String(args.id))?.ws.close(); return null;
    case "__poll": { const entry = terminals.get(String(args.id)); const out = entry?.queue.splice(0) ?? []; return out; }
    default: throw { status: 403, code: "FORBIDDEN", message: `no command ${command}` };
  }
}

const control = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { command, args } = JSON.parse(body || "{}");
  try { res.end(JSON.stringify({ value: (await invoke(command, args ?? {})) ?? null })); }
  catch (error) { res.end(JSON.stringify({ error: error instanceof Error ? { status: 0, message: error.message } : error })); }
});
await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", () => resolve()));
process.stdout.write(JSON.stringify({ port: (control.address() as import("node:net").AddressInfo).port }) + "\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
