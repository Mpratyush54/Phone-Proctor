import type { ErrorObject, ValidateFunction } from "ajv";
import { loadAjv } from "./contracts.js";
import { paperIssues } from "./questions/paper.js";
import type { PaperV2 } from "./questions/model.js";

/**
 * Validation of schemaVersion 2 papers: the contract's JSON Schema (contracts/v1/schemas/paper.schema.json,
 * the single definition the console and the desktop renderer share) for structure, then the shared
 * semantic checks (questions/paper.ts). Messages name the path of the first problems.
 */
const BASE = "https://phone-proctor.local/contracts/v1/";
let compiled: { paper: ValidateFunction; question: (type: string) => ValidateFunction | undefined } | undefined;
function schemas() {
  if (compiled) return compiled;
  const ajv = loadAjv();
  const paper = ajv.getSchema(BASE + "paper.schema.json#/$defs/v2")!;
  const question = (type: string) => ajv.getSchema(`${BASE}question.schema.json#/$defs/${type}`);
  compiled = { paper, question };
  return compiled;
}

const describe = (errors: ErrorObject[] | null | undefined, prefix = "") => (errors ?? []).slice(0, 3)
  .map((e) => `${(prefix + e.instancePath).replace(/^\//, "").replace(/\//g, ".") || "paper"}: ${e.message}${e.params && "additionalProperty" in e.params ? ` (${e.params.additionalProperty})` : ""}${e.params && "unevaluatedProperty" in e.params ? ` (${e.params.unevaluatedProperty})` : ""}`).join("; ");

/** The paper, or the reasons it cannot be saved. */
export function validatePaperV2(body: unknown): { paper: PaperV2 } | { error: string } {
  const { paper, question } = schemas();
  if (paper(body)) {
    const issues = paperIssues(body as PaperV2);
    if (issues.length) return { error: issues.slice(0, 5).map((i) => `${i.path}: ${i.message}`).join("; ") };
    return { paper: body as PaperV2 };
  }
  // oneOf over question types reports every branch: check each question against its own type for a readable message.
  const sections = (body as { sections?: unknown })?.sections;
  if (Array.isArray(sections)) {
    for (const [s, section] of sections.entries()) {
      const questions = (section as { questions?: unknown })?.questions;
      if (!Array.isArray(questions)) continue;
      for (const [i, q] of questions.entries()) {
        const type = (q as { type?: unknown })?.type;
        const check = typeof type === "string" && type !== "leaf" && type !== "common" ? question(type) : undefined;
        if (!check) return { error: `sections.${s}.questions.${i}.type: unknown question type ${JSON.stringify(type)}` };
        if (!check(q)) return { error: describe(check.errors, `/sections/${s}/questions/${i}`) };
        if (type === "passage") for (const [j, sub] of ((q as { questions: unknown[] }).questions ?? []).entries()) {
          const t = (sub as { type?: unknown })?.type;
          const c = typeof t === "string" && t !== "passage" ? question(t) : undefined;
          if (!c) return { error: `sections.${s}.questions.${i}.questions.${j}.type: not allowed in a passage` };
          if (!c(sub)) return { error: describe(c.errors, `/sections/${s}/questions/${i}/questions/${j}`) };
        }
      }
    }
  }
  const outer = (paper.errors ?? []).filter((e) => !/\/questions\//.test(e.instancePath));
  return { error: describe(outer.length ? outer : paper.errors) };
}
