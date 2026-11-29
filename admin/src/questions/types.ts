/**
 * The question as a candidate receives it (contracts/v1/schemas/question-view.schema.json) and the
 * answer shapes (answer.schema.json). These renderers are the reference the desktop (Tauri) renderer
 * ports: one component per type, pure props in, an answer value out.
 */
import type { Block } from "../../../server/src/questions/model";

export type Item = { id: string; text: string };
export type CodeTestView = { id: string; input: string; output: string };
export type QuestionView = {
  number: number; type: string; prompt: string; content?: Block[]; points?: number;
  passage?: { id: string; title?: string; content: Block[] };
  answer: unknown;
  // per type (see the schema)
  multiple?: boolean; options?: Item[]; unit?: string; maxLength?: number; wordLimit?: number;
  mode?: string; variables?: string[];
  languages?: string[]; starter?: Record<string, string>; project?: Record<string, { entry: string; files: { path: string; content: string; readOnly?: boolean }[] }>;
  function?: { name: string; params: { name: string; type: string }[]; returns: string };
  constraints?: string; complexity?: string; examples?: { input: string; output: string; explanation?: string }[];
  samples?: CodeTestView[]; limits?: { timeMs: number; memoryMb: number }; terminal?: boolean;
  dialect?: string; task?: string; schema?: string; seed?: string;
  left?: Item[]; right?: Item[]; items?: Item[];
  segments?: (string | { blank: number })[];
  maxImages?: number; images?: number;
  requirements?: string[]; componentTypes?: string[]; sections?: string[]; estimates?: boolean;
};

/** What the exam page offers a question beyond its answer: running code and the terminal. */
export type QuestionActions = {
  run?: (answer: unknown, stdin?: string) => Promise<RunResponse>;
  terminal?: () => Promise<{ url: string }>;
};
export type RunResponse =
  | { kind: "program"; compile: { ok: boolean; output: string }; results: { id: string; status: string; passed?: boolean; input?: string; expected?: string; stdout?: string; returned?: string; stderr?: string; timeMs?: number }[] }
  | { kind: "sql"; status: string; error?: string; result: { columns: string[]; rows: (string | null)[][] }; expected: { columns: string[]; rows: (string | null)[][] }; matches: boolean; timeMs: number };

export type RendererProps = {
  question: QuestionView; value: unknown; disabled?: boolean;
  onChange: (value: unknown) => void; actions?: QuestionActions;
};
