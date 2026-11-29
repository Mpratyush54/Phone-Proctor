import React from "react";
import { MathText } from "./content";
import type { RendererProps } from "./types";

/** match: each left item gets one right item (drop-downs work with keyboard and screen readers). */
export function MatchQuestion({ question, value, disabled, onChange }: RendererProps) {
  const pairs = ((value as { pairs?: Record<string, string> } | null)?.pairs) ?? {};
  const set = (left: string, right: string) => {
    const next = { ...pairs };
    for (const [l, r] of Object.entries(next)) if (r === right) delete next[l];
    if (right) next[left] = right; else delete next[left];
    onChange(Object.keys(next).length ? { pairs: next } : null);
  };
  return <div className="q-match">{question.left?.map((l) => <label key={l.id} className="q-match-row"><MathText copy text={l.text}/>
    <select disabled={disabled} value={pairs[l.id] ?? ""} onChange={(e) => set(l.id, e.target.value)}>
      <option value="">Choose a match</option>{question.right?.map((r) => <option key={r.id} value={r.id}>{r.text}</option>)}</select></label>)}</div>;
}
