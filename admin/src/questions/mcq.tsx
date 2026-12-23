import React from "react";
import { MathText } from "./content";
import type { RendererProps } from "./types";

/** mcq (single and multiple answer) and math in mcq mode: options in the candidate's shuffled order. */
export function McqQuestion({ question, value, disabled, onChange }: RendererProps) {
  const selected = new Set(((value as { selected?: string[] } | null)?.selected) ?? []);
  const multiple = !!question.multiple;
  const toggle = (id: string) => {
    const next = multiple ? new Set(selected) : new Set<string>();
    if (multiple && selected.has(id)) next.delete(id); else next.add(id);
    onChange(next.size ? { selected: [...next] } : null);
  };
  return <fieldset className="candidate-options"><legend className="candidate-sr">{multiple ? "Choose every correct answer" : "Choose one answer"}</legend>
    {multiple && <p className="field-help">Select all that apply.</p>}
    {question.options?.map((o) => <label key={o.id}><input type={multiple ? "checkbox" : "radio"} name={`q-${question.number}`} disabled={disabled}
      checked={selected.has(o.id)} onChange={() => toggle(o.id)}/><MathText copy text={o.text}/></label>)}
    {selected.size > 0 && <button type="button" className="button-small" disabled={disabled} onClick={() => onChange(null)}>Clear answer</button>}
  </fieldset>;
}
