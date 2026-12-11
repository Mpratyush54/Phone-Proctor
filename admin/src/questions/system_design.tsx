import React from "react";
import { DiagramSvg, type DesignEdge, type DesignNode } from "./diagram";
import type { RendererProps } from "./types";

const SECTION_LABELS: Record<string, string> = { requirements: "Requirements", apis: "APIs", dataModel: "Data model", scaling: "Scaling", tradeoffs: "Trade-offs" };
type Design = { diagram: { nodes: DesignNode[]; edges: DesignEdge[] }; sections: Record<string, string>; estimates?: string };

/**
 * system_design (high-level design): a diagram of components (client, service, db, cache, queue,
 * load balancer…) and labelled arrows, plus written sections. Stored as structured JSON
 * (answer.schema.json), marked by staff with a rubric.
 */
export function SystemDesignQuestion({ question, value, disabled, onChange }: RendererProps) {
  const design: Design = (value as Design | null) ?? { diagram: { nodes: [], edges: [] }, sections: {} };
  const [type, setType] = React.useState(question.componentTypes?.[1] ?? "service");
  const [label, setLabel] = React.useState("");
  const [edge, setEdge] = React.useState<DesignEdge>({ from: "", to: "", label: "", protocol: "" });
  const save = (next: Design) => onChange(next);
  const nodes = design.diagram.nodes, edges = design.diagram.edges;
  function addNode() {
    if (!label.trim()) return;
    let n = nodes.length + 1; while (nodes.some((x) => x.id === `n${n}`)) n++;
    save({ ...design, diagram: { nodes: [...nodes, { id: `n${n}`, type, label: label.trim() }], edges } });
    setLabel("");
  }
  const removeNode = (id: string) => save({ ...design, diagram: { nodes: nodes.filter((x) => x.id !== id), edges: edges.filter((e) => e.from !== id && e.to !== id) } });
  function addEdge() {
    if (!edge.from || !edge.to || edge.from === edge.to) return;
    save({ ...design, diagram: { nodes, edges: [...edges, { from: edge.from, to: edge.to, ...(edge.label ? { label: edge.label } : {}), ...(edge.protocol ? { protocol: edge.protocol } : {}) }] } });
    setEdge({ from: "", to: "", label: "", protocol: "" });
  }
  return <div className="q-design">
    {question.requirements?.length ? <div><strong>Requirements</strong><ul>{question.requirements.map((r, i) => <li key={i}>{r}</li>)}</ul></div> : null}
    <DiagramSvg nodes={nodes} edges={edges}/>
    <fieldset disabled={disabled} className="q-design-tools"><legend>Components</legend>
      <div className="q-inline"><select aria-label="Component type" value={type} onChange={(e) => setType(e.target.value)}>{question.componentTypes?.map((t) => <option key={t}>{t}</option>)}</select>
        <input aria-label="Component name" placeholder="Name, e.g. URL service" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)}/>
        <button type="button" className="button-small" onClick={addNode}>Add component</button></div>
      <ul className="q-list">{nodes.map((n) => <li key={n.id}>{n.label} <span className="muted">({n.type})</span> <button type="button" className="button-small" onClick={() => removeNode(n.id)}>Remove</button></li>)}</ul>
    </fieldset>
    {nodes.length > 1 && <fieldset disabled={disabled} className="q-design-tools"><legend>Connections</legend>
      <div className="q-inline">
        <select aria-label="From" value={edge.from} onChange={(e) => setEdge({ ...edge, from: e.target.value })}><option value="">From</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</select>
        <select aria-label="To" value={edge.to} onChange={(e) => setEdge({ ...edge, to: e.target.value })}><option value="">To</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</select>
        <input aria-label="Label" placeholder="Label" maxLength={80} value={edge.label} onChange={(e) => setEdge({ ...edge, label: e.target.value })}/>
        <input aria-label="Protocol" placeholder="Protocol" maxLength={40} value={edge.protocol} onChange={(e) => setEdge({ ...edge, protocol: e.target.value })}/>
        <button type="button" className="button-small" onClick={addEdge}>Add arrow</button></div>
      <ul className="q-list">{edges.map((e, i) => <li key={i}>{nodes.find((n) => n.id === e.from)?.label} → {nodes.find((n) => n.id === e.to)?.label}{e.protocol ? ` (${e.protocol})` : ""}
        <button type="button" className="button-small" onClick={() => save({ ...design, diagram: { nodes, edges: edges.filter((_, j) => j !== i) } })}>Remove</button></li>)}</ul>
    </fieldset>}
    {question.sections?.map((s) => <label key={s}>{SECTION_LABELS[s] ?? s}<textarea rows={4} maxLength={10000} disabled={disabled} value={design.sections[s] ?? ""}
      onChange={(e) => save({ ...design, sections: { ...design.sections, [s]: e.target.value } })}/></label>)}
    {question.estimates && <label>Capacity estimates<textarea rows={3} maxLength={5000} disabled={disabled} value={design.estimates ?? ""} onChange={(e) => save({ ...design, estimates: e.target.value })}/></label>}
  </div>;
}
