import React from "react";
import type { RendererProps } from "./types";

/** handwritten: the paired phone sends photos; the laptop only shows how many arrived. */
export function HandwrittenQuestion({ question }: RendererProps) {
  const images = question.images ?? 0;
  return <div className="notice" role="status"><span>Write your answer on paper, then photograph it with your paired phone: open the Phone-Proctor app on the phone and choose question {question.number + 1}.
    <br/><strong>{images ? `${images} of ${question.maxImages} photo${images === 1 ? "" : "s"} received.` : "No photo received yet."}</strong> This page updates by itself.</span></div>;
}
