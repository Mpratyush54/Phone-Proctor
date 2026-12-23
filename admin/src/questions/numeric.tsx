import React from "react";
import type { RendererProps } from "./types";

/** numeric (and math in numeric mode): a number as typed, with the unit shown. */
export function NumericQuestion({ question, value, disabled, onChange }: RendererProps) {
  const text = ((value as { value?: string } | null)?.value) ?? "";
  return <label className="q-inline">Your answer<span className="q-inline"><input inputMode="decimal" disabled={disabled} value={text} maxLength={100}
    onChange={(e) => onChange(e.target.value.trim() ? { value: e.target.value } : null)}/>{question.unit && <span className="muted">{question.unit}</span>}</span></label>;
}
