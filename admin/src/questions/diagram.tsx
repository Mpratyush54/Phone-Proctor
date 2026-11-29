import React from "react";

export type DesignNode = { id: string; type: string; label: string; x?: number; y?: number };
export type DesignEdge = { from: string; to: string; label?: string; protocol?: string };
const W = 150, H = 54;

/** Where each node is drawn: its own position, else a grid. */
export function layout(nodes: DesignNode[]) {
  return new Map(nodes.map((n, i) => [n.id, { x: n.x ?? 20 + (i % 4) * 200, y: n.y ?? 20 + Math.floor(i / 4) * 120 }]));
}

/** A system-design diagram as SVG (candidate's editor preview and the marker's view). Text is rendered as text. */
export function DiagramSvg({ nodes, edges }: { nodes: DesignNode[]; edges: DesignEdge[] }) {
  const at = layout(nodes);
  const width = Math.max(400, ...[...at.values()].map((p) => p.x + W + 20));
  const height = Math.max(160, ...[...at.values()].map((p) => p.y + H + 20));
  return <svg className="q-diagram" viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={`Diagram with ${nodes.length} components and ${edges.length} connections`}>
    <defs><marker id="q-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="currentColor"/></marker></defs>
    {edges.map((e, i) => {
      const a = at.get(e.from), b = at.get(e.to);
      if (!a || !b) return null;
      const x1 = a.x + W / 2, y1 = a.y + H / 2, x2 = b.x + W / 2, y2 = b.y + H / 2;
      const text = [e.label, e.protocol].filter(Boolean).join(" · ");
      return <g key={i}><line x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor" strokeWidth="1.5" markerEnd="url(#q-arrow)"/>
        {text && <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle" fontSize="11">{text}</text>}</g>;
    })}
    {nodes.map((n) => { const p = at.get(n.id)!; return <g key={n.id}>
      <rect x={p.x} y={p.y} width={W} height={H} rx={n.type === "db" || n.type === "storage" ? 18 : 6} className={`q-node q-node-${n.type}`}/>
      <text x={p.x + W / 2} y={p.y + 22} textAnchor="middle" fontSize="13" fontWeight="600">{n.label.slice(0, 22)}</text>
      <text x={p.x + W / 2} y={p.y + 40} textAnchor="middle" fontSize="11" opacity="0.7">{n.type}</text></g>; })}
  </svg>;
}
