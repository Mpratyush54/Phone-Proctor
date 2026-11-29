/**
 * Text helpers shared by validation, scoring and rendering: answer normalisation, the sanitised
 * LaTeX subset (KaTeX-compatible) and a small LaTeX-to-MathML renderer for that subset. Pure.
 */

/** Normalised comparison form: Unicode NFKC, case-folded, whitespace collapsed, surrounding punctuation dropped. */
export function normaliseText(value: string, caseSensitive = false): string {
  let out = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  out = out.replace(/^[\s"'`.,;:!?()[\]{}]+|[\s"'`.,;:!?()[\]{}]+$/g, "");
  return caseSensitive ? out : out.toLocaleLowerCase("en-US");
}

/** Parse a candidate's number: optional sign, decimals, exponent, thousands separators "1,234.5" allowed. */
export function parseNumber(value: string): number | undefined {
  const text = value.trim().replace(/(?<=\d),(?=\d{3}\b)/g, "").replace(/−/g, "-");
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

export const wordCount = (text: string) => (text.trim().match(/\S+/g) ?? []).length;

// ---------------------------------------------------------------- LaTeX subset

const GREEK = ["alpha", "beta", "gamma", "delta", "epsilon", "varepsilon", "zeta", "eta", "theta", "vartheta", "iota", "kappa", "lambda", "mu", "nu",
  "xi", "pi", "varpi", "rho", "sigma", "tau", "upsilon", "phi", "varphi", "chi", "psi", "omega", "Gamma", "Delta", "Theta", "Lambda", "Xi", "Pi",
  "Sigma", "Upsilon", "Phi", "Psi", "Omega"];
const GREEK_CHARS = "αβγδεεζηθϑικλμνξπϖρστυφϕχψωΓΔΘΛΞΠΣΥΦΨΩ";
const SYMBOLS: Record<string, string> = {
  cdot: "⋅", times: "×", div: "÷", pm: "±", mp: "∓", le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡", sim: "∼",
  propto: "∝", infty: "∞", partial: "∂", nabla: "∇", to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒", Leftarrow: "⇐",
  Leftrightarrow: "⇔", leftrightarrow: "↔", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃", cup: "∪", cap: "∩", forall: "∀",
  exists: "∃", emptyset: "∅", ldots: "…", cdots: "⋯", dots: "…", angle: "∠", circ: "∘", degree: "°", perp: "⊥", parallel: "∥", neg: "¬",
  land: "∧", lor: "∨", mid: "∣", ell: "ℓ", hbar: "ℏ", prime: "′",
};
const LARGE: Record<string, string> = { sum: "∑", prod: "∏", int: "∫", oint: "∮", iint: "∬" };
const FUNCTIONS = ["sin", "cos", "tan", "sec", "csc", "cot", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "log", "ln", "exp", "lim",
  "min", "max", "det", "gcd", "mod", "deg"];
const STRUCTURE = ["frac", "dfrac", "tfrac", "sqrt", "binom", "overline", "underline", "hat", "vec", "bar", "dot", "mathbb", "mathrm", "mathbf",
  "mathit", "text", "left", "right", "begin", "end", "quad", "qquad", "operatorname", "limits"];
const ENVIRONMENTS = ["matrix", "pmatrix", "bmatrix", "vmatrix", "cases", "aligned", "array"];
/** Every command the subset allows (anything else, e.g. \href, \url, \html…, \def, \input, is refused). */
export const LATEX_COMMANDS: ReadonlySet<string> = new Set([...GREEK, ...Object.keys(SYMBOLS), ...Object.keys(LARGE), ...FUNCTIONS, ...STRUCTURE]);
const ESCAPES = new Set(["\\", "{", "}", "%", "$", "&", "#", "_", ",", ";", "!", ":", " ", "|"]);

/** Why a LaTeX fragment is outside the allowed subset, or undefined when it is fine. */
export function latexIssue(latex: string): string | undefined {
  if (latex.length > 2000) return "is longer than 2000 characters";
  let depth = 0;
  for (let i = 0; i < latex.length; i++) {
    const ch = latex[i];
    if (ch === "\\") {
      const next = latex[i + 1];
      if (next === undefined) return "ends with a backslash";
      if (!/[A-Za-z]/.test(next)) { if (!ESCAPES.has(next)) return `uses \\${next}`; i++; continue; }
      let j = i + 1;
      while (j < latex.length && /[A-Za-z]/.test(latex[j])) j++;
      const name = latex.slice(i + 1, j);
      if (!LATEX_COMMANDS.has(name)) return `uses \\${name}, which is not allowed`;
      if (name === "begin" || name === "end") {
        const env = /^\{([a-z*]+)\}/.exec(latex.slice(j));
        if (!env || !ENVIRONMENTS.includes(env[1])) return `uses an environment that is not allowed`;
      }
      i = j - 1;
    } else if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth < 0) return "has an unmatched }"; }
  }
  return depth === 0 ? undefined : "has an unmatched {";
}

export type TextPart = { text: string } | { math: string; display: boolean };
/** Split text into plain runs and \( inline \) or \[ display \] math. */
export function splitMath(text: string): TextPart[] {
  const parts: TextPart[] = [];
  const re = /\\\((.+?)\\\)|\\\[(.+?)\\\]/gs;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) parts.push({ text: text.slice(last, m.index) });
    parts.push(m[1] !== undefined ? { math: m[1], display: false } : { math: m[2], display: true });
    last = m.index! + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
/** The first LaTeX problem in a text with math, or undefined. */
export function textMathIssue(text: string): string | undefined {
  for (const part of splitMath(text)) if ("math" in part) { const issue = latexIssue(part.math); if (issue) return `Math ${issue}.`; }
  return undefined;
}

// ---------------------------------------------------------------- LaTeX -> MathML (the subset)

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Render a LaTeX fragment of the allowed subset as MathML. Unknown input is shown as escaped text. */
export function latexToMathML(latex: string, display = false): string {
  if (latexIssue(latex)) return `<math><mtext>${esc(latex)}</mtext></math>`;
  const p = { s: latex, i: 0 };
  let body: string;
  try { body = parseRow(p, ""); } catch { body = `<mtext>${esc(latex)}</mtext>`; }
  return `<math${display ? ' display="block"' : ""}><mrow>${body}</mrow></math>`;
}

type P = { s: string; i: number };
function skipSpace(p: P) { while (p.i < p.s.length && /\s/.test(p.s[p.i])) p.i++; }
function readCommand(p: P) { let j = p.i + 1; while (j < p.s.length && /[A-Za-z]/.test(p.s[j])) j++; const name = p.s.slice(p.i + 1, j); p.i = j; return name; }
function readGroupRaw(p: P): string {
  skipSpace(p);
  if (p.s[p.i] !== "{") { const ch = p.s[p.i++] ?? ""; return ch; }
  let depth = 0; const start = p.i;
  for (; p.i < p.s.length; p.i++) { if (p.s[p.i] === "{") depth++; else if (p.s[p.i] === "}" && --depth === 0) { p.i++; break; } }
  return p.s.slice(start + 1, p.i - 1);
}
const sub = (s: string) => parseRow({ s, i: 0 }, "");
function parseAtom(p: P): string {
  skipSpace(p);
  const ch = p.s[p.i];
  if (ch === undefined) return "";
  if (ch === "{") return `<mrow>${sub(readGroupRaw(p))}</mrow>`;
  if (ch === "\\") {
    const next = p.s[p.i + 1];
    if (!/[A-Za-z]/.test(next ?? "")) { p.i += 2; return next === "\\" ? "<mspace linebreak=\"newline\"/>" : [",", ";", ":", "!", " "].includes(next) ? "<mspace width=\"0.2em\"/>" : `<mo>${esc(next)}</mo>`; }
    const name = readCommand(p);
    const gi = GREEK.indexOf(name);
    if (gi >= 0) return `<mi>${GREEK_CHARS[gi]}</mi>`;
    if (SYMBOLS[name]) return `<mo>${SYMBOLS[name]}</mo>`;
    if (LARGE[name]) return `<mo largeop="true">${LARGE[name]}</mo>`;
    if (FUNCTIONS.includes(name)) return `<mi>${name}</mi>`;
    switch (name) {
      case "frac": case "dfrac": case "tfrac": return `<mfrac><mrow>${sub(readGroupRaw(p))}</mrow><mrow>${sub(readGroupRaw(p))}</mrow></mfrac>`;
      case "binom": return `<mrow><mo>(</mo><mfrac linethickness="0"><mrow>${sub(readGroupRaw(p))}</mrow><mrow>${sub(readGroupRaw(p))}</mrow></mfrac><mo>)</mo></mrow>`;
      case "sqrt": {
        skipSpace(p);
        if (p.s[p.i] === "[") { const end = p.s.indexOf("]", p.i); const n = p.s.slice(p.i + 1, end); p.i = end + 1; return `<mroot><mrow>${sub(readGroupRaw(p))}</mrow><mrow>${sub(n)}</mrow></mroot>`; }
        return `<msqrt>${sub(readGroupRaw(p))}</msqrt>`;
      }
      case "overline": case "bar": return `<mover><mrow>${sub(readGroupRaw(p))}</mrow><mo>¯</mo></mover>`;
      case "underline": return `<munder><mrow>${sub(readGroupRaw(p))}</mrow><mo>_</mo></munder>`;
      case "hat": return `<mover><mrow>${sub(readGroupRaw(p))}</mrow><mo>^</mo></mover>`;
      case "vec": return `<mover><mrow>${sub(readGroupRaw(p))}</mrow><mo>→</mo></mover>`;
      case "dot": return `<mover><mrow>${sub(readGroupRaw(p))}</mrow><mo>˙</mo></mover>`;
      case "mathbb": { const t = readGroupRaw(p); return `<mi mathvariant="double-struck">${esc(t)}</mi>`; }
      case "mathbf": return `<mrow mathvariant="bold">${sub(readGroupRaw(p))}</mrow>`;
      case "mathrm": case "operatorname": return `<mi mathvariant="normal">${esc(readGroupRaw(p))}</mi>`;
      case "mathit": return `<mi>${esc(readGroupRaw(p))}</mi>`;
      case "text": return `<mtext>${esc(readGroupRaw(p))}</mtext>`;
      case "quad": return `<mspace width="1em"/>`;
      case "qquad": return `<mspace width="2em"/>`;
      case "limits": return "";
      case "left": case "right": { skipSpace(p); let d = p.s[p.i++] ?? ""; if (d === "\\") { d = p.s[p.i++] ?? ""; } return d === "." ? "" : `<mo>${esc(d)}</mo>`; }
      case "begin": {
        const env = readGroupRaw(p);
        if (env === "array") readGroupRaw(p);
        const end = p.s.indexOf(`\\end{${env}}`, p.i);
        const inner = p.s.slice(p.i, end < 0 ? p.s.length : end);
        p.i = end < 0 ? p.s.length : end + `\\end{${env}}`.length;
        const rows = inner.split(/\\\\/).map((row) => `<mtr>${row.split("&").map((cell) => `<mtd>${sub(cell)}</mtd>`).join("")}</mtr>`).join("");
        const table = `<mtable>${rows}</mtable>`;
        const fence: Record<string, [string, string]> = { pmatrix: ["(", ")"], bmatrix: ["[", "]"], vmatrix: ["|", "|"], cases: ["{", ""] };
        const f = fence[env];
        return f ? `<mrow><mo>${esc(f[0])}</mo>${table}${f[1] ? `<mo>${esc(f[1])}</mo>` : ""}</mrow>` : table;
      }
      default: return `<mtext>${esc(name)}</mtext>`;
    }
  }
  p.i++;
  if (/[0-9.]/.test(ch)) { let n = ch; while (p.i < p.s.length && /[0-9.]/.test(p.s[p.i])) n += p.s[p.i++]; return `<mn>${esc(n)}</mn>`; }
  if (/[A-Za-z]/.test(ch)) return `<mi>${esc(ch)}</mi>`;
  if (ch === "}") return "";
  return `<mo>${esc(ch)}</mo>`;
}
function parseRow(p: P, stop: string): string {
  let out = "";
  while (p.i < p.s.length) {
    skipSpace(p);
    if (p.i >= p.s.length || (stop && p.s[p.i] === stop)) break;
    let base = parseAtom(p);
    skipSpace(p);
    let lower: string | undefined, upper: string | undefined;
    for (let k = 0; k < 2; k++) {
      if (p.s[p.i] === "_") { p.i++; lower = parseAtom(p); skipSpace(p); }
      else if (p.s[p.i] === "^") { p.i++; upper = parseAtom(p); skipSpace(p); }
    }
    if (lower !== undefined && upper !== undefined) base = `<msubsup><mrow>${base}</mrow><mrow>${lower}</mrow><mrow>${upper}</mrow></msubsup>`;
    else if (lower !== undefined) base = `<msub><mrow>${base}</mrow><mrow>${lower}</mrow></msub>`;
    else if (upper !== undefined) base = `<msup><mrow>${base}</mrow><mrow>${upper}</mrow></msup>`;
    out += base;
  }
  return out;
}
