/**
 * The exam window runs the reference exam page (admin/src/pages/Candidate.tsx and its question
 * renderers) unchanged, so it looks and behaves exactly like today's page. Only its transport is
 * replaced: this shim is the page's `fetch`. Each `/api/v1/candidate/*` request becomes one
 * validated IPC call (`candidate_call`). Rust adds the session cookie, the CSRF token and the
 * desktop proof; the page never sees any of them. Everything else is refused as a network error.
 * The page has no real network access anyway (CSP connect-src ipc:).
 */
import { asIpcError, invoke } from "../shared/ipc";

export const SIGN_IN_AGAIN_SIGNAL = "__PHONE_PROCTOR_SIGN_IN_AGAIN__";
const PREFIX = "/api/v1/candidate/";

type Call = Record<string, unknown> & { op: string };

/** Map a page request to a CandidateCall, or undefined when it is not allowed. */
export function toCall(method: string, path: string, body: Record<string, unknown> | undefined): Call | "join" | "terminal" | undefined {
  const url = new URL(path, "http://exam.local");
  if (!url.pathname.startsWith(PREFIX) || url.origin !== "http://exam.local") return undefined;
  const route = url.pathname.slice(PREFIX.length);
  const b = body ?? {};
  switch (`${method.toUpperCase()} ${route}`) {
    case "GET assessment": return { op: "assessment", number: Number(url.searchParams.get("number") ?? 0) };
    case "GET screen-code": return { op: "screen_code" };
    case "POST join": return typeof b.code === "string" ? { op: "join_code", code: b.code } : "join";
    case "POST open": return { op: "open", number: b.number };
    case "PATCH answer": return { op: "answer", number: b.number, value: b.value ?? null, version: b.version ?? null };
    case "POST submit": return { op: "submit", version: b.version ?? null };
    case "POST section": return { op: "section", index: b.index, version: b.version ?? null };
    case "POST run": return { op: "run", number: b.number, answer: b.answer ?? null, ...(typeof b.stdin === "string" ? { stdin: b.stdin } : {}) };
    case "POST signal": {
      const { kind, ...extra } = b;
      return { op: "signal", kind, extra };
    }
    case "POST terminal": return "terminal";
    default: return undefined;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export async function shimFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
  const method = init.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
  let body: Record<string, unknown> | undefined;
  if (typeof init.body === "string") {
    try { body = JSON.parse(init.body); } catch { throw new TypeError("Failed to fetch"); }
  }
  const call = toCall(method, path, body);
  if (call === undefined) throw new TypeError("Failed to fetch");
  try {
    if (call === "terminal") {
      // The exam window's terminal never takes a ticket or a socket URL: its renderers ask Rust to open
      // the relay directly (terminal_open, src/questions/terminal-relay.ts). The web page's route stays refused.
      return json(503, { code: "UNAVAILABLE", error: "Open the terminal from the question's Terminal section." });
    }
    if (call === "join") {
      const joined = await invoke<{ signed_in: boolean; view?: unknown }>("candidate_join");
      return joined.view ? json(200, joined.view) : json(401, { code: "AUTH_DENIED", error: "Sign in again in the Phone-Proctor app." });
    }
    return json(200, await invoke("candidate_call", { call }));
  } catch (raw) {
    const err = asIpcError(raw);
    if (!err.status) throw new TypeError("Failed to fetch");
    return json(err.status, { code: err.code, error: err.message }, err.retry_after_s ? { "retry-after": String(err.retry_after_s) } : {});
  }
}

/** Replace fetch and wire the page's signals to the app. */
export function installShim(win: Window & typeof globalThis = window) {
  Object.defineProperty(win, "fetch", { value: shimFetch, writable: false, configurable: false });
  const info = win.console.info.bind(win.console);
  win.console.info = (...args: unknown[]) => {
    if (args[0] === SIGN_IN_AGAIN_SIGNAL) { void invoke("candidate_sign_in_again").catch(() => undefined); return; }
    info(...args);
  };
  win.document.addEventListener("phone-proctor-policy", (event) => {
    const detail = (event as CustomEvent).detail ?? {};
    void invoke("exam_policy", { active: detail.active === true, restrictClipboard: detail.restrictClipboard === true }).catch(() => undefined);
  });
}
