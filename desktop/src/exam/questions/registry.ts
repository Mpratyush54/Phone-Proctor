/**
 * Question-type plug-ins for the bundled exam renderer.
 *
 * One plug-in per question type, all sharing one shape: the server sends `question` (prompt,
 * type, the type's own `data`, and the saved `answer`), the plug-in renders it and reports a new
 * answer value. Answers travel to Rust as a string (choice id, text) or, for structured types, as
 * canonical JSON text; Rust validates the shape before anything reaches the server.
 *
 * `server` says whether the exam service accepts the type today ("choice" and "written"). The
 * others are complete renderers tested on mock data; their save routes land with the question-type
 * contract (TODO(question-types): wire to /api/v1/candidate/... routes from contracts/).
 */
import type React from "react";

export type Option = { id: string; text: string };

export type Question = {
  number: number;
  type: string;
  prompt: string;
  /** The saved answer as the server stores it (string; JSON text for structured types). */
  answer: string;
  options?: Option[];
  /** Type-specific data (passage text, match columns, blanks, coding languages, ...). */
  data?: Record<string, unknown>;
};

export type PluginProps = {
  question: Question;
  /** The current value: the unsaved draft, else the saved answer. */
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  /** Stable per candidate (session id): used to shuffle options deterministically. */
  seed: string;
};

export type QuestionPlugin = {
  type: string;
  /** What assistive technology announces as the group's purpose. */
  label: string;
  /** The exam service accepts answers of this type today. */
  server: boolean;
  Render: React.ComponentType<PluginProps>;
  /** Is the value a complete answer (for the "answered" count and the clear button)? */
  answered: (value: string) => boolean;
};

const registry = new Map<string, QuestionPlugin>();

export function register(plugin: QuestionPlugin) {
  registry.set(plugin.type, plugin);
}

export function pluginFor(type: string): QuestionPlugin | undefined {
  return registry.get(type);
}

export function registeredTypes(): string[] {
  return [...registry.keys()].sort();
}

/** Deterministic shuffle (mulberry32 over a string hash): the same candidate always sees the same order. */
export function seededShuffle<T>(items: readonly T[], seed: string): T[] {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let state = h >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

/** Parse a structured answer; a malformed or empty one is `fallback`. */
export function parseJson<T>(value: string, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

/** JSON with sorted keys, so the same answer is always the same text. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]])) : v);
}
