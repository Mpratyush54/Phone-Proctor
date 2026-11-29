/**
 * Coding questions: the program the runner executes for each language and mode, and how its output
 * is compared with the expected output. Function mode (LeetCode style) wraps the candidate's code in a
 * per-language harness that reads the arguments as JSON from stdin, calls the function and prints the
 * JSON result after a sentinel, so the candidate's own prints never mix with the result. Pure.
 */
import type { CodingQuestion, CompareMode, FunctionSignature, Language, ValueType } from "./model.js";

export const RESULT_SENTINEL = "\u0001RESULT\u0001";
export type RunFile = { path: string; content: string };
/** What the runner needs to build and run one program. */
export type Program = { language: Language; files: RunFile[]; entry: string };

const SOURCE: Record<Language, string> = { python: "solution.py", c: "solution.c", cpp: "solution.cpp", java: "Main.java", javascript: "solution.js" };
export const sourceFile = (language: Language) => SOURCE[language];

/** The program for a candidate's answer (code, or project files) to a coding question. */
export function buildProgram(q: CodingQuestion, language: Language, answer: { code?: string; files?: RunFile[] }): Program {
  if (q.mode === "project") {
    const project = q.project?.[language];
    // The question's files (hidden tests included) are laid down first; the candidate's files replace
    // editable starter files, never read-only or hidden ones.
    const files = new Map((project?.files ?? []).map((f) => [f.path, f]));
    for (const f of answer.files ?? []) { const base = files.get(f.path); if (!base?.readOnly) files.set(f.path, { path: f.path, content: f.content }); }
    return { language, files: [...files.values()].map(({ path, content }) => ({ path, content })), entry: project?.entry ?? sourceFile(language) };
  }
  const code = answer.code ?? "";
  if (q.mode === "stdio" || !q.function) {
    return { language, files: [{ path: sourceFile(language), content: code }], entry: sourceFile(language) };
  }
  return functionProgram(q.function, language, code);
}

export function functionProgram(sig: FunctionSignature, language: Language, code: string): Program {
  switch (language) {
    case "python": return { language, entry: "main.py", files: [{ path: "solution.py", content: code }, { path: "main.py", content: pythonHarness(sig) }] };
    case "javascript": return { language, entry: "main.js", files: [{ path: "main.js", content: code + "\n" + jsHarness(sig) }] };
    case "java": return { language, entry: "Main.java", files: [{ path: "Solution.java", content: code }, { path: "Main.java", content: javaHarness(sig) }] };
    case "cpp": return { language, entry: "main.cpp", files: [{ path: "solution.cpp", content: code }, { path: "main.cpp", content: cppHarness(sig) }] };
    case "c": return { language, entry: "main.c", files: [{ path: "solution.c", content: code }, { path: "main.c", content: cHarness(sig) }] };
  }
}

/** The candidate's own output and the harness's result (function mode). */
export function splitResult(stdout: string): { own: string; result?: string } {
  const at = stdout.lastIndexOf(RESULT_SENTINEL);
  if (at < 0) return { own: stdout };
  return { own: stdout.slice(0, at).replace(/\n$/, ""), result: stdout.slice(at + RESULT_SENTINEL.length).trim() };
}

// ---------------------------------------------------------------- comparison

const trimLines = (s: string) => s.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/\s+$/, "")).join("\n").replace(/\n+$/, "");
const tokens = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const close = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

/** Whether a program's output matches the expected output under the question's comparison. */
export function compareOutput(expected: string, actual: string, mode: CompareMode = "trim", tolerance = 1e-6, json = false): boolean {
  if (json) return compareJson(expected, actual, mode, tolerance);
  switch (mode) {
    case "exact": return actual === expected;
    case "tokens": { const a = tokens(actual), e = tokens(expected); return a.length === e.length && a.every((t, i) => t === e[i]); }
    case "float": {
      const a = tokens(actual), e = tokens(expected);
      return a.length === e.length && a.every((t, i) => {
        const x = Number(t), y = Number(e[i]);
        return t === e[i] || (Number.isFinite(x) && Number.isFinite(y) && close(x, y, tolerance));
      });
    }
    case "unordered": {
      const lines = (s: string) => trimLines(s).split("\n").filter((l) => l.trim()).sort();
      const a = lines(actual), e = lines(expected);
      return a.length === e.length && a.every((l, i) => l === e[i]);
    }
    default: return trimLines(actual) === trimLines(expected);
  }
}

function compareJson(expected: string, actual: string, mode: CompareMode, tolerance: number): boolean {
  let e: unknown, a: unknown;
  try { e = JSON.parse(expected); a = JSON.parse(actual); } catch { return false; }
  if (mode === "unordered" && Array.isArray(e) && Array.isArray(a)) {
    const key = (x: unknown) => JSON.stringify(x);
    e = [...e].sort((x, y) => key(x).localeCompare(key(y)));
    a = [...a].sort((x, y) => key(x).localeCompare(key(y)));
  }
  return deepEqual(e, a, mode === "exact" ? 0 : tolerance);
}
function deepEqual(e: unknown, a: unknown, tol: number): boolean {
  if (typeof e === "number" && typeof a === "number") return tol ? close(a, e, tol) : a === e;
  if (Array.isArray(e)) return Array.isArray(a) && a.length === e.length && e.every((x, i) => deepEqual(x, a[i], tol));
  if (e && typeof e === "object") {
    if (!a || typeof a !== "object" || Array.isArray(a)) return false;
    const ek = Object.keys(e).sort(), ak = Object.keys(a).sort();
    return ek.length === ak.length && ek.every((k, i) => k === ak[i] && deepEqual((e as Record<string, unknown>)[k], (a as Record<string, unknown>)[k], tol));
  }
  return e === a;
}

// ---------------------------------------------------------------- starter code

const JAVA: Record<ValueType, string> = { int: "int", long: "long", float: "double", bool: "boolean", string: "String", "int[]": "int[]", "long[]": "long[]",
  "float[]": "double[]", "bool[]": "boolean[]", "string[]": "String[]", "int[][]": "int[][]", "float[][]": "double[][]", "string[][]": "String[][]" };
const CPP: Record<ValueType, string> = { int: "int", long: "long long", float: "double", bool: "bool", string: "string", "int[]": "vector<int>", "long[]": "vector<long long>",
  "float[]": "vector<double>", "bool[]": "vector<bool>", "string[]": "vector<string>", "int[][]": "vector<vector<int>>", "float[][]": "vector<vector<double>>", "string[][]": "vector<vector<string>>" };
const C_SCALAR: Partial<Record<ValueType, string>> = { int: "int", long: "long long", float: "double", bool: "bool", string: "char*" };
const C_ARRAY: Partial<Record<ValueType, string>> = { "int[]": "int", "long[]": "long long", "float[]": "double", "bool[]": "bool" };
const cParams = (sig: FunctionSignature) => sig.params.flatMap((p) => C_ARRAY[p.type] ? [`${C_ARRAY[p.type]}* ${p.name}`, `int ${p.name}Size`] : [`${C_SCALAR[p.type]} ${p.name}`]);
const cReturn = (t: ValueType) => C_ARRAY[t] ? `${C_ARRAY[t]}*` : C_SCALAR[t] ?? "int";

/** A starter (empty implementation) for a signature in a language. */
export function starterFor(sig: FunctionSignature, language: Language): string {
  const names = sig.params.map((p) => p.name);
  switch (language) {
    case "python": return `class Solution:\n    def ${sig.name}(self, ${names.join(", ")}):\n        # Write your code here\n        pass\n`;
    case "javascript": return `/**\n${sig.params.map((p) => ` * @param {${p.type}} ${p.name}`).join("\n")}\n * @return {${sig.returns}}\n */\nfunction ${sig.name}(${names.join(", ")}) {\n  // Write your code here\n}\n`;
    case "java": return `class Solution {\n    public ${JAVA[sig.returns]} ${sig.name}(${sig.params.map((p) => `${JAVA[p.type]} ${p.name}`).join(", ")}) {\n        // Write your code here\n        return ${javaDefault(sig.returns)};\n    }\n}\n`;
    case "cpp": return `class Solution {\npublic:\n    ${CPP[sig.returns]} ${sig.name}(${sig.params.map((p) => `${CPP[p.type]}${p.type.endsWith("]") || p.type === "string" ? "&" : ""} ${p.name}`).join(", ")}) {\n        // Write your code here\n        return {};\n    }\n};\n`;
    case "c": {
      const params = [...cParams(sig), ...(C_ARRAY[sig.returns] ? ["int* returnSize"] : [])];
      return `/* Arrays come with their length (nameSize). ${C_ARRAY[sig.returns] ? "Return a malloc'd array and set *returnSize." : ""} */\n${cReturn(sig.returns)} ${sig.name}(${params.join(", ")}) {\n    /* Write your code here */\n    return 0;\n}\n`;
    }
  }
}
const javaDefault = (t: ValueType) => t === "bool" ? "false" : t === "string" || t.endsWith("]") ? "null" : "0";

// ---------------------------------------------------------------- harnesses

function pythonHarness(sig: FunctionSignature) {
  return `import sys, json
import solution as _s
_args = json.loads(sys.stdin.read())
_fn = getattr(_s, ${JSON.stringify(sig.name)}, None)
if _fn is None:
    _fn = getattr(_s.Solution(), ${JSON.stringify(sig.name)})
_res = _fn(*_args)
sys.stdout.flush()
sys.stdout.write("\\n" + ${JSON.stringify(RESULT_SENTINEL)} + json.dumps(_res) + "\\n")
`;
}

function jsHarness(sig: FunctionSignature) {
  const n = sig.name;
  return `;(() => {
  const __args = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const __fn = typeof ${n} === "function" ? ${n} : (() => { const s = new Solution(); return s.${n}.bind(s); })();
  const __res = __fn(...__args);
  process.stdout.write("\\n" + ${JSON.stringify(RESULT_SENTINEL)} + JSON.stringify(__res === undefined ? null : __res) + "\\n");
})();
`;
}

const JAVA_READ: Record<ValueType, (v: string) => string> = {
  int: (v) => `((Number) ${v}).intValue()`, long: (v) => `((Number) ${v}).longValue()`, float: (v) => `((Number) ${v}).doubleValue()`,
  bool: (v) => `(Boolean) ${v}`, string: (v) => `(String) ${v}`,
  "int[]": (v) => `J.ints(${v})`, "long[]": (v) => `J.longs(${v})`, "float[]": (v) => `J.doubles(${v})`, "bool[]": (v) => `J.bools(${v})`,
  "string[]": (v) => `J.strings(${v})`, "int[][]": (v) => `J.ints2(${v})`, "float[][]": (v) => `J.doubles2(${v})`, "string[][]": (v) => `J.strings2(${v})`,
};
function javaHarness(sig: FunctionSignature) {
  const args = sig.params.map((p, i) => JAVA_READ[p.type](`a.get(${i})`)).join(", ");
  return `import java.util.*;
import java.io.*;
class J {
  String s; int i;
  J(String s) { this.s = s; }
  void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
  Object v() {
    ws(); char c = s.charAt(i);
    if (c == '[') { i++; List<Object> l = new ArrayList<>(); ws(); if (s.charAt(i) == ']') { i++; return l; }
      while (true) { l.add(v()); ws(); if (s.charAt(i++) == ']') return l; } }
    if (c == '"') { StringBuilder b = new StringBuilder(); i++;
      while (s.charAt(i) != '"') { char d = s.charAt(i++); if (d == '\\\\') { char e = s.charAt(i++);
        if (e == 'n') b.append('\\n'); else if (e == 't') b.append('\\t'); else if (e == 'u') { b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; } else b.append(e); }
        else b.append(d); } i++; return b.toString(); }
    if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
    if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
    if (s.startsWith("null", i)) { i += 4; return null; }
    int st = i; while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
    String n = s.substring(st, i);
    if (n.contains(".") || n.contains("e") || n.contains("E")) return Double.parseDouble(n);
    return Long.parseLong(n);
  }
  @SuppressWarnings("unchecked") static List<Object> l(Object o) { return (List<Object>) o; }
  static int[] ints(Object o) { List<Object> x = l(o); int[] r = new int[x.size()]; for (int k = 0; k < r.length; k++) r[k] = ((Number) x.get(k)).intValue(); return r; }
  static long[] longs(Object o) { List<Object> x = l(o); long[] r = new long[x.size()]; for (int k = 0; k < r.length; k++) r[k] = ((Number) x.get(k)).longValue(); return r; }
  static double[] doubles(Object o) { List<Object> x = l(o); double[] r = new double[x.size()]; for (int k = 0; k < r.length; k++) r[k] = ((Number) x.get(k)).doubleValue(); return r; }
  static boolean[] bools(Object o) { List<Object> x = l(o); boolean[] r = new boolean[x.size()]; for (int k = 0; k < r.length; k++) r[k] = (Boolean) x.get(k); return r; }
  static String[] strings(Object o) { List<Object> x = l(o); String[] r = new String[x.size()]; for (int k = 0; k < r.length; k++) r[k] = (String) x.get(k); return r; }
  static int[][] ints2(Object o) { List<Object> x = l(o); int[][] r = new int[x.size()][]; for (int k = 0; k < r.length; k++) r[k] = ints(x.get(k)); return r; }
  static double[][] doubles2(Object o) { List<Object> x = l(o); double[][] r = new double[x.size()][]; for (int k = 0; k < r.length; k++) r[k] = doubles(x.get(k)); return r; }
  static String[][] strings2(Object o) { List<Object> x = l(o); String[][] r = new String[x.size()][]; for (int k = 0; k < r.length; k++) r[k] = strings(x.get(k)); return r; }
  static String q(String s) { StringBuilder b = new StringBuilder("\\""); for (char c : s.toCharArray()) { if (c == '"' || c == '\\\\') b.append('\\\\').append(c);
    else if (c < 32) b.append(String.format("\\\\u%04x", (int) c)); else b.append(c); } return b.append('"').toString(); }
  static String w(Object o) {
    if (o == null) return "null";
    if (o instanceof String) return q((String) o);
    if (o instanceof int[]) { StringBuilder b = new StringBuilder("["); int[] a = (int[]) o; for (int k = 0; k < a.length; k++) b.append(k > 0 ? "," : "").append(a[k]); return b.append("]").toString(); }
    if (o instanceof long[]) { StringBuilder b = new StringBuilder("["); long[] a = (long[]) o; for (int k = 0; k < a.length; k++) b.append(k > 0 ? "," : "").append(a[k]); return b.append("]").toString(); }
    if (o instanceof double[]) { StringBuilder b = new StringBuilder("["); double[] a = (double[]) o; for (int k = 0; k < a.length; k++) b.append(k > 0 ? "," : "").append(a[k]); return b.append("]").toString(); }
    if (o instanceof boolean[]) { StringBuilder b = new StringBuilder("["); boolean[] a = (boolean[]) o; for (int k = 0; k < a.length; k++) b.append(k > 0 ? "," : "").append(a[k]); return b.append("]").toString(); }
    if (o instanceof Object[]) { StringBuilder b = new StringBuilder("["); Object[] a = (Object[]) o; for (int k = 0; k < a.length; k++) b.append(k > 0 ? "," : "").append(w(a[k])); return b.append("]").toString(); }
    if (o instanceof Collection) { StringBuilder b = new StringBuilder("["); int k = 0; for (Object x : (Collection<?>) o) b.append(k++ > 0 ? "," : "").append(w(x)); return b.append("]").toString(); }
    return String.valueOf(o);
  }
}
public class Main {
  public static void main(String[] argv) throws Exception {
    String in = new String(System.in.readAllBytes(), "UTF-8");
    List<Object> a = J.l(new J(in).v());
    Object r = new Solution().${sig.name}(${args});
    System.out.flush();
    System.out.print("\\n${RESULT_SENTINEL.replace(/\u0001/g, "\\u0001")}" + J.w(r) + "\\n");
    System.out.flush();
  }
}
`;
}

const CPP_READ: Record<ValueType, string> = { int: "rd_int", long: "rd_ll", float: "rd_dbl", bool: "rd_bool", string: "rd_str", "int[]": "rd_vec<int>(rd_int)",
  "long[]": "rd_vec<long long>(rd_ll)", "float[]": "rd_vec<double>(rd_dbl)", "bool[]": "rd_vec<bool>(rd_bool)", "string[]": "rd_vec<string>(rd_str)",
  "int[][]": "rd_vec<vector<int>>([](){ return rd_vec<int>(rd_int); })", "float[][]": "rd_vec<vector<double>>([](){ return rd_vec<double>(rd_dbl); })",
  "string[][]": "rd_vec<vector<string>>([](){ return rd_vec<string>(rd_str); })" };
function cppHarness(sig: FunctionSignature) {
  const reads = sig.params.map((p, i) => `  ${i > 0 ? "expect(',');\n  " : ""}${CPP[p.type]} a${i} = ${CPP_READ[p.type].includes("(") ? CPP_READ[p.type] : CPP_READ[p.type] + "()"};`).join("\n");
  return `#include <bits/stdc++.h>
using namespace std;
#include "solution.cpp"
static string S; static size_t P = 0;
static void ws() { while (P < S.size() && isspace((unsigned char) S[P])) P++; }
static void expect(char c) { ws(); if (S[P] == c) P++; }
static double rd_num() { ws(); size_t st = P; while (P < S.size() && strchr("+-0123456789.eE", S[P])) P++; return strtod(S.substr(st, P - st).c_str(), nullptr); }
static int rd_int() { return (int) llround(rd_num()); }
static long long rd_ll() { ws(); size_t st = P; while (P < S.size() && strchr("+-0123456789", S[P])) P++; return stoll(S.substr(st, P - st)); }
static double rd_dbl() { return rd_num(); }
static bool rd_bool() { ws(); if (S.compare(P, 4, "true") == 0) { P += 4; return true; } P += 5; return false; }
static string rd_str() { ws(); string r; P++; while (S[P] != '"') { char c = S[P++]; if (c == '\\\\') { char e = S[P++]; if (e == 'n') r += '\\n'; else if (e == 't') r += '\\t';
  else if (e == 'u') { r += (char) stoi(S.substr(P, 4), nullptr, 16); P += 4; } else r += e; } else r += c; } P++; return r; }
template <class T, class F> static vector<T> rd_vec(F f) { vector<T> v; expect('['); ws(); if (S[P] == ']') { P++; return v; }
  while (true) { v.push_back(f()); ws(); if (S[P++] == ']') return v; } }
static string wr(int x) { return to_string(x); }
static string wr(long long x) { return to_string(x); }
static string wr(double x) { ostringstream o; o << setprecision(17) << x; return o.str(); }
static string wr(bool x) { return x ? "true" : "false"; }
static string wr(const string& s) { string r = "\\""; for (char c : s) { if (c == '"' || c == '\\\\') { r += '\\\\'; r += c; } else if ((unsigned char) c < 32) { char b[8]; snprintf(b, 8, "\\\\u%04x", c); r += b; } else r += c; } return r + "\\""; }
static string wr(vector<bool>::reference x) { return wr((bool) x); }
template <class T> static string wr(const vector<T>& v) { string r = "["; for (size_t i = 0; i < v.size(); i++) { if (i) r += ","; r += wr((T) v[i]); } return r + "]"; }
int main() {
  ios::sync_with_stdio(true);
  stringstream ss; ss << cin.rdbuf(); S = ss.str();
  expect('[');
${reads}
  Solution sol;
  auto r = sol.${sig.name}(${sig.params.map((_, i) => `a${i}`).join(", ")});
  cout.flush(); fflush(stdout);
  cout << "\\n" << "\\x01RESULT\\x01" << wr(r) << "\\n";
  return 0;
}
`;
}

const C_READ: Partial<Record<ValueType, string>> = { int: "(int) rd_num()", long: "rd_ll()", float: "rd_num()", bool: "rd_bool()", string: "rd_str()" };
function cHarness(sig: FunctionSignature) {
  const decls: string[] = [];
  const args: string[] = [];
  sig.params.forEach((p, i) => {
    if (i > 0) decls.push("  expect(',');");
    const el = C_ARRAY[p.type];
    if (el) {
      decls.push(`  int a${i}n = 0; ${el}* a${i} = malloc(sizeof(${el}) * 100000); expect('['); ws(); if (S[P] == ']') P++; else for (;;) { a${i}[a${i}n++] = (${el}) ${p.type === "bool[]" ? "rd_bool()" : p.type === "long[]" ? "rd_ll()" : "rd_num()"}; ws(); if (S[P++] == ']') break; }`);
      args.push(`a${i}`, `a${i}n`);
    } else { decls.push(`  ${C_SCALAR[p.type]} a${i} = ${C_READ[p.type]};`); args.push(`a${i}`); }
  });
  const rt = sig.returns;
  const el = C_ARRAY[rt];
  const call = el ? `  int rn = 0; ${el}* r = ${sig.name}(${[...args, "&rn"].join(", ")});\n  fflush(stdout); printf("\\n\\x01RESULT\\x01["); for (int i = 0; i < rn; i++) { if (i) printf(","); ${rt === "float[]" ? 'printf("%.17g", r[i]);' : rt === "bool[]" ? 'printf(r[i] ? "true" : "false");' : 'printf("%lld", (long long) r[i]);'} } printf("]\\n");`
    : `  ${cReturn(rt)} r = ${sig.name}(${args.join(", ")});\n  fflush(stdout); printf("\\n\\x01RESULT\\x01"); ${rt === "float" ? 'printf("%.17g", r);' : rt === "bool" ? 'printf(r ? "true" : "false");' : rt === "string" ? "wr_str(r);" : 'printf("%lld", (long long) r);'} printf("\\n");`;
  return `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include <ctype.h>
#include "solution.c"
static char S[1 << 22]; static size_t P = 0;
static void ws(void) { while (S[P] && isspace((unsigned char) S[P])) P++; }
static void expect(char c) { ws(); if (S[P] == c) P++; }
static double rd_num(void) { ws(); char* end; double v = strtod(S + P, &end); P = end - S; return v; }
static long long rd_ll(void) { ws(); char* end; long long v = strtoll(S + P, &end, 10); P = end - S; return v; }
static bool rd_bool(void) { ws(); if (strncmp(S + P, "true", 4) == 0) { P += 4; return true; } P += 5; return false; }
static char* rd_str(void) { ws(); P++; char* r = malloc(strlen(S + P) + 1); size_t n = 0; while (S[P] != '"') { char c = S[P++]; if (c == '\\\\') { char e = S[P++]; c = e == 'n' ? '\\n' : e == 't' ? '\\t' : e; } r[n++] = c; } r[n] = 0; P++; return r; }
static void wr_str(const char* s) { putchar('"'); for (; s && *s; s++) { if (*s == '"' || *s == '\\\\') putchar('\\\\'); putchar(*s); } putchar('"'); }
int main(void) {
  size_t n = fread(S, 1, sizeof(S) - 1, stdin); S[n] = 0;
  expect('[');
${decls.join("\n")}
${call}
  return 0;
}
`;
}

/** Per-language run limits for a question. */
export function limitsFor(q: CodingQuestion, language: Language) {
  const own = q.limits.perLanguage?.[language] ?? {};
  return { timeMs: own.timeMs ?? q.limits.timeMs, memoryMb: own.memoryMb ?? q.limits.memoryMb };
}
