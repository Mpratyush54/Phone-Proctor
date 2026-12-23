import React from "react";
import type { RendererProps } from "./types";
import { McqQuestion } from "./mcq";
import { NumericQuestion } from "./numeric";
import { TextQuestion } from "./short_text";

/** math in expression mode: a typed expression such as 2x^2 + sin(x). */
export function ExpressionQuestion({ question, value, disabled, onChange }: RendererProps) {
  const text = ((value as { expression?: string } | null)?.expression) ?? "";
  return <label>Your expression<input className="mono" disabled={disabled} value={text} maxLength={500} spellCheck={false}
    onChange={(e) => onChange(e.target.value.trim() ? { expression: e.target.value } : null)}/>
    <span className="field-help">Use {question.variables?.length ? question.variables.join(", ") : "numbers"}, + − * / ^, brackets and sin, cos, tan, sqrt, ln, log, exp, pi, e. For example 2x^2 + 3x.</span></label>;
}

/** math: by mode — a typed expression, a number, a choice, or a written (manually marked) answer. */
export function MathQuestion(props: RendererProps) {
  switch (props.question.mode) {
    case "expression": return <ExpressionQuestion {...props}/>;
    case "numeric": return <NumericQuestion {...props}/>;
    case "mcq": return <McqQuestion {...props}/>;
    default: return <TextQuestion {...props}/>;
  }
}
