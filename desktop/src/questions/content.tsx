/**
 * Rich question content for the exam window: as admin/src/questions/content.tsx, with math typeset
 * by KaTeX (bundled with its fonts; no network). The shared allow-list (server/src/questions/text.ts)
 * still decides what LaTeX is accepted: anything outside the subset is shown as plain text and never
 * reaches KaTeX; KaTeX runs with `trust: false` (no \href, \url, \html… even if the list grew). If
 * KaTeX cannot typeset an accepted fragment, the shared MathML rendering is used.
 */
import React from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import { latexIssue, latexToMathML, splitMath } from "../../../server/src/questions/text";
import type { Block } from "../../../server/src/questions/model";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Typeset one fragment; the result is safe HTML (KaTeX escapes text; disallowed input is escaped text). */
export function typeset(latex: string, display: boolean): string {
  if (latexIssue(latex)) return `<span class="q-math-raw">${esc(latex)}</span>`;
  try {
    return katex.renderToString(latex, { displayMode: display, throwOnError: true, trust: false, strict: "ignore", output: "htmlAndMathml", maxSize: 20, maxExpand: 200 });
  } catch {
    return latexToMathML(latex, display);
  }
}

export function MathText({ text, as = "span", copy }: { text: string; as?: "span" | "p" | "div"; copy?: boolean }) {
  const parts = splitMath(text);
  const Tag = as;
  return <Tag {...(copy ? { "data-assessment-copy": true } : {})} className="q-text">{parts.map((part, i) => "math" in part
    // eslint-disable-next-line react/no-danger -- KaTeX output for an allow-listed fragment (trust off), or escaped text.
    ? <span key={i} className={part.display ? "q-math-display" : "q-math"} dangerouslySetInnerHTML={{ __html: typeset(part.math, part.display) }}/>
    : <React.Fragment key={i}>{part.text}</React.Fragment>)}</Tag>;
}

export function RichContent({ blocks }: { blocks?: Block[] }) {
  if (!blocks?.length) return null;
  return <div className="q-content" data-assessment-copy>{blocks.map((b, i) => {
    switch (b.type) {
      case "paragraph": return <MathText key={i} as="p" text={b.text}/>;
      case "heading": return <h3 key={i}><MathText text={b.text}/></h3>;
      case "list": { const L = b.ordered ? "ol" : "ul"; return <L key={i}>{b.items.map((item, j) => <li key={j}><MathText text={item}/></li>)}</L>; }
      // eslint-disable-next-line react/no-danger -- see MathText.
      case "math": return <div key={i} className="q-math-display" dangerouslySetInnerHTML={{ __html: typeset(b.latex, true) }}/>;
      case "code": return <pre key={i} className="q-code"><code>{b.text}</code></pre>;
      case "table": return <div key={i} className="table-scroll"><table className="q-table">
        {b.header && <thead><tr>{b.header.map((h, j) => <th key={j}><MathText text={h}/></th>)}</tr></thead>}
        <tbody>{b.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}><MathText text={cell}/></td>)}</tr>)}</tbody></table></div>;
      // Images are data: URIs embedded in the paper (validated by the server): no external fetch.
      case "image": return /^data:image\/(png|jpeg|gif|webp);base64,/.test(b.src) ? <img key={i} className="q-image" src={b.src} alt={b.alt} width={b.width}/> : null;
      default: return null;
    }
  })}</div>;
}
