/**
 * The system-design diagram as the answer stores it (contracts/v1/schemas/answer.schema.json:
 * system_design.diagram): at most 60 nodes and 120 edges, node ids [A-Za-z0-9_-]{1,40}, positions
 * 0..5000, labels up to 80 characters. Pure functions; the canvas only calls these.
 */
import type { DesignEdge, DesignNode } from "@admin/questions/diagram";

export type Diagram = { nodes: DesignNode[]; edges: DesignEdge[] };
export const NODE_W = 150, NODE_H = 54;
export const MAX_NODES = 60, MAX_EDGES = 120, MAX_POS = 5000;
export const NODE_TYPES = ["client", "service", "db", "cache", "queue", "lb", "cdn", "storage", "external"] as const;

export const clampPos = (v: number) => Math.round(Math.min(MAX_POS, Math.max(0, Number.isFinite(v) ? v : 0)));

/** Where a node is drawn: its own position, else the grid the marker's view also uses. */
export function position(nodes: DesignNode[], index: number) {
  const n = nodes[index];
  return { x: n.x ?? 20 + (index % 4) * 200, y: n.y ?? 20 + Math.floor(index / 4) * 120 };
}

/** The first grid cell no node covers, for a new component. */
export function freeSpot(nodes: DesignNode[]) {
  const taken = nodes.map((_, i) => position(nodes, i));
  for (let cell = 0; cell < 400; cell++) {
    const spot = { x: 20 + (cell % 4) * 200, y: 20 + Math.floor(cell / 4) * 120 };
    if (!taken.some((p) => Math.abs(p.x - spot.x) < NODE_W && Math.abs(p.y - spot.y) < NODE_H)) return spot;
  }
  return { x: 20, y: 20 };
}

export function addNode(d: Diagram, type: string, label: string): Diagram {
  const text = label.trim().slice(0, 80);
  if (!text || d.nodes.length >= MAX_NODES || !(NODE_TYPES as readonly string[]).includes(type)) return d;
  let n = d.nodes.length + 1;
  while (d.nodes.some((x) => x.id === `n${n}`)) n++;
  return { ...d, nodes: [...d.nodes, { id: `n${n}`, type, label: text, ...freeSpot(d.nodes) }] };
}

/** Every node gets an explicit position (so a later move of one node does not shift the others). */
function pinned(d: Diagram): DesignNode[] {
  return d.nodes.map((n, i) => (n.x === undefined || n.y === undefined ? { ...n, ...position(d.nodes, i) } : n));
}

export function moveNode(d: Diagram, id: string, x: number, y: number): Diagram {
  return { ...d, nodes: pinned(d).map((n) => (n.id === id ? { ...n, x: clampPos(x), y: clampPos(y) } : n)) };
}

export function removeNode(d: Diagram, id: string): Diagram {
  return { nodes: d.nodes.filter((n) => n.id !== id), edges: d.edges.filter((e) => e.from !== id && e.to !== id) };
}

export function connect(d: Diagram, from: string, to: string, label = "", protocol = ""): Diagram {
  if (!from || !to || from === to || d.edges.length >= MAX_EDGES) return d;
  if (!d.nodes.some((n) => n.id === from) || !d.nodes.some((n) => n.id === to)) return d;
  if (d.edges.some((e) => e.from === from && e.to === to && (e.label ?? "") === label && (e.protocol ?? "") === protocol)) return d;
  return { ...d, edges: [...d.edges, { from, to, ...(label ? { label: label.slice(0, 80) } : {}), ...(protocol ? { protocol: protocol.slice(0, 40) } : {}) }] };
}

/** The point where the segment from the centre of a box towards (tx, ty) leaves the box. */
export function boxExit(x: number, y: number, tx: number, ty: number) {
  const cx = x + NODE_W / 2, cy = y + NODE_H / 2;
  const dx = tx - cx, dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(dx === 0 ? Infinity : (NODE_W / 2) / Math.abs(dx), dy === 0 ? Infinity : (NODE_H / 2) / Math.abs(dy));
  return { x: cx + dx * scale, y: cy + dy * scale };
}
