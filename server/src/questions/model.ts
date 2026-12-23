/**
 * Question and paper model shared by the server (validation, delivery, scoring), the console
 * (editor, preview, marking) and, by port, the desktop renderer. The JSON Schema in
 * contracts/v1/schemas/{question,paper,question-view,answer}.schema.json is the contract; these
 * types mirror it. Pure module: no Node or DOM imports.
 *
 * Two shapes exist:
 * - authoring (`Question`, `Paper`): what staff save; holds keys, hidden tests and marking data;
 * - delivery (`QuestionView`): what a candidate receives; never holds any of those.
 */

export const QUESTION_SCHEMA_VERSION = 2 as const;

export const LANGUAGES = ["python", "c", "cpp", "java", "javascript"] as const;
export type Language = typeof LANGUAGES[number];
export const LANGUAGE_LABELS: Record<Language, string> = { python: "Python 3", c: "C (gcc)", cpp: "C++17 (g++)", java: "Java 17", javascript: "JavaScript (Node.js)" };
export const SQL_DIALECTS = ["postgres", "sqlite"] as const;
export type SqlDialect = typeof SQL_DIALECTS[number];

export const LIMITS = {
  questions: 200, sections: 20, prompt: 6000, option: 1000, options: 12, text: 20_000, blocks: 60, imageBytes: 400_000,
  passageQuestions: 20, tests: 50, testData: 100_000, starter: 50_000, files: 30, fileBytes: 50_000, projectBytes: 200_000,
  code: 64_000, longText: 20_000, shortText: 500, blanks: 20, pairs: 20, items: 20, criteria: 20, nodes: 60, edges: 120, latex: 2000,
} as const;

// ---------------------------------------------------------------- rich content

/** Text fields may carry inline math between \( and \) or display math between \[ and \]. */
export type Block =
  | { type: "paragraph"; text: string }
  | { type: "heading"; text: string }
  | { type: "list"; ordered?: boolean; items: string[] }
  | { type: "math"; latex: string }
  | { type: "code"; text: string; language?: string }
  | { type: "table"; header?: string[]; rows: string[][] }
  | { type: "image"; src: string; alt: string; width?: number };

export type Criterion = { id: string; label: string; points: number; guidance?: string };

type Common = {
  /** Stable author id, unique in the paper. Optional only on legacy questions. */
  id?: string;
  prompt: string;
  /** Extra rich content shown under the prompt (images, tables, code). */
  content?: Block[];
  /** Marks available (default 1). Coding questions derive theirs from tests + manualPoints. */
  points?: number;
  /** Marks deducted for a wrong auto-scored answer (overrides the section's negative marking). */
  negativePoints?: number;
  /** Marking guide shown to markers, never to candidates. */
  rubric?: string;
  /** Rubric criteria for manual marking; their points add up to the manual marks. */
  criteria?: Criterion[];
};

// ---------------------------------------------------------------- question types

/** Legacy (paper v1): one correct option index. */
export type ChoiceQuestion = Common & { type: "choice"; options: string[]; correct: number };
/** Legacy (paper v1): written answer, marked by staff. */
export type WrittenQuestion = Common & { type: "written" };

export type McqScoring = "all_or_nothing" | "partial" | "per_option";
export type McqQuestion = Common & {
  type: "mcq"; options: string[]; correct: number[]; multiple: boolean;
  /** Multiple-answer scoring: all or nothing, partial (right minus wrong, never below 0), or per-option points. */
  scoring?: McqScoring; optionPoints?: number[]; shuffleOptions?: boolean;
};
export type NumericQuestion = Common & {
  type: "numeric"; answer?: number; tolerance?: number; toleranceType?: "absolute" | "percent";
  range?: { min: number; max: number }; unit?: string;
};
export type TextMatch = "exact" | "normalised" | "manual";
export type ShortTextQuestion = Common & { type: "short_text"; accepted: string[]; match: TextMatch; caseSensitive?: boolean; maxLength?: number };
export type LongTextQuestion = Common & { type: "long_text"; wordLimit?: number };

export type CodingMode = "stdio" | "function" | "project";
export type ValueType = "int" | "long" | "float" | "bool" | "string" | "int[]" | "long[]" | "float[]" | "bool[]" | "string[]" | "int[][]" | "float[][]" | "string[][]";
export type FunctionSignature = { name: string; params: { name: string; type: ValueType }[]; returns: ValueType };
export type CodeTest = {
  id: string;
  /** stdio/project: the program's stdin. function: a JSON array of the arguments. */
  input: string;
  /** Expected stdout (stdio, project), or the JSON of the return value (function). */
  output: string;
  /** Hidden tests only: marks for passing it. */
  points?: number;
};
export type CompareMode = "exact" | "trim" | "tokens" | "float" | "unordered" | "checker";
export type ProjectFile = { path: string; content: string; readOnly?: boolean };
export type CodingQuestion = Common & {
  type: "coding"; mode: CodingMode; languages: Language[];
  /** stdio/function: starter code per language. */
  starter?: Partial<Record<Language, string>>;
  /** project (low-level design): starter files per language, the file the tests run, and the test files (hidden). */
  project?: Partial<Record<Language, { files: ProjectFile[]; entry: string }>>;
  function?: FunctionSignature;
  constraints?: string; complexity?: string;
  examples?: { input: string; output: string; explanation?: string }[];
  limits: { timeMs: number; memoryMb: number; perLanguage?: Partial<Record<Language, { timeMs?: number; memoryMb?: number }>> };
  samples: CodeTest[]; hidden: CodeTest[];
  compare?: { mode: CompareMode; tolerance?: number; checker?: string };
  /** Marks a marker awards on review (low-level design); added to the hidden tests' marks. */
  manualPoints?: number;
  /** The candidate gets an interactive terminal (default true). */
  terminal?: boolean;
};
/**
 * SQL: schema (DDL) and seed data the candidate sees; the expected (reference) query and the hidden
 * data variants are marking data. `select` tasks compare the query's result set; `dml` tasks run the
 * candidate's statements and compare what `checkQuery` reads afterwards (the resulting table state).
 */
export type SqlQuestion = Common & {
  type: "sql"; dialect: SqlDialect; task: "select" | "dml";
  schema: string; seed: string;
  expected: string; checkQuery?: string;
  /** Hidden data variants: seed statements used instead of the visible seed, each worth `points`. */
  hidden: { id: string; seed: string; points: number }[];
  orderSensitive?: boolean; compareColumnNames?: boolean; floatTolerance?: number;
  limits?: { timeMs?: number; rows?: number };
  terminal?: boolean;
};
export type MathQuestion = Common & {
  type: "math"; mode: "expression" | "numeric" | "mcq" | "manual";
  /** expression mode: the reference answer and the variables it may use. */
  expression?: string; variables?: string[];
  /** numeric mode */
  answer?: number; tolerance?: number; toleranceType?: "absolute" | "percent"; unit?: string;
  /** mcq mode */
  options?: string[]; correct?: number[]; multiple?: boolean;
};
export type MatchQuestion = Common & { type: "match"; left: string[]; right: string[]; pairs: number[]; partial?: boolean };
export type OrderingQuestion = Common & { type: "ordering"; items: string[]; partial?: boolean };
export type Blank = { accepted: string[]; match?: "exact" | "normalised" | "numeric"; tolerance?: number; caseSensitive?: boolean };
/** `text` holds placeholders {{1}}, {{2}} … numbering the blanks in order. */
export type FillBlanksQuestion = Common & { type: "fill_blanks"; text: string; blanks: Blank[] };
export type HandwrittenQuestion = Common & { type: "handwritten"; maxImages?: number };
export const COMPONENT_TYPES = ["client", "service", "db", "cache", "queue", "lb", "cdn", "storage", "external"] as const;
export type ComponentType = typeof COMPONENT_TYPES[number];
export const DESIGN_SECTIONS = ["requirements", "apis", "dataModel", "scaling", "tradeoffs"] as const;
export type DesignSection = typeof DESIGN_SECTIONS[number];
export type SystemDesignQuestion = Common & { type: "system_design"; requirements?: string[]; estimates?: boolean };

export type LeafQuestion = ChoiceQuestion | WrittenQuestion | McqQuestion | NumericQuestion | ShortTextQuestion | LongTextQuestion
  | CodingQuestion | SqlQuestion | MathQuestion | MatchQuestion | OrderingQuestion | FillBlanksQuestion | HandwrittenQuestion | SystemDesignQuestion;
export type PassageQuestion = { id: string; type: "passage"; title?: string; content: Block[]; questions: LeafQuestion[]; shuffleQuestions?: boolean };
export type Question = LeafQuestion | PassageQuestion;
export type QuestionType = Question["type"];
export const LEAF_TYPES = ["mcq", "numeric", "short_text", "long_text", "coding", "sql", "math", "match", "ordering", "fill_blanks", "handwritten", "system_design", "choice", "written"] as const;
export const QUESTION_TYPES = [...LEAF_TYPES, "passage"] as const;

export type Section = {
  id: string; title: string; instructions?: string;
  /** The section's own time limit; it runs from when the candidate starts the section. */
  timeLimitMinutes?: number;
  /** Leaving the section submits it: the candidate cannot return. */
  noGoingBack?: boolean;
  /** Shuffle question order per candidate (default true) and options (default true). */
  shuffleQuestions?: boolean; shuffleOptions?: boolean;
  /** Fraction of a question's marks deducted for a wrong auto-scored answer (e.g. 0.25). */
  negativeMarking?: number;
  /** Question pool: each candidate gets `pick` of the section's questions. */
  pick?: number;
  questions: Question[];
};

export type PaperV1 = { durationMinutes: number; instructions: string; restrictClipboard: boolean; questions: (ChoiceQuestion | WrittenQuestion)[] };
export type PaperV2 = { schemaVersion: 2; durationMinutes: number; instructions: string; restrictClipboard: boolean; sections: Section[] };
export type Paper = PaperV1 | PaperV2;
export const isV2 = (paper: object): paper is PaperV2 => (paper as PaperV2).schemaVersion === 2 && Array.isArray((paper as PaperV2).sections);

// ---------------------------------------------------------------- answers (candidate form)

export type DesignNode = { id: string; type: ComponentType; label: string; x?: number; y?: number };
export type DesignEdge = { from: string; to: string; label?: string; protocol?: string };
export type DesignAnswer = { diagram: { nodes: DesignNode[]; edges: DesignEdge[] }; sections: Partial<Record<DesignSection, string>>; estimates?: string };
export type AnswerValue =
  | { selected: string[] }
  | { value: string }
  | { text: string }
  | { language: Language; code: string }
  | { language: Language; files: { path: string; content: string }[] }
  | { expression: string }
  | { sql: string }
  | { pairs: Record<string, string> }
  | { order: string[] }
  | { blanks: string[] }
  | DesignAnswer;

export const questionMax = (q: LeafQuestion): number => {
  if (q.type === "coding") return round2((q.hidden ?? []).reduce((sum, t) => sum + (t.points ?? 0), 0) + (q.manualPoints ?? 0));
  if (q.type === "sql") return round2(q.hidden.reduce((sum, t) => sum + t.points, 0));
  return q.points ?? 1;
};
export const round2 = (value: number) => Math.round(value * 100) / 100;

/** Auto-scored (fully or partly) by the server. */
export function autoScored(q: LeafQuestion): boolean {
  switch (q.type) {
    case "choice": case "mcq": case "numeric": case "match": case "ordering": case "fill_blanks": case "sql": return true;
    case "short_text": return q.match !== "manual";
    case "math": return q.mode !== "manual";
    case "coding": return (q.hidden ?? []).length > 0;
    default: return false;
  }
}
/** Needs (or accepts) a marker's mark. */
export function manuallyMarked(q: LeafQuestion): boolean {
  switch (q.type) {
    case "written": case "long_text": case "handwritten": case "system_design": return true;
    case "short_text": return q.match === "manual";
    case "math": return q.mode === "manual";
    case "coding": return (q.manualPoints ?? 0) > 0 || (q.hidden ?? []).length === 0;
    default: return false;
  }
}
/** Marks a marker gives (the manual part of the question). */
export const manualMax = (q: LeafQuestion) => q.type === "coding" ? ((q.hidden ?? []).length === 0 ? questionMax(q) : q.manualPoints ?? 0) : questionMax(q);
