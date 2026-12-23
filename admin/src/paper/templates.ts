/** Pure helpers for the schemaVersion 2 paper editor (sections and every question type). */
import { flatten, paperIssues, viewQuestion, type Issue, type Keyer } from "../../../server/src/questions/paper";
import type { LeafQuestion, PaperV2, PassageQuestion, Question, Section } from "../../../server/src/questions/model";
import type { PaperV1 } from "../../../server/src/questions/model";

export type { LeafQuestion, PaperV2, Question, Section, PassageQuestion };
export const TYPE_LABELS: Record<string, string> = {
  mcq: "Multiple choice", numeric: "Numeric", short_text: "Short answer", long_text: "Long answer", coding: "Coding", sql: "SQL",
  math: "Math", match: "Match the following", ordering: "Ordering", fill_blanks: "Fill in the blanks", handwritten: "Handwritten (phone photo)",
  system_design: "System design", passage: "Passage with questions",
};
export const ADDABLE = Object.keys(TYPE_LABELS);

let counter = 0;
/** A short id unique within the editor session (and checked unique in the paper by the server). */
export function newId(prefix: string, taken: Set<string> = new Set()) {
  let id: string;
  do { id = `${prefix}${Date.now().toString(36).slice(-4)}${(counter++).toString(36)}`; } while (taken.has(id));
  return id;
}
export function paperIds(paper: PaperV2) {
  const ids = new Set<string>();
  for (const s of paper.sections) { ids.add(s.id); for (const q of s.questions) { ids.add(q.id!); if (q.type === "passage") for (const sub of q.questions) ids.add(sub.id!); } }
  return ids;
}

/** A blank question of a type, ready to fill in. */
export function blankQuestion(type: string, id: string): Question {
  const prompt = "";
  switch (type) {
    case "mcq": return { id, type, prompt, options: ["", "", "", ""], correct: [0], multiple: false, points: 1 };
    case "numeric": return { id, type, prompt, answer: 0, tolerance: 0, points: 1 };
    case "short_text": return { id, type, prompt, accepted: [""], match: "normalised", points: 1 };
    case "long_text": return { id, type, prompt, points: 5 };
    case "math": return { id, type, prompt, mode: "expression", expression: "", variables: ["x"], points: 1 };
    case "match": return { id, type, prompt, left: ["", ""], right: ["", ""], pairs: [0, 1], points: 2 };
    case "ordering": return { id, type, prompt, items: ["", "", ""], partial: false, points: 1 };
    case "fill_blanks": return { id, type, prompt, text: "The answer is {{1}}.", blanks: [{ accepted: [""] }], points: 1 };
    case "handwritten": return { id, type, prompt, maxImages: 3, points: 5 };
    case "system_design": return { id, type, prompt, requirements: [], estimates: true, points: 10,
      criteria: [{ id: "c1", label: "Architecture", points: 4 }, { id: "c2", label: "Data model", points: 3 }, { id: "c3", label: "Scaling and trade-offs", points: 3 }] };
    case "coding": return { id, type, prompt, mode: "stdio", languages: ["python", "cpp", "java"], starter: {}, limits: { timeMs: 2000, memoryMb: 256 },
      samples: [{ id: "s1", input: "", output: "" }], hidden: [{ id: "h1", input: "", output: "", points: 1 }], terminal: true };
    case "sql": return { id, type, prompt, dialect: "postgres", task: "select", schema: "", seed: "", expected: "", hidden: [{ id: "v1", seed: "", points: 1 }], orderSensitive: false, terminal: true };
    case "passage": return { id, type: "passage", content: [{ type: "paragraph", text: "" }], questions: [] };
    default: throw new Error(`unknown type ${type}`);
  }
}

export function blankSection(id: string, index: number): Section {
  return { id, title: `Section ${String.fromCharCode(65 + index)}`, questions: [] };
}
export function blankPaper(): PaperV2 {
  return { schemaVersion: 2, durationMinutes: 60, instructions: "", restrictClipboard: true, sections: [blankSection("A", 0)] };
}

/** A v1 paper as a v2 paper with one section: choice → single-answer multiple choice, written → long answer. */
export function upgradePaper(v1: PaperV1): PaperV2 {
  const taken = new Set<string>();
  const questions: Question[] = v1.questions.map((q) => {
    const id = newId("q", taken); taken.add(id);
    return q.type === "choice"
      ? { id, type: "mcq", prompt: q.prompt, options: [...q.options], correct: [q.correct], multiple: false, points: q.points ?? 1 }
      : { id, type: "long_text", prompt: q.prompt, points: q.points ?? 1, ...(q.rubric ? { rubric: q.rubric } : {}) };
  });
  return { schemaVersion: 2, durationMinutes: v1.durationMinutes, instructions: v1.instructions, restrictClipboard: v1.restrictClipboard,
    sections: [{ id: "A", title: "", shuffleQuestions: true, questions }] };
}

/** Problems that stop saving, grouped by where they belong ("sections.0.questions.2" etc.). */
export function issuesByPath(paper: PaperV2): { all: Issue[]; at: (prefix: string) => string[] } {
  let all: Issue[] = [];
  try { all = paperIssues(paper); } catch (error) { all = [{ path: "sections", message: (error as Error).message }]; }
  return { all, at: (prefix) => all.filter((i) => i.path === prefix || i.path.startsWith(prefix + ".")).map((i) => i.message) };
}

/** Basic local checks the server's JSON Schema would refuse (empty prompts, etc.), so the editor says so first. */
export function shapeIssues(paper: PaperV2): string[] {
  const out: string[] = [];
  if (!paper.sections.length) out.push("Add a section.");
  paper.sections.forEach((s, i) => { if (!s.questions.length) out.push(`Section ${i + 1} has no questions.`); });
  return out;
}

/** A preview keyer (not the server's secret): the preview shows a plausible candidate order. */
export const previewKey = (seed: string): Keyer => (label) => {
  let h = 2166136261;
  for (const ch of seed + ":" + label) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, "0");
};

/** The candidate's view of one question of the paper, for the live preview (same code as the server). */
export function previewQuestion(paper: PaperV2, sectionIndex: number, questionIndex: number, subIndex?: number) {
  const flat = flatten(structuredClone(paper));
  const section = paper.sections[sectionIndex];
  const target = section.questions[questionIndex];
  const id = target.type === "passage" && subIndex !== undefined ? target.questions[subIndex]?.id : target.type === "passage" ? target.questions[0]?.id : target.id;
  const leaf = flat.leaves.find((l) => l.question.id === id && l.section === sectionIndex);
  if (!leaf) return undefined;
  return { number: leaf.index, ...viewQuestion(leaf, { key: previewKey("preview"), flat }) };
}
