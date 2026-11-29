import React from "react";
import { MathText } from "./content";
import type { RendererProps } from "./types";

/** ordering: move items up and down; the initial order is the candidate's shuffled order. */
export function OrderingQuestion({ question, value, disabled, onChange }: RendererProps) {
  const ids = ((value as { order?: string[] } | null)?.order) ?? question.items?.map((i) => i.id) ?? [];
  const byId = new Map(question.items?.map((i) => [i.id, i]));
  const move = (at: number, by: -1 | 1) => { const next = [...ids]; [next[at], next[at + by]] = [next[at + by], next[at]]; onChange({ order: next }); };
  return <ol className="q-ordering">{ids.map((id, at) => <li key={id}><MathText copy text={byId.get(id)?.text ?? ""}/>
    <span className="q-tools"><button type="button" className="button-small" disabled={disabled || at === 0} aria-label="Move up" onClick={() => move(at, -1)}>Up</button>
      <button type="button" className="button-small" disabled={disabled || at === ids.length - 1} aria-label="Move down" onClick={() => move(at, 1)}>Down</button></span></li>)}
    {value === null && <p className="field-help">Put the items in order, then they are saved (moving any item saves the whole order).</p>}</ol>;
}
