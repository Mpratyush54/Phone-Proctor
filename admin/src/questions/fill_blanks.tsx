import React from "react";
import { MathText } from "./content";
import type { RendererProps } from "./types";

/** fill_blanks: the text with an input for each blank. */
export function BlanksQuestion({ question, value, disabled, onChange }: RendererProps) {
  const count = question.segments?.filter((s) => typeof s !== "string").length ?? 0;
  const blanks = ((value as { blanks?: string[] } | null)?.blanks) ?? Array.from({ length: count }, () => "");
  const set = (i: number, text: string) => { const next = [...blanks]; next[i] = text; onChange(next.some((b) => b.trim()) ? { blanks: next } : null); };
  return <p className="q-blanks">{question.segments?.map((s, i) => typeof s === "string" ? <MathText key={i} copy text={s}/>
    : <input key={i} aria-label={`Blank ${s.blank + 1}`} className="q-blank" disabled={disabled} maxLength={200} value={blanks[s.blank] ?? ""} onChange={(e) => set(s.blank, e.target.value)}/>)}</p>;
}
