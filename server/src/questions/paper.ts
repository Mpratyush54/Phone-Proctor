/**
 * Papers as the server delivers and scores them: flattening (sections, passages, leaves), the
 * per-candidate plan (pools, question order, option order), semantic validation, the candidate's
 * view of a question (no keys, hidden tests or marking data), answer parsing and auto-scoring.
 * Pure: randomness comes from a keyed hash the caller supplies (the server: HMAC with its secret
 * over the attempt id), so every decision is deterministic per attempt and differs between attempts.
 */
import {
  COMPONENT_TYPES, DESIGN_SECTIONS, LANGUAGES, LIMITS, SQL_DIALECTS, autoScored, isV2, manualMax, questionMax, round2,
  type Block, type CodingQuestion, type DesignAnswer, type Language, type LeafQuestion, type Paper, type PassageQuestion,
  type Question, type Section, type ValueType,
} from "./model.js";
import { latexIssue, normaliseText, parseNumber, textMathIssue, wordCount } from "./text.js";
import { equivalent, expressionIssue } from "./expression.js";
import { compareOutput } from "./harness.js";

/** A keyed hash: same label, same key, for one attempt. Hex or any string that sorts uniformly. */
export type Keyer = (label: string) => string;

export type Leaf = { index: number; question: LeafQuestion; section: number; unit: number; passage?: PassageQuestion };
export type FlatSection = Omit<Section, "questions"> & { units: number[][] };
export type Flat = { leaves: Leaf[]; sections: FlatSection[]; v2: boolean };

const flatCache = new WeakMap<object, Flat>();
/** Leaves in paper order; legacy papers are one section whose leaf index is the question index. */
export function flatten(paper: Paper): Flat {
  const cached = flatCache.get(paper);
  if (cached) return cached;
  const v2 = isV2(paper);
  const sections: Section[] = v2 ? paper.sections : [{ id: "main", title: "", shuffleQuestions: true, shuffleOptions: true, questions: paper.questions }];
  const leaves: Leaf[] = [];
  const flat: FlatSection[] = sections.map((section, s) => {
    const { questions, ...rest } = section;
    const units = questions.map((q, unit) => {
      if (q.type === "passage") return q.questions.map((sub) => { leaves.push({ index: leaves.length, question: sub, section: s, unit, passage: q }); return leaves.length - 1; });
      leaves.push({ index: leaves.length, question: q, section: s, unit });
      return [leaves.length - 1];
    });
    return { ...rest, units };
  });
  const result = { leaves, sections: flat, v2 };
  flatCache.set(paper, result);
  return result;
}

export const sortByKey = <T>(items: T[], key: (item: T) => string) =>
  items.map((item) => ({ item, k: key(item) })).sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : 0).map(({ item }) => item);
export const permutation = (key: Keyer, label: string, n: number) => sortByKey(Array.from({ length: n }, (_, i) => i), (i) => key(`${label}:${i}`));

export type Plan = { order: number[]; layout: { start: number; count: number }[] };
/** One candidate's questions (pools picked) and order, section by section. */
export function planAttempt(paper: Paper, key: Keyer): Plan {
  const flat = flatten(paper);
  const order: number[] = [];
  const layout: Plan["layout"] = [];
  flat.sections.forEach((section, s) => {
    let units = section.units.map((leaves, u) => ({ leaves, u }));
    if (section.pick !== undefined && section.pick < units.length) {
      const chosen = new Set(sortByKey(units, (x) => key(`pool:${s}:${x.u}`)).slice(0, section.pick).map((x) => x.u));
      units = units.filter((x) => chosen.has(x.u));
    }
    if (section.shuffleQuestions !== false) units = sortByKey(units, (x) => key(`order:${s}:${x.u}`));
    const start = order.length;
    for (const { leaves, u } of units) {
      const passage = flat.leaves[leaves[0]]?.passage;
      order.push(...(passage?.shuffleQuestions ? sortByKey(leaves, (l) => key(`passage:${s}:${u}:${l}`)) : leaves));
    }
    layout.push({ start, count: order.length - start });
  });
  return { order, layout };
}

// ---------------------------------------------------------------- per-candidate ids

export const optionId = (key: Keyer, leaf: number, kind: string, index: number) => key(`id:${kind}:${leaf}:${index}`).slice(0, 24);
function shuffleOptionsFor(flat: Flat, leaf: Leaf) {
  const q = leaf.question;
  if (q.type === "mcq" && q.shuffleOptions === false) return false;
  return flat.sections[leaf.section]?.shuffleOptions !== false;
}
const listOf = (key: Keyer, leaf: number, kind: string, texts: string[], shuffle: boolean) =>
  (shuffle ? permutation(key, `perm:${kind}:${leaf}`, texts.length) : texts.map((_, i) => i)).map((i) => ({ id: optionId(key, leaf, kind, i), text: texts[i], index: i }));

// ---------------------------------------------------------------- candidate view

export type ViewContext = { key: Keyer; flat: Flat; stored?: string; images?: number };

const mcqOf = (q: LeafQuestion) => q.type === "mcq" ? q : q.type === "math" && q.mode === "mcq" ? { options: q.options ?? [], multiple: !!q.multiple } : undefined;

/** The question as the candidate sees it: no correct answers, hidden tests, expected queries, rubrics or criteria. */
export function viewQuestion(leaf: Leaf, ctx: ViewContext): Record<string, unknown> {
  const q = leaf.question;
  const base: Record<string, unknown> = { type: q.type, prompt: q.prompt, points: questionMax(q) };
  if (q.content?.length) base.content = q.content;
  if (leaf.passage) base.passage = { id: leaf.passage.id, ...(leaf.passage.title ? { title: leaf.passage.title } : {}), content: leaf.passage.content };
  const shuffle = shuffleOptionsFor(ctx.flat, leaf);
  const mcq = mcqOf(q);
  if (mcq) { base.multiple = mcq.multiple; base.options = listOf(ctx.key, leaf.index, "opt", mcq.options, shuffle).map(({ id, text }) => ({ id, text })); }
  switch (q.type) {
    case "numeric": if (q.unit) base.unit = q.unit; break;
    case "short_text": base.maxLength = q.maxLength ?? LIMITS.shortText; break;
    case "long_text": if (q.wordLimit) base.wordLimit = q.wordLimit; break;
    case "math":
      base.mode = q.mode;
      if (q.mode === "expression") base.variables = q.variables ?? [];
      if (q.mode === "numeric" && q.unit) base.unit = q.unit;
      break;
    case "coding": {
      base.mode = q.mode; base.languages = q.languages; base.limits = { timeMs: q.limits.timeMs, memoryMb: q.limits.memoryMb, ...(q.limits.perLanguage ? { perLanguage: q.limits.perLanguage } : {}) };
      if (q.mode === "project") {
        // Starter files only: the hidden test files of a project never leave the server.
        base.project = Object.fromEntries(Object.entries(q.project ?? {}).map(([lang, p]) => [lang, { entry: p!.entry,
          files: p!.files.filter((f) => !isHiddenProjectFile(f.path)).map((f) => ({ path: f.path, content: f.content, ...(f.readOnly ? { readOnly: true } : {}) })) }]));
      } else base.starter = q.starter ?? {};
      if (q.function) base.function = q.function;
      if (q.constraints) base.constraints = q.constraints;
      if (q.complexity) base.complexity = q.complexity;
      if (q.examples?.length) base.examples = q.examples;
      base.samples = q.samples.map((t) => ({ id: t.id, input: t.input, output: t.output }));
      base.terminal = q.terminal !== false;
      break;
    }
    case "sql":
      base.dialect = q.dialect; base.task = q.task; base.schema = q.schema; base.seed = q.seed; base.terminal = q.terminal !== false;
      break;
    case "match":
      base.left = listOf(ctx.key, leaf.index, "left", q.left, shuffle).map(({ id, text }) => ({ id, text }));
      base.right = listOf(ctx.key, leaf.index, "right", q.right, true).map(({ id, text }) => ({ id, text }));
      break;
    case "ordering": base.items = listOf(ctx.key, leaf.index, "item", q.items, true).map(({ id, text }) => ({ id, text })); break;
    case "fill_blanks": base.segments = blankSegments(q.text); break;
    case "handwritten": base.maxImages = q.maxImages ?? 4; base.images = ctx.images ?? ((parseStored(ctx.stored)?.images as unknown[] | undefined)?.length ?? 0); break;
    case "system_design":
      if (q.requirements?.length) base.requirements = q.requirements;
      base.componentTypes = [...COMPONENT_TYPES]; base.sections = [...DESIGN_SECTIONS]; base.estimates = !!q.estimates;
      break;
  }
  base.answer = viewAnswer(leaf, ctx.stored, ctx.key);
  return base;
}

/** Hidden test files of a project: anything under tests/ or named *_test / *Test. They are marking data. */
export const isHiddenProjectFile = (path: string) => /^tests?\//.test(path) || /(^|\/)(test_[^/]*|[^/]*_test\.[a-z]+|[^/]*Test\.java|[^/]*\.test\.js)$/.test(path);

export function blankSegments(text: string): (string | { blank: number })[] {
  const out: (string | { blank: number })[] = [];
  let last = 0;
  for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) {
    if (m.index! > last) out.push(text.slice(last, m.index));
    out.push({ blank: Number(m[1]) - 1 });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const parseStored = (stored: string | undefined) => { try { return stored === undefined ? undefined : JSON.parse(stored); } catch { return undefined; } };

/** A stored answer in the candidate's form (option ids instead of indexes). */
export function viewAnswer(leaf: Leaf, stored: string | undefined, key: Keyer): unknown {
  const q = leaf.question;
  if (stored === undefined) return null;
  const v = parseStored(stored);
  if (!v) return null;
  if (mcqOf(q)) return { selected: (v.selected as number[]).map((i) => optionId(key, leaf.index, "opt", i)) };
  if (q.type === "match") return { pairs: Object.fromEntries(Object.entries(v.pairs as Record<string, number>).map(([l, r]) => [optionId(key, leaf.index, "left", Number(l)), optionId(key, leaf.index, "right", r)])) };
  if (q.type === "ordering") return { order: (v.order as number[]).map((i) => optionId(key, leaf.index, "item", i)) };
  if (q.type === "handwritten") return { images: (v.images as string[]).length };
  return v;
}

// ---------------------------------------------------------------- answers

export class AnswerError extends Error {}
const str = (value: unknown, max: number, what: string) => {
  if (typeof value !== "string") throw new AnswerError(`${what} must be text.`);
  if (value.length > max) throw new AnswerError(`${what} is too long (at most ${max.toLocaleString("en-US")} characters).`);
  return value;
};
const obj = (value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AnswerError("Invalid answer.");
  return value as Record<string, unknown>;
};
const only = (value: Record<string, unknown>, keys: string[]) => { for (const k of Object.keys(value)) if (!keys.includes(k)) throw new AnswerError(`Unexpected answer field ${k}.`); };
const idIndex = (key: Keyer, leaf: number, kind: string, n: number, id: unknown) => {
  for (let i = 0; i < n; i++) if (optionId(key, leaf, kind, i) === id) return i;
  throw new AnswerError("Invalid answer.");
};
const canonical = (value: unknown) => JSON.stringify(value);

/**
 * Validate a candidate's answer (candidate form, see answer.schema.json) and return its stored form,
 * or undefined to clear the answer. Throws AnswerError with a candidate-readable message.
 */
export function parseAnswer(leaf: Leaf, value: unknown, key: Keyer): string | undefined {
  const q = leaf.question;
  if (value === null || value === "") return undefined;
  const v = obj(value);
  const mcq = mcqOf(q);
  if (mcq) {
    only(v, ["selected"]);
    if (!Array.isArray(v.selected)) throw new AnswerError("Invalid answer.");
    const picked = [...new Set(v.selected.map((id) => idIndex(key, leaf.index, "opt", mcq.options.length, id)))].sort((a, b) => a - b);
    if (!picked.length) return undefined;
    if (!mcq.multiple && picked.length > 1) throw new AnswerError("Choose one answer.");
    return canonical({ selected: picked });
  }
  switch (q.type) {
    case "numeric": case "math": {
      if (q.type === "math" && q.mode === "expression") {
        only(v, ["expression"]);
        const e = str(v.expression, 500, "The expression").trim();
        return e ? canonical({ expression: e }) : undefined;
      }
      if (q.type === "math" && q.mode === "manual") {
        only(v, ["text"]);
        const t = str(v.text, LIMITS.longText, "The answer");
        return t.trim() ? canonical({ text: t }) : undefined;
      }
      only(v, ["value"]);
      const n = str(v.value, 100, "The number").trim();
      return n ? canonical({ value: n }) : undefined;
    }
    case "short_text": {
      only(v, ["text"]);
      const t = str(v.text, q.maxLength ?? LIMITS.shortText, "The answer");
      return t.trim() ? canonical({ text: t }) : undefined;
    }
    case "long_text": {
      only(v, ["text"]);
      const t = str(v.text, LIMITS.longText, "The answer");
      if (q.wordLimit && wordCount(t) > q.wordLimit) throw new AnswerError(`Keep the answer within ${q.wordLimit} words.`);
      return t.trim() ? canonical({ text: t }) : undefined;
    }
    case "coding": {
      const language = v.language;
      if (typeof language !== "string" || !q.languages.includes(language as Language)) throw new AnswerError("Choose one of the question's languages.");
      if (q.mode === "project") {
        only(v, ["language", "files"]);
        if (!Array.isArray(v.files) || v.files.length > LIMITS.files) throw new AnswerError("Invalid project files.");
        const starter = q.project?.[language as Language];
        let total = 0;
        const files = v.files.map((f) => {
          const file = obj(f); only(file, ["path", "content"]);
          const path = str(file.path, 200, "A file name");
          if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(path) || path.includes("..") || isHiddenProjectFile(path)) throw new AnswerError(`The file name ${path} is not allowed.`);
          const content = str(file.content, LIMITS.fileBytes, `File ${path}`);
          total += content.length;
          if (starter?.files.some((s) => s.path === path && s.readOnly && s.content !== content)) throw new AnswerError(`${path} is read-only.`);
          return { path, content };
        });
        if (total > LIMITS.projectBytes) throw new AnswerError("The project is too large.");
        if (new Set(files.map((f) => f.path)).size !== files.length) throw new AnswerError("Two files have the same name.");
        return files.length ? canonical({ language, files: files.sort((a, b) => a.path.localeCompare(b.path)) }) : undefined;
      }
      only(v, ["language", "code"]);
      const code = str(v.code, LIMITS.code, "The code");
      return code.trim() ? canonical({ language, code }) : undefined;
    }
    case "sql": {
      only(v, ["sql"]);
      const sql = str(v.sql, 20_000, "The query");
      return sql.trim() ? canonical({ sql }) : undefined;
    }
    case "match": {
      only(v, ["pairs"]);
      const pairs = obj(v.pairs);
      const out: Record<string, number> = {};
      const used = new Set<number>();
      for (const [l, r] of Object.entries(pairs)) {
        const li = idIndex(key, leaf.index, "left", q.left.length, l);
        const ri = idIndex(key, leaf.index, "right", q.right.length, r);
        if (used.has(ri)) throw new AnswerError("Each item on the right can be matched once.");
        used.add(ri); out[li] = ri;
      }
      return Object.keys(out).length ? canonical({ pairs: Object.fromEntries(Object.entries(out).sort(([a], [b]) => Number(a) - Number(b))) }) : undefined;
    }
    case "ordering": {
      only(v, ["order"]);
      if (!Array.isArray(v.order) || v.order.length !== q.items.length) throw new AnswerError("Put every item in order.");
      const order = v.order.map((id) => idIndex(key, leaf.index, "item", q.items.length, id));
      if (new Set(order).size !== order.length) throw new AnswerError("Each item appears once.");
      return canonical({ order });
    }
    case "fill_blanks": {
      only(v, ["blanks"]);
      if (!Array.isArray(v.blanks) || v.blanks.length !== q.blanks.length) throw new AnswerError("Invalid answer.");
      const blanks = v.blanks.map((b) => str(b, 200, "A blank"));
      return blanks.some((b) => b.trim()) ? canonical({ blanks }) : undefined;
    }
    case "system_design": return parseDesign(v);
    case "handwritten": throw new AnswerError("Photograph your answer sheet with your paired phone.");
    default: throw new AnswerError("Invalid answer.");
  }
}

function parseDesign(v: Record<string, unknown>): string | undefined {
  only(v, ["diagram", "sections", "estimates"]);
  const diagram = obj(v.diagram ?? { nodes: [], edges: [] }); only(diagram, ["nodes", "edges"]);
  const nodes = Array.isArray(diagram.nodes) ? diagram.nodes : [];
  const edges = Array.isArray(diagram.edges) ? diagram.edges : [];
  if (nodes.length > LIMITS.nodes || edges.length > LIMITS.edges) throw new AnswerError("The diagram is too large.");
  const outNodes = nodes.map((n) => {
    const node = obj(n); only(node, ["id", "type", "label", "x", "y"]);
    const id = str(node.id, 40, "A component id");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw new AnswerError("Invalid component id.");
    if (!COMPONENT_TYPES.includes(node.type as never)) throw new AnswerError("Invalid component type.");
    const coord = (c: unknown) => c === undefined ? undefined : typeof c === "number" && Number.isFinite(c) && c >= 0 && c <= 5000 ? Math.round(c) : (() => { throw new AnswerError("Invalid position."); })();
    const x = coord(node.x), y = coord(node.y);
    return { id, type: node.type, label: str(node.label, 80, "A component label"), ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}) };
  });
  const ids = new Set(outNodes.map((n) => n.id));
  if (ids.size !== outNodes.length) throw new AnswerError("Two components have the same id.");
  const outEdges = edges.map((e) => {
    const edge = obj(e); only(edge, ["from", "to", "label", "protocol"]);
    if (!ids.has(edge.from as string) || !ids.has(edge.to as string)) throw new AnswerError("An arrow points to a missing component.");
    return { from: edge.from as string, to: edge.to as string, ...(edge.label !== undefined ? { label: str(edge.label, 80, "An arrow label") } : {}),
      ...(edge.protocol !== undefined ? { protocol: str(edge.protocol, 40, "A protocol") } : {}) };
  });
  const sections = obj(v.sections ?? {});
  const outSections: Record<string, string> = {};
  for (const [k, text] of Object.entries(sections)) {
    if (!DESIGN_SECTIONS.includes(k as never)) throw new AnswerError(`Unknown section ${k}.`);
    const t = str(text, 10_000, "A section");
    if (t.trim()) outSections[k] = t;
  }
  const estimates = v.estimates === undefined ? undefined : str(v.estimates, 5_000, "The estimates");
  const answer: DesignAnswer = { diagram: { nodes: outNodes as DesignAnswer["diagram"]["nodes"], edges: outEdges }, sections: outSections, ...(estimates?.trim() ? { estimates } : {}) };
  if (!outNodes.length && !Object.keys(outSections).length && !answer.estimates) return undefined;
  return canonical(answer);
}

/** Whether a stored answer counts as answered (for "completed" counts). */
export const answered = (stored: string | undefined) => stored !== undefined && stored !== "";

// ---------------------------------------------------------------- scoring

/** Hidden-test (coding) or hidden-variant (sql) grading stored after submission. */
export type Grading = { at: number; points: number; max: number; tests: { id: string; passed: boolean; points: number; status: string; timeMs?: number }[]; error?: string };

/**
 * Auto-scored marks for one leaf, or null when the leaf is not auto-scored (or its tests have not
 * run). `negative`: marks deducted for a wrong answer (0 for none).
 */
export function scoreLeaf(q: LeafQuestion, stored: string | undefined, negative: number, grading?: Grading): number | null {
  if (!autoScored(q)) return null;
  const max = questionMax(q);
  if (q.type === "coding" || q.type === "sql") {
    if (stored === undefined) return 0;
    return grading ? round2(grading.points) : null;
  }
  if (q.type === "choice") return stored !== undefined && stored === String(q.correct) ? max : 0;
  if (stored === undefined) return 0;
  const v = parseStored(stored);
  if (!v) return 0;
  const wrong = () => negative > 0 ? -negative : 0;
  const mcq = q.type === "mcq" ? q : q.type === "math" && q.mode === "mcq" ? { correct: q.correct ?? [], multiple: !!q.multiple, scoring: "all_or_nothing" as const, optionPoints: undefined } : undefined;
  if (mcq) {
    const picked = new Set<number>(v.selected);
    const correct = new Set(mcq.correct);
    const right = [...picked].filter((i) => correct.has(i)).length;
    const bad = picked.size - right;
    const exact = bad === 0 && right === correct.size;
    if (!mcq.multiple || (mcq.scoring ?? "all_or_nothing") === "all_or_nothing") return exact ? max : wrong();
    if (mcq.scoring === "per_option") {
      const sum = [...picked].reduce((s, i) => s + (mcq.optionPoints?.[i] ?? 0), 0);
      return round2(Math.min(max, Math.max(0, sum)));
    }
    const partial = Math.max(0, (right - bad) / correct.size) * max;
    return partial > 0 ? round2(partial) : wrong();
  }
  switch (q.type) {
    case "numeric": case "math": {
      if (q.type === "math" && q.mode === "expression") return equivalent(v.expression, q.expression ?? "", q.variables ?? []) ? max : wrong();
      const n = parseNumber(String(v.value ?? ""));
      if (n === undefined) return wrong();
      return numericMatch(n, q) ? max : wrong();
    }
    case "short_text": {
      const text = String(v.text ?? "");
      const ok = q.accepted.some((a) => q.match === "exact" ? (q.caseSensitive ? text.trim() === a.trim() : text.trim().toLowerCase() === a.trim().toLowerCase())
        : normaliseText(text, q.caseSensitive) === normaliseText(a, q.caseSensitive));
      return ok ? max : wrong();
    }
    case "match": {
      const pairs = v.pairs as Record<string, number>;
      const right = q.pairs.filter((r, l) => pairs[l] === r).length;
      if (q.partial === false) return right === q.left.length ? max : wrong();
      return right ? round2(max * right / q.left.length) : wrong();
    }
    case "ordering": {
      const order = v.order as number[];
      const inPlace = order.filter((item, pos) => item === pos).length;
      if (!q.partial) return inPlace === q.items.length ? max : wrong();
      return inPlace ? round2(max * inPlace / q.items.length) : wrong();
    }
    case "fill_blanks": {
      const blanks = v.blanks as string[];
      const right = q.blanks.filter((b, i) => blankMatch(blanks[i] ?? "", b)).length;
      return right ? round2(max * right / q.blanks.length) : wrong();
    }
  }
  return null;
}

export function numericMatch(n: number, q: { answer?: number; tolerance?: number; toleranceType?: "absolute" | "percent"; range?: { min: number; max: number } }) {
  if (q.range) return n >= q.range.min - 1e-12 && n <= q.range.max + 1e-12;
  if (q.answer === undefined) return false;
  const tol = q.toleranceType === "percent" ? Math.abs(q.answer) * (q.tolerance ?? 0) / 100 : q.tolerance ?? 0;
  return Math.abs(n - q.answer) <= tol + 1e-9 * Math.max(1, Math.abs(q.answer));
}
function blankMatch(value: string, blank: { accepted: string[]; match?: string; tolerance?: number; caseSensitive?: boolean }) {
  if (!value.trim()) return false;
  if (blank.match === "numeric") {
    const n = parseNumber(value);
    return n !== undefined && blank.accepted.some((a) => { const t = parseNumber(a); return t !== undefined && Math.abs(n - t) <= (blank.tolerance ?? 0) + 1e-9; });
  }
  if (blank.match === "exact") return blank.accepted.some((a) => blank.caseSensitive ? value.trim() === a.trim() : value.trim().toLowerCase() === a.trim().toLowerCase());
  return blank.accepted.some((a) => normaliseText(value, blank.caseSensitive) === normaliseText(a, blank.caseSensitive));
}

/** Negative marks for a leaf: its own negativePoints, else the section's fraction of its marks. */
export function negativeFor(flat: Flat, leaf: Leaf): number {
  const q = leaf.question;
  if (q.negativePoints !== undefined) return q.negativePoints;
  const fraction = flat.sections[leaf.section]?.negativeMarking ?? 0;
  return fraction > 0 && autoScored(q) && q.type !== "coding" && q.type !== "sql" ? round2(questionMax(q) * fraction) : 0;
}

export { manualMax, compareOutput };

// ---------------------------------------------------------------- validation (semantic)

export type Issue = { path: string; message: string };
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const VALUE_TYPES: ValueType[] = ["int", "long", "float", "bool", "string", "int[]", "long[]", "float[]", "bool[]", "string[]", "int[][]", "float[][]", "string[][]"];

/** Plain-language problems that stop a paper saving (structure is checked by the JSON Schema first). */
export function paperIssues(paper: Paper): Issue[] {
  const issues: Issue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const text = (path: string, value: string | undefined) => { if (value) { const m = textMathIssue(value); if (m) add(path, m); } };
  const ids = new Set<string>();
  const id = (path: string, value: string | undefined) => {
    if (value === undefined) return;
    if (ids.has(value)) add(path, `The id ${value} is used twice.`);
    ids.add(value);
  };
  if (!isV2(paper)) return issues;
  if (!paper.sections.length) add("sections", "Add at least one section.");
  let leaves = 0;
  paper.sections.forEach((section, s) => {
    const sp = `sections.${s}`;
    id(sp + ".id", section.id);
    text(sp + ".instructions", section.instructions);
    if (!section.questions.length) add(sp + ".questions", "Add at least one question to the section.");
    if (section.timeLimitMinutes !== undefined && section.timeLimitMinutes > paper.durationMinutes) add(sp + ".timeLimitMinutes", "A section's time limit cannot be longer than the exam.");
    if (section.pick !== undefined) {
      if (section.pick > section.questions.length) add(sp + ".pick", "The pool picks more questions than the section has.");
      const maxes = new Set(section.questions.map(unitMax));
      if (maxes.size > 1) add(sp + ".pick", "Questions in a pool must carry the same marks, so every candidate can score the same.");
    }
    section.questions.forEach((q, i) => {
      const qp = `${sp}.questions.${i}`;
      id(qp + ".id", q.id);
      if (q.type === "passage") {
        blocks(qp + ".content", q.content, add, text);
        if (!q.questions.length) add(qp + ".questions", "A passage needs at least one question.");
        q.questions.forEach((sub, j) => { id(`${qp}.questions.${j}.id`, sub.id); leafIssues(`${qp}.questions.${j}`, sub, add, text); leaves++; });
      } else { leafIssues(qp, q, add, text); leaves++; }
    });
  });
  if (leaves > LIMITS.questions) add("sections", `A paper holds at most ${LIMITS.questions} questions.`);
  return issues;
}
const unitMax = (q: Question) => q.type === "passage" ? round2(q.questions.reduce((s, x) => s + questionMax(x), 0)) : questionMax(q);

function blocks(path: string, list: Block[] | undefined, add: (p: string, m: string) => void, text: (p: string, v?: string) => void) {
  (list ?? []).forEach((b, i) => {
    const bp = `${path}.${i}`;
    if (b.type === "paragraph" || b.type === "heading") text(bp, b.text);
    else if (b.type === "list") b.items.forEach((item, j) => text(`${bp}.items.${j}`, item));
    else if (b.type === "math") { const m = latexIssue(b.latex); if (m) add(bp, `Math ${m}.`); }
    else if (b.type === "table") { b.rows.forEach((row, r) => row.forEach((cell, c) => text(`${bp}.rows.${r}.${c}`, cell))); if (b.header && b.rows.some((row) => row.length !== b.header!.length)) add(bp, "Every table row needs one cell per column."); }
    else if (b.type === "image") {
      const m = DATA_IMAGE.exec(b.src);
      if (!m) add(bp, "Images must be PNG, JPEG, GIF or WebP embedded in the paper.");
      else if (m[2].length * 3 / 4 > LIMITS.imageBytes) add(bp, `Each image must be under ${LIMITS.imageBytes / 1000} KB.`);
    }
  });
}

function leafIssues(path: string, q: LeafQuestion, add: (p: string, m: string) => void, text: (p: string, v?: string) => void) {
  if (!q.prompt.trim()) add(path + ".prompt", "Add the question text.");
  text(path + ".prompt", q.prompt);
  blocks(path + ".content", q.content, add, text);
  if (q.criteria?.length) {
    const sum = round2(q.criteria.reduce((s, c) => s + c.points, 0));
    if (sum !== round2(manualMax(q))) add(path + ".criteria", `The rubric criteria add up to ${sum}, but the question's manual marks are ${manualMax(q)}.`);
    if (new Set(q.criteria.map((c) => c.id)).size !== q.criteria.length) add(path + ".criteria", "Each rubric criterion needs its own id.");
  }
  if (q.negativePoints !== undefined && (!autoScored(q) || q.type === "coding" || q.type === "sql")) add(path + ".negativePoints", "Negative marks apply only to automatically scored questions.");
  const distinct = (list: string[], what: string, p: string) => {
    if (list.some((x) => !x.trim())) add(p, `Fill in every ${what}.`);
    if (new Set(list.map((x) => x.trim())).size !== list.length) add(p, `Each ${what} must be different.`);
    list.forEach((x, i) => text(`${p}.${i}`, x));
  };
  const mcqChecks = (options: string[], correct: number[], multiple: boolean, p: string) => {
    distinct(options, "choice", p + ".options");
    if (!correct.length) add(p + ".correct", "Mark the correct answer.");
    if (correct.some((c) => c < 0 || c >= options.length) || new Set(correct).size !== correct.length) add(p + ".correct", "Correct answers must be choices of this question, each once.");
    if (!multiple && correct.length > 1) add(p + ".correct", "A single-answer question has one correct choice.");
  };
  switch (q.type) {
    case "choice": distinct(q.options, "choice", path + ".options"); if (q.correct >= q.options.length) add(path + ".correct", "Choose the correct answer."); break;
    case "mcq":
      mcqChecks(q.options, q.correct, q.multiple, path);
      if (q.scoring === "per_option" && (!q.optionPoints || q.optionPoints.length !== q.options.length)) add(path + ".optionPoints", "Give points for every choice.");
      if (q.scoring && q.scoring !== "all_or_nothing" && !q.multiple) add(path + ".scoring", "Partial credit applies to multiple-answer questions.");
      break;
    case "numeric": case "math":
      if (q.type === "math") {
        if (q.mode === "expression") {
          const vars = q.variables ?? [];
          if (vars.some((v) => !/^[a-z]$/i.test(v))) add(path + ".variables", "Variables are single letters.");
          const e = expressionIssue(q.expression ?? "", vars);
          if (!q.expression?.trim()) add(path + ".expression", "Give the expected expression.");
          else if (e) add(path + ".expression", `The expected expression cannot be read: ${e}.`);
          break;
        }
        if (q.mode === "mcq") { mcqChecks(q.options ?? [], q.correct ?? [], !!q.multiple, path); break; }
        if (q.mode === "manual") break;
      }
      if (q.type === "numeric" && q.range) { if (q.range.min > q.range.max) add(path + ".range", "The range's minimum is above its maximum."); }
      else if (q.answer === undefined) add(path + ".answer", "Give the correct number.");
      if ((q.tolerance ?? 0) < 0) add(path + ".tolerance", "Tolerance cannot be negative.");
      break;
    case "short_text":
      if (q.match !== "manual" && !q.accepted.some((a) => a.trim())) add(path + ".accepted", "Give at least one accepted answer, or mark it manually.");
      break;
    case "coding": codingIssues(path, q, add); break;
    case "sql":
      if (!SQL_DIALECTS.includes(q.dialect)) add(path + ".dialect", "Choose PostgreSQL or SQLite.");
      if (!q.schema.trim()) add(path + ".schema", "Give the schema (CREATE TABLE statements).");
      if (!q.expected.trim()) add(path + ".expected", "Give the expected (reference) query.");
      if (q.task === "dml" && !q.checkQuery?.trim()) add(path + ".checkQuery", "A change task needs a query that reads the resulting table state.");
      if (!q.hidden.length) add(path + ".hidden", "Add at least one hidden data variant to mark against.");
      if (q.hidden.some((h) => h.points <= 0)) add(path + ".hidden", "Every hidden variant must carry marks.");
      if (new Set(q.hidden.map((h) => h.id)).size !== q.hidden.length) add(path + ".hidden", "Each hidden variant needs its own id.");
      break;
    case "match":
      distinct(q.left, "left item", path + ".left");
      distinct(q.right, "right item", path + ".right");
      if (q.pairs.length !== q.left.length) add(path + ".pairs", "Match every left item.");
      if (q.pairs.some((r) => r < 0 || r >= q.right.length) || new Set(q.pairs).size !== q.pairs.length) add(path + ".pairs", "Each left item matches a different right item.");
      break;
    case "ordering": distinct(q.items, "item", path + ".items"); if (q.items.length < 2) add(path + ".items", "Give at least two items to order."); break;
    case "fill_blanks": {
      const numbers = [...q.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      if (numbers.length !== q.blanks.length || numbers.some((n, i) => n !== i + 1)) add(path + ".text", "Number the blanks {{1}}, {{2}} … in order, one per blank.");
      q.blanks.forEach((b, i) => {
        if (!b.accepted.some((a) => a.trim())) add(`${path}.blanks.${i}`, `Give an accepted answer for blank ${i + 1}.`);
        if (b.match === "numeric" && b.accepted.some((a) => parseNumber(a) === undefined)) add(`${path}.blanks.${i}`, `Blank ${i + 1} accepts numbers only.`);
      });
      text(path + ".text", q.text);
      break;
    }
    default: break;
  }
}

function codingIssues(path: string, q: CodingQuestion, add: (p: string, m: string) => void) {
  if (!q.languages.length) add(path + ".languages", "Choose at least one language.");
  if (new Set(q.languages).size !== q.languages.length || q.languages.some((l) => !LANGUAGES.includes(l))) add(path + ".languages", "Choose each language once.");
  for (const lang of Object.keys(q.starter ?? {})) if (!q.languages.includes(lang as Language)) add(path + ".starter", `Starter code for ${lang}, which the question does not offer.`);
  if (q.mode === "function") {
    if (!q.function) add(path + ".function", "Describe the function the candidate implements.");
    else {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(q.function.name)) add(path + ".function.name", "Use a plain function name (letters, digits, _).");
      for (const p of q.function.params) if (!/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(p.name) || !VALUE_TYPES.includes(p.type)) add(path + ".function.params", "Each parameter needs a plain name and a supported type.");
      if (!VALUE_TYPES.includes(q.function.returns)) add(path + ".function.returns", "Choose a supported return type.");
      if (q.languages.includes("c") && [...q.function.params.map((p) => p.type), q.function.returns].some((t) => t.endsWith("[][]") || t.startsWith("string["))) {
        add(path + ".languages", "C supports numbers, strings and one-dimensional number arrays in function mode.");
      }
      for (const [kind, list] of [["samples", q.samples], ["hidden", q.hidden]] as const) list.forEach((t, i) => {
        let args: unknown;
        try { args = JSON.parse(t.input); } catch { args = undefined; }
        if (!Array.isArray(args) || args.length !== q.function!.params.length) add(`${path}.${kind}.${i}.input`, `Test ${t.id}: give the arguments as a JSON array of ${q.function!.params.length}.`);
        try { JSON.parse(t.output); } catch { add(`${path}.${kind}.${i}.output`, `Test ${t.id}: give the expected return value as JSON.`); }
      });
    }
  }
  if (q.mode === "project") {
    for (const lang of q.languages) {
      const project = q.project?.[lang];
      if (!project?.files.length) add(path + ".project", `Give the starter project for ${lang}.`);
      else if (!project.files.some((f) => f.path === project.entry)) add(path + ".project", `The ${lang} project has no file ${project.entry}.`);
    }
  }
  if (q.mode !== "project" && !q.samples.length) add(path + ".samples", "Give at least one sample test the candidate can run.");
  if (!q.hidden.length && !(q.manualPoints ?? 0)) add(path + ".hidden", "Add hidden tests or manual marks.");
  if (q.hidden.some((t) => !(t.points! > 0))) add(path + ".hidden", "Every hidden test must carry marks.");
  const ids = [...q.samples, ...q.hidden].map((t) => t.id);
  if (new Set(ids).size !== ids.length) add(path + ".hidden", "Each test needs its own id.");
  if (q.compare?.mode === "checker" && !q.compare.checker?.trim()) add(path + ".compare.checker", "Give the checker program.");
}

/** Every text a candidate sees for a leaf, for code-similarity exclusion of starter code, etc. */
export const starterCode = (q: CodingQuestion, language: Language) => q.mode === "project"
  ? (q.project?.[language]?.files ?? []).map((f) => f.content).join("\n") : q.starter?.[language] ?? "";
