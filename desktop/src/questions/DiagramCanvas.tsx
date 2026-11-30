/**
 * The system-design (HLD) diagram canvas: components are boxes the candidate drags into place
 * (mouse, pen or touch) or moves with the arrow keys; "Connect" draws an arrow from one component to
 * another. Everything is plain SVG drawn from the answer's diagram JSON (diagram-model.ts); text is
 * rendered as text. A drag commits once, on release, so autosave sees one change per move.
 */
import React from "react";
import "./editors.css";
import type { DesignNode } from "@admin/questions/diagram";
import { boxExit, clampPos, connect, moveNode, NODE_H, NODE_W, position, removeNode, type Diagram } from "./diagram-model";

type Drag = { id: string; pointer: number; startX: number; startY: number; originX: number; originY: number; scale: number; moved: boolean };

export function DiagramCanvas({ diagram, onChange, disabled }: { diagram: Diagram; onChange: (next: Diagram) => void; disabled?: boolean }) {
  const svg = React.useRef<SVGSVGElement>(null);
  // The drag lives in a ref: pointer events can arrive faster than React renders, and a release
  // that follows the last move before a render must still see where the component went.
  const dragging = React.useRef<Drag & { x?: number; y?: number }>();
  const [drag, setDrag] = React.useState<Drag>();
  const [live, setLive] = React.useState<{ id: string; x: number; y: number }>();
  const [selected, setSelected] = React.useState<string>();
  const [connecting, setConnecting] = React.useState(false);
  const [source, setSource] = React.useState<string>();
  const nodes = diagram.nodes, edges = diagram.edges;
  const at = (n: DesignNode, i: number) => (live && live.id === n.id ? live : position(nodes, i));
  const places = new Map(nodes.map((n, i) => [n.id, at(n, i)]));
  const width = Math.max(760, ...[...places.values()].map((p) => p.x + NODE_W + 40));
  const height = Math.max(420, ...[...places.values()].map((p) => p.y + NODE_H + 40));

  function pick(id: string) {
    if (disabled) return;
    if (connecting) {
      if (!source) { setSource(id); return; }
      if (source !== id) onChange(connect(diagram, source, id));
      setSource(undefined);
      setConnecting(false);
      return;
    }
    setSelected(id);
  }

  function down(event: React.PointerEvent, n: DesignNode, i: number) {
    if (disabled || connecting) return;
    const p = position(nodes, i);
    const rect = svg.current?.getBoundingClientRect();
    // Screen pixels to diagram units (the SVG scales to the column's width).
    const scale = rect && rect.width > 0 ? width / rect.width : 1;
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    dragging.current = { id: n.id, pointer: event.pointerId, startX: event.clientX, startY: event.clientY, originX: p.x, originY: p.y, scale, moved: false };
    setDrag(dragging.current);
    setSelected(n.id);
  }
  function move(event: React.PointerEvent) {
    const d = dragging.current;
    if (!d || event.pointerId !== d.pointer) return;
    const dx = (event.clientX - d.startX) * d.scale, dy = (event.clientY - d.startY) * d.scale;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    d.moved = true;
    d.x = clampPos(d.originX + dx);
    d.y = clampPos(d.originY + dy);
    setLive({ id: d.id, x: d.x, y: d.y });
  }
  function up(event: React.PointerEvent) {
    const d = dragging.current;
    if (!d || event.pointerId !== d.pointer) return;
    dragging.current = undefined;
    if (d.moved && d.x !== undefined && d.y !== undefined) onChange(moveNode(diagram, d.id, d.x, d.y));
    setDrag(undefined);
    setLive(undefined);
  }
  function key(event: React.KeyboardEvent, n: DesignNode, i: number) {
    if (disabled) return;
    const step = event.shiftKey ? 50 : 10;
    const p = position(nodes, i);
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (moves[event.key]) {
      event.preventDefault();
      onChange(moveNode(diagram, n.id, p.x + moves[event.key][0], p.y + moves[event.key][1]));
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onChange(removeNode(diagram, n.id));
      setSelected(undefined);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      pick(n.id);
    }
  }

  return <div className="q-canvas">
    <div className="q-tools">
      <button type="button" className={connecting ? "button-small active" : "button-small"} aria-pressed={connecting} disabled={disabled || nodes.length < 2}
        onClick={() => { setConnecting(!connecting); setSource(undefined); }}>{connecting ? "Cancel connecting" : "Connect"}</button>
      <span className="field-help" role="status">{connecting
        ? source ? `Now choose where the arrow from ${nodes.find((n) => n.id === source)?.label} goes.` : "Choose the component the arrow starts from."
        : "Drag components to arrange them, or select one and use the arrow keys. Delete removes the selected component."}</span>
    </div>
    <svg ref={svg} className="q-diagram q-diagram-canvas" viewBox={`0 0 ${width} ${height}`} width="100%" role="group"
      aria-label={`Design canvas with ${nodes.length} components and ${edges.length} connections`}
      onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <defs>
        <pattern id="q-grid" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="currentColor" strokeOpacity="0.06"/></pattern>
        <marker id="q-canvas-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="currentColor"/></marker>
      </defs>
      <rect width={width} height={height} fill="url(#q-grid)" onPointerDown={() => setSelected(undefined)}/>
      {edges.map((e, i) => {
        const a = places.get(e.from), b = places.get(e.to);
        if (!a || !b) return null;
        const start = boxExit(a.x, a.y, b.x + NODE_W / 2, b.y + NODE_H / 2);
        const end = boxExit(b.x, b.y, a.x + NODE_W / 2, a.y + NODE_H / 2);
        const text = [e.label, e.protocol].filter(Boolean).join(" · ");
        return <g key={i} className="q-edge"><line x1={start.x} y1={start.y} x2={end.x} y2={end.y} stroke="currentColor" strokeWidth="1.5" markerEnd="url(#q-canvas-arrow)"/>
          {text && <text x={(start.x + end.x) / 2} y={(start.y + end.y) / 2 - 6} textAnchor="middle" fontSize="11">{text}</text>}</g>;
      })}
      {nodes.map((n, i) => {
        const p = places.get(n.id)!;
        const state = n.id === source ? " q-node-source" : n.id === selected ? " q-node-selected" : "";
        return <g key={n.id} className={`q-canvas-node${state}`} tabIndex={disabled ? -1 : 0} role="button" data-node={n.id}
          aria-label={`${n.label} (${n.type}) at ${Math.round(p.x)}, ${Math.round(p.y)}`}
          style={{ cursor: disabled ? "default" : connecting ? "crosshair" : drag?.id === n.id ? "grabbing" : "grab", touchAction: "none" }}
          onPointerDown={(event) => down(event, n, i)} onClick={() => pick(n.id)} onKeyDown={(event) => key(event, n, i)}>
          <rect x={p.x} y={p.y} width={NODE_W} height={NODE_H} rx={n.type === "db" || n.type === "storage" ? 18 : 6} className={`q-node q-node-${n.type}`}/>
          <text x={p.x + NODE_W / 2} y={p.y + 22} textAnchor="middle" fontSize="13" fontWeight="600">{n.label.slice(0, 22)}</text>
          <text x={p.x + NODE_W / 2} y={p.y + 40} textAnchor="middle" fontSize="11" opacity="0.7">{n.type}</text>
        </g>;
      })}
    </svg>
  </div>;
}
