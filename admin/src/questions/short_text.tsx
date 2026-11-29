import React from "react";
import type { RendererProps } from "./types";

const words = (text: string) => (text.trim().match(/S+/g) ?? []).length;

/** short_text, long_text and math in manual mode. */
export function TextQuestion({ question, value, disabled, onChange }: RendererProps) {
  const text = ((value as { text?: string } | null)?.text) ?? "";
  const long = question.type !== "short_text";
  const limit = question.wordLimit;
  const set = (t: string) => onChange(t.trim() ? { text: t } : null);
  return <label>Your answer{long
    ? <textarea rows={9} disabled={disabled} value={text} maxLength={20000} onChange={(e) => set(e.target.value)}/>
    : <input disabled={disabled} value={text} maxLength={question.maxLength ?? 500} onChange={(e) => set(e.target.value)}/>}
    {limit && <span className={words(text) > limit ? "field-error" : "field-help"}>{words(text)} of {limit} words</span>}</label>;
}
