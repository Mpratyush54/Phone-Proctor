/**
 * Code similarity (MOSS-style winnowing). Code is tokenised with identifiers and literals
 * abstracted (renaming variables does not hide copying), hashed as k-grams, and winnowed: the
 * minimum hash in every window of w k-grams is a fingerprint. Two submissions' similarity is the
 * share of fingerprints they have in common; starter code fingerprints are ignored. The result is a
 * reason for a person to look, never a verdict. Pure.
 */

const KEYWORDS = new Set(("if else for while do return break continue switch case default class struct public private protected static void int long " +
  "double float char bool boolean string String new delete try catch finally throw throws import from def lambda in not and or is None True False " +
  "null true false function var let const this self auto vector map set list dict include using namespace template typename final interface extends implements " +
  "select from where group by order having join on as insert update into values set create table").split(" "));

export function tokenize(code: string): string[] {
  const out: string[] = [];
  const src = code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ").replace(/#[^\n]*/g, (m) => m.startsWith("#include") ? " " : " ").replace(/--[^\n]*/g, " ");
  const re = /[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|==|!=|<=|>=|&&|\|\||\+\+|--|->|::|[{}()[\];,.<>+\-*/%=!&|^~?:]/g;
  for (const m of src.matchAll(re)) {
    const t = m[0];
    if (/^[A-Za-z_]/.test(t)) out.push(KEYWORDS.has(t) ? t : "V");
    else if (/^\d/.test(t)) out.push("N");
    else if (/^["']/.test(t)) out.push("S");
    else out.push(t);
  }
  return out;
}

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Winnowed fingerprints of code (k-gram size k, window w). */
export function fingerprints(code: string, k = 5, w = 4): Set<number> {
  const tokens = tokenize(code);
  const grams: number[] = [];
  for (let i = 0; i + k <= tokens.length; i++) grams.push(hash(tokens.slice(i, i + k).join(" ")));
  const out = new Set<number>();
  if (grams.length && grams.length < w) { out.add(Math.min(...grams)); return out; }
  for (let i = 0; i + w <= grams.length; i++) out.add(Math.min(...grams.slice(i, i + w)));
  return out;
}

/** Share of fingerprints in common, relative to the smaller submission (0 to 1). */
export function similarity(a: Set<number>, b: Set<number>, ignore: Set<number> = new Set()): { score: number; shared: number } {
  const fa = [...a].filter((x) => !ignore.has(x)), fb = new Set([...b].filter((x) => !ignore.has(x)));
  if (!fa.length || !fb.size) return { score: 0, shared: 0 };
  const shared = fa.filter((x) => fb.has(x)).length;
  return { score: shared / Math.min(fa.length, fb.size), shared };
}

export type SimilarityPair = { a: string; b: string; score: number; shared: number };
/**
 * Pairs of submissions whose similarity is at least `threshold`, with at least `minShared` shared
 * fingerprints (tiny programs are all alike). `starter` fingerprints are ignored.
 */
export function similarPairs(subs: { id: string; code: string }[], starter = "", threshold = 0.8, minShared = 8): SimilarityPair[] {
  const ignore = fingerprints(starter);
  const prints = subs.map((s) => ({ id: s.id, f: fingerprints(s.code) }));
  const out: SimilarityPair[] = [];
  for (let i = 0; i < prints.length; i++) for (let j = i + 1; j < prints.length; j++) {
    const { score, shared } = similarity(prints[i].f, prints[j].f, ignore);
    if (score >= threshold && shared >= minShared) out.push({ a: prints[i].id, b: prints[j].id, score: Math.round(score * 100) / 100, shared });
  }
  return out.sort((x, y) => y.score - x.score);
}
