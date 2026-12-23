/**
 * math (desktop): as admin/src/questions/math.tsx, plus a typeset preview (KaTeX) of the expression
 * the candidate types in expression mode, so they can see how it was read. The answer is still the
 * typed text (`{expression}`); the preview is only a reading aid.
 */
import React from "react";
import "./editors.css";
import type { RendererProps } from "@admin/questions/types";
import { McqQuestion } from "@admin/questions/mcq";
import { NumericQuestion } from "@admin/questions/numeric";
import { TextQuestion } from "@admin/questions/short_text";
import { typeset } from "./content";

const FUNCTIONS = ["arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "sin", "cos", "tan", "sec", "csc", "cot", "ln", "log", "exp"];

/** Index of the parenthesis closing the one at `open`, or -1. */
function closing(text: string, open: number) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** A typed expression (2x^2 + 3x, sqrt(x+1), sin(x)/x, pi*r^2) as LaTeX for the preview. */
export function expressionToLatex(expression: string): string {
  let out = "";
  for (let i = 0; i < expression.length; i++) {
    const rest = expression.slice(i);
    const word = /^[A-Za-z]+/.exec(rest)?.[0];
    if (word) {
      const fn = FUNCTIONS.find((f) => word.startsWith(f));
      if (word.startsWith("sqrt") && expression[i + 4] === "(") {
        const end = closing(expression, i + 4);
        if (end > 0) { out += `\\sqrt{${expressionToLatex(expression.slice(i + 5, end))}}`; i = end; continue; }
      }
      if (fn) { out += `\\${fn} `; i += fn.length - 1; continue; }
      if (word.startsWith("pi")) { out += "\\pi "; i += 1; continue; }
      out += expression[i];
      continue;
    }
    const ch = expression[i];
    if (ch === "*") out += " \\cdot ";
    else if (ch === "^" && expression[i + 1] === "(") {
      const end = closing(expression, i + 1);
      if (end > 0) { out += `^{${expressionToLatex(expression.slice(i + 2, end))}}`; i = end; } else out += "^";
    } else if (ch === "\\" || ch === "{" || ch === "}" || ch === "%" || ch === "#" || ch === "&" || ch === "$" || ch === "_") continue;
    else out += ch;
  }
  return out;
}

export function ExpressionQuestion({ question, value, disabled, onChange }: RendererProps) {
  const text = ((value as { expression?: string } | null)?.expression) ?? "";
  const preview = text.trim() ? typeset(expressionToLatex(text), true) : "";
  return <div className="q-expression">
    <label>Your expression<input className="mono" disabled={disabled} value={text} maxLength={500} spellCheck={false}
      onChange={(e) => onChange(e.target.value.trim() ? { expression: e.target.value } : null)}/>
      <span className="field-help">Use {question.variables?.length ? question.variables.join(", ") : "numbers"}, + − * / ^, brackets and sin, cos, tan, sqrt, ln, log, exp, pi, e. For example 2x^2 + 3x.</span></label>
    {/* eslint-disable-next-line react/no-danger -- typeset(): allow-listed LaTeX through KaTeX (trust off) or escaped text. */}
    {preview && <div className="q-expression-preview" aria-label="How your expression reads"><span className="field-help">Reads as</span><div dangerouslySetInnerHTML={{ __html: preview }}/></div>}
  </div>;
}

export function MathQuestion(props: RendererProps) {
  switch (props.question.mode) {
    case "expression": return <ExpressionQuestion {...props}/>;
    case "numeric": return <NumericQuestion {...props}/>;
    case "mcq": return <McqQuestion {...props}/>;
    default: return <TextQuestion {...props}/>;
  }
}
