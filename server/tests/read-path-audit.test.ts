import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { isCheckpointedRequest } from "../src/db/checkpoint.ts";

/**
 * Lint (#122): a handler that does not run inside the checkpoint transaction must never push to
 * store.audit directly. Such a row joins whatever group-commit batch happens to be in flight, and
 * when an unrelated job in that batch fails the rollback erases it silently. Read-path audit rows
 * go through store.auditAccess (the deferred inbox), or the route becomes checkpointed.
 *
 * The scan follows each route handler, the same-file helper functions it calls, and the Store
 * methods it calls (with the Store methods those call in turn).
 */

const SRC = new URL("../src/", import.meta.url);
const ROUTE = /\bapp\.(get|post|put|patch|delete)\(\s*("[^"]*"|`[^`]*`|path(?:\s*\+\s*"[^"]*")?)\s*,/g;
const DIRECT_PUSH = /\baudit\.push\(/;
const IDENT = "[A-Za-z_$][\\w$]*";

/** Text of the block that starts at the first `{` at or after `from` (string- and comment-aware enough for this codebase). */
function bodyAt(source: string, from: number): string {
  const open = source.indexOf("{", from);
  if (open < 0) return "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") { i = source.indexOf("\n", i); if (i < 0) break; continue; }
    if (ch === "/" && source[i + 1] === "*") { i = source.indexOf("*/", i + 2) + 1; continue; }
    if (ch === "\"" || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    if (ch === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  return source.slice(open);
}

/** Same-file helpers: `function name(` and `const name = (...) =>`. */
function helpers(source: string) {
  const found = new Map<string, string>();
  for (const match of source.matchAll(new RegExp(`\\bfunction\\s+(${IDENT})\\s*\\(`, "g"))) found.set(match[1], bodyAt(source, match.index! + match[0].length));
  for (const match of source.matchAll(new RegExp(`\\bconst\\s+(${IDENT})\\s*=\\s*(?:async\\s*)?\\([^)]*\\)[^=]*=>\\s*`, "g"))) {
    const at = match.index! + match[0].length;
    found.set(match[1], source[at] === "{" ? bodyAt(source, at) : source.slice(at, source.indexOf("\n", at)));
  }
  return found;
}

/** Store methods that push to this.audit directly, themselves or through other Store methods. */
function storePushers(source: string) {
  const methods = new Map<string, string>();
  for (const match of source.matchAll(new RegExp(`^  (?:(?:private|public|async|static|get)\\s+)*(${IDENT})\\s*\\([^\\n]*\\{\\s*$`, "gm"))) {
    methods.set(match[1], bodyAt(source, match.index! + match[0].length - 1));
  }
  // auditAccess is the sanctioned way: it pushes only inside a write transaction.
  methods.delete("auditAccess");
  const pushers = new Set([...methods].filter(([, body]) => DIRECT_PUSH.test(body)).map(([name]) => name));
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, body] of methods) {
      if (pushers.has(name)) continue;
      if ([...body.matchAll(new RegExp(`\\bthis\\.(${IDENT})\\(`, "g"))].some((m) => pushers.has(m[1]))) { pushers.add(name); grew = true; }
    }
  }
  return pushers;
}

function pushesDirectly(body: string, local: Map<string, string>, store: Set<string>, seen = new Set<string>()): string | undefined {
  if (DIRECT_PUSH.test(body)) return "handler";
  for (const match of body.matchAll(new RegExp(`\\bstore\\.(${IDENT})\\(`, "g"))) if (store.has(match[1])) return `store.${match[1]}`;
  for (const match of body.matchAll(new RegExp(`(?<![.\\w$])(${IDENT})\\s*\\(`, "g"))) {
    const name = match[1];
    if (seen.has(name) || !local.has(name)) continue;
    seen.add(name);
    if (pushesDirectly(local.get(name)!, local, store, seen)) return name;
  }
}

/** Every non-checkpointed route whose handler pushes to store.audit directly. */
export function readPathAuditViolations(sources: Array<[string, string]>, storeSource: string) {
  const pushers = storePushers(storeSource);
  const violations: string[] = [];
  let routes = 0;
  for (const [file, source] of sources) {
    const local = helpers(source);
    const pathConst = /const path = "([^"]+)"/.exec(source)?.[1];
    for (const match of source.matchAll(ROUTE)) {
      const method = match[1].toUpperCase();
      const raw = match[2];
      const route = raw.startsWith("path") ? (pathConst ?? "") + (/"([^"]*)"/.exec(raw)?.[1] ?? "") : raw.slice(1, -1);
      if (!route.startsWith("/api/")) continue;
      routes++;
      const sample = route.replace(/\$\{[^}]+\}/g, "x").replace(/:[A-Za-z_]+/g, "x");
      if (isCheckpointedRequest(method, sample)) continue;
      const via = pushesDirectly(bodyAt(source, match.index! + match[0].length), local, pushers);
      if (via) violations.push(`${file}: ${method} ${route}${via === "handler" ? "" : ` (via ${via})`}`);
    }
  }
  return { violations, routes, pushers };
}

test("read-path handlers never push to store.audit directly (use store.auditAccess)", () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));
  const sources = files.map((file) => [file, readFileSync(new URL(file, SRC), "utf8").replace(/\r\n/g, "\n")] as [string, string]);
  const { violations, routes, pushers } = readPathAuditViolations(sources, sources.find(([file]) => file === "store.ts")![1]);
  assert.ok(routes > 100, `the scan found ${routes} routes; the route pattern no longer matches the code`);
  assert.ok(pushers.has("createExam") && !pushers.has("require"), "the Store method scan no longer matches the code");
  assert.deepEqual(violations, [], "non-checkpointed handlers that push to store.audit directly:\n" + violations.join("\n"));
});

test("the lint catches direct pushes in a read handler, a helper it calls and a Store method it calls", () => {
  const storeSource = `
export class Store {
  audit = [];
  auditAccess(row) {
    if (this.deferReadAudit) this.auditInbox.push(row);
    else this.audit.push(row);
  }
  noteView(id: string) {
    this.audit.push({ action: "view", payload: { id } });
  }
  viaOther(id: string) {
    return this.noteView(id);
  }
  denied(id: string) {
    this.auditAccess({ action: "deny", payload: { id } });
  }
}`;
  const source = `
    function noteRead() { store.audit.push({ action: "x" }); }
    app.get("/api/v1/exams/:id/thing", handle((req, res) => { store.audit.push({ action: "a" }); }));
    app.get("/api/v1/exams/:id/other", handle((req, res) => { noteRead(); }));
    app.get("/api/v1/exams/:id/method", handle((req, res) => { store.viaOther("1"); }));
    app.get("/api/v1/exams/:id/fine", handle((req, res) => { store.auditAccess({ action: "b" }); store.denied("1"); }));
    app.post("/api/v1/exams/:id/write", handle((req, res) => { store.audit.push({ action: "c" }); store.noteView("1"); }));
  `;
  const { violations, routes } = readPathAuditViolations([["fixture.ts", source]], storeSource);
  assert.equal(routes, 5);
  assert.deepEqual(violations, [
    "fixture.ts: GET /api/v1/exams/:id/thing",
    "fixture.ts: GET /api/v1/exams/:id/other (via noteRead)",
    "fixture.ts: GET /api/v1/exams/:id/method (via store.viaOther)",
  ]);
});
