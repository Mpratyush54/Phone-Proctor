/**
 * Math expressions typed by candidates (e.g. `2x^2 + 3x - sin(x)/2`), parsed without eval and compared
 * with the reference by sampling: equal (within a relative tolerance) at many deterministic points
 * means equivalent. Pure.
 */

type Node = { k: "num"; v: number } | { k: "var"; name: string } | { k: "op"; op: string; a: Node; b: Node }
  | { k: "neg"; a: Node } | { k: "fn"; name: string; a: Node };

const FUNCS: Record<string, (x: number) => number> = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan,
  sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, sqrt: Math.sqrt, abs: Math.abs, ln: Math.log, log: Math.log10, exp: Math.exp,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };
export const EXPRESSION_MAX = 500;

type Tok = { t: "num"; v: number } | { t: "id"; v: string } | { t: "op"; v: string };
function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  const s = src.replace(/−/g, "-").replace(/[×·⋅]/g, "*").replace(/÷/g, "/").replace(/π/g, "pi").replace(/\*\*/g, "^");
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    const num = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(s.slice(i));
    if (num) { out.push({ t: "num", v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[A-Za-z]+/.exec(s.slice(i));
    if (id) { out.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    if ("+-*/^()".includes(ch)) { out.push({ t: "op", v: ch }); i++; continue; }
    throw new Error(`unexpected "${ch}"`);
  }
  return out;
}

/** Split identifiers like `xy` or `2pix` into known names (functions, constants, variables). */
function splitIds(tokens: Tok[], variables: string[]): Tok[] {
  const known = [...Object.keys(FUNCS), ...Object.keys(CONSTS), ...variables].sort((a, b) => b.length - a.length);
  const out: Tok[] = [];
  for (const tok of tokens) {
    if (tok.t !== "id") { out.push(tok); continue; }
    let rest = tok.v;
    while (rest) {
      const name = known.find((k) => rest.startsWith(k));
      if (!name) throw new Error(`unknown name "${rest}"`);
      out.push({ t: "id", v: name });
      rest = rest.slice(name.length);
    }
  }
  return out;
}

export function parseExpression(src: string, variables: string[]): Node {
  if (src.length > EXPRESSION_MAX) throw new Error("expression too long");
  const toks = splitIds(tokenize(src), variables);
  let i = 0;
  const peek = () => toks[i];
  const isOp = (v: string) => peek()?.t === "op" && peek()!.v === v;
  // Implicit multiplication: a number, name or ")" followed by a number, name or "(".
  const startsAtom = () => { const t = peek(); return !!t && (t.t === "num" || t.t === "id" || (t.t === "op" && t.v === "(")); };
  function expr(): Node {
    let a = term();
    while (isOp("+") || isOp("-")) { const op = (toks[i++] as { v: string }).v; a = { k: "op", op, a, b: term() }; }
    return a;
  }
  function term(): Node {
    let a = unary();
    for (;;) {
      if (isOp("*") || isOp("/")) { const op = (toks[i++] as { v: string }).v; a = { k: "op", op, a, b: unary() }; }
      else if (startsAtom()) a = { k: "op", op: "*", a, b: power() };
      else return a;
    }
  }
  function unary(): Node {
    if (isOp("-")) { i++; return { k: "neg", a: unary() }; }
    if (isOp("+")) { i++; return unary(); }
    return power();
  }
  function power(): Node {
    const base = atom();
    if (isOp("^")) { i++; return { k: "op", op: "^", a: base, b: unary() }; }
    return base;
  }
  function atom(): Node {
    const t = toks[i++];
    if (!t) throw new Error("incomplete expression");
    if (t.t === "num") return { k: "num", v: t.v };
    if (t.t === "op" && t.v === "(") { const e = expr(); if (!isOp(")")) throw new Error("missing )"); i++; return e; }
    if (t.t === "id") {
      if (FUNCS[t.v]) {
        if (isOp("(")) { i++; const e = expr(); if (!isOp(")")) throw new Error("missing )"); i++; return { k: "fn", name: t.v, a: e }; }
        return { k: "fn", name: t.v, a: power() };
      }
      if (t.v in CONSTS) return { k: "num", v: CONSTS[t.v] };
      return { k: "var", name: t.v };
    }
    throw new Error(`unexpected "${t.v}"`);
  }
  const tree = expr();
  if (i !== toks.length) throw new Error("unexpected input after the expression");
  return tree;
}

export function evaluate(node: Node, env: Record<string, number>): number {
  switch (node.k) {
    case "num": return node.v;
    case "var": return env[node.name] ?? NaN;
    case "neg": return -evaluate(node.a, env);
    case "fn": return FUNCS[node.name](evaluate(node.a, env));
    case "op": {
      const a = evaluate(node.a, env), b = evaluate(node.b, env);
      return node.op === "+" ? a + b : node.op === "-" ? a - b : node.op === "*" ? a * b : node.op === "/" ? a / b : Math.pow(a, b);
    }
  }
}

/** Deterministic sample points (a fixed linear congruential sequence): the same verdict every time. */
function samplePoints(variables: string[], count: number) {
  let seed = 0x2f6b9d1;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  return Array.from({ length: count }, () => Object.fromEntries(variables.map((v) => [v, Math.round((next() * 6 - 2.5) * 1000) / 1000 || 0.37])));
}

/** True when the two expressions agree at the sample points (relative tolerance). */
export function equivalent(candidate: string, reference: string, variables: string[], tolerance = 1e-6): boolean {
  let a: Node, b: Node;
  try { a = parseExpression(candidate, variables); b = parseExpression(reference, variables); } catch { return false; }
  let compared = 0;
  for (const env of samplePoints(variables, 24)) {
    const want = evaluate(b, env), got = evaluate(a, env);
    if (!Number.isFinite(want)) continue;
    if (!Number.isFinite(got)) return false;
    if (Math.abs(got - want) > tolerance * Math.max(1, Math.abs(want))) return false;
    compared++;
  }
  return compared >= 6;
}

/** Why an expression cannot be parsed with these variables, or undefined. */
export function expressionIssue(src: string, variables: string[]): string | undefined {
  try { parseExpression(src, variables); return undefined; } catch (error) { return (error as Error).message; }
}
