import React from "react";
import { latexToMathML, splitMath } from "../../../server/src/questions/text";
import type { Block } from "../../../server/src/questions/model";

/**
 * Text with inline \( … \) and display \[ … \] math. The math goes through the shared sanitiser
 * (only the allowed LaTeX subset; every text node escaped) and renders as MathML; plain text is
 * rendered as text, never as HTML.
 */
export function MathText({ text, as = "span", copy }: { text: string; as?: "span" | "p" | "div"; copy?: boolean }) {
  const parts = splitMath(text);
  const Tag = as;
  return <Tag {...(copy ? { "data-assessment-copy": true } : {})} className="q-text">{parts.map((part, i) => "math" in part
    // eslint-disable-next-line react/no-danger -- MathML built by the sanitising converter from an allow-listed subset; all text escaped.
    ? <span key={i} className={part.display ? "q-math-display" : "q-math"} dangerouslySetInnerHTML={{ __html: latexToMathML(part.math, part.display) }}/>
    : <React.Fragment key={i}>{part.text}</React.Fragment>)}</Tag>;
}

/** Rich content blocks: paragraphs, headings, lists, math, code, tables and embedded images. */
export function RichContent({ blocks }: { blocks?: Block[] }) {
  if (!blocks?.length) return null;
  return <div className="q-content" data-assessment-copy>{blocks.map((b, i) => {
    switch (b.type) {
      case "paragraph": return <MathText key={i} as="p" text={b.text}/>;
      case "heading": return <h3 key={i}><MathText text={b.text}/></h3>;
      case "list": { const L = b.ordered ? "ol" : "ul"; return <L key={i}>{b.items.map((item, j) => <li key={j}><MathText text={item}/></li>)}</L>; }
      // eslint-disable-next-line react/no-danger -- sanitised MathML, see MathText.
      case "math": return <div key={i} className="q-math-display" dangerouslySetInnerHTML={{ __html: latexToMathML(b.latex, true) }}/>;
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
