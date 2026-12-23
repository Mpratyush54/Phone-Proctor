/**
 * system_design (desktop): as admin/src/questions/system_design.tsx (same answer JSON and the same
 * component, connection and section forms), with the diagram drawn on an editable canvas
 * (DiagramCanvas): drag to arrange, Connect to draw arrows. Positions are stored in the diagram
 * (x, y), so the marker sees the layout the candidate made.
 */
import React from "react";
import type { DesignEdge } from "@admin/questions/diagram";
import type { RendererProps } from "@admin/questions/types";
import { DiagramCanvas } from "./DiagramCanvas";
import { addNode, connect, removeNode, type Diagram } from "./diagram-model";

const SECTION_LABELS: Record<string, string> = { requirements: "Requirements", apis: "APIs", dataModel: "Data model", scaling: "Scaling", tradeoffs: "Trade-offs" };
type Design = { diagram: Diagram; sections: Record<string, string>; estimates?: string };

export function SystemDesignQuestion({ question, value, disabled, onChange }: RendererProps) {
  const design: Design = (value as Design | null) ?? { diagram: { nodes: [], edges: [] }, sections: {} };
  const [type, setType] = React.useState(question.componentTypes?.[1] ?? "service");
  const [label, setLabel] = React.useState("");
  const [edge, setEdge] = React.useState<DesignEdge>({ from: "", to: "", label: "", protocol: "" });
  const nodes = design.diagram.nodes, edges = design.diagram.edges;
  const setDiagram = (diagram: Diagram) => onChange({ ...design, diagram });
  function add() {
    if (!label.trim()) return;
    setDiagram(addNode(design.diagram, type, label));
    setLabel("");
  }
  function addEdge() {
    const next = connect(design.diagram, edge.from, edge.to, edge.label ?? "", edge.protocol ?? "");
    if (next !== design.diagram) setDiagram(next);
    setEdge({ from: "", to: "", label: "", protocol: "" });
  }
  return <div className="q-design">
    {question.requirements?.length ? <div><strong>Requirements</strong><ul>{question.requirements.map((r, i) => <li key={i}>{r}</li>)}</ul></div> : null}
    <DiagramCanvas diagram={design.diagram} onChange={setDiagram} disabled={disabled}/>
    <fieldset disabled={disabled} className="q-design-tools"><legend>Components</legend>
      <div className="q-inline"><select aria-label="Component type" value={type} onChange={(e) => setType(e.target.value)}>{question.componentTypes?.map((t) => <option key={t}>{t}</option>)}</select>
        <input aria-label="Component name" placeholder="Name, e.g. URL service" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}/>
        <button type="button" className="button-small" onClick={add}>Add component</button></div>
      <ul className="q-list">{nodes.map((n) => <li key={n.id}>{n.label} <span className="muted">({n.type})</span> <button type="button" className="button-small" onClick={() => setDiagram(removeNode(design.diagram, n.id))}>Remove</button></li>)}</ul>
    </fieldset>
    {nodes.length > 1 && <fieldset disabled={disabled} className="q-design-tools"><legend>Connections</legend>
      <div className="q-inline">
        <select aria-label="From" value={edge.from} onChange={(e) => setEdge({ ...edge, from: e.target.value })}><option value="">From</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</select>
        <select aria-label="To" value={edge.to} onChange={(e) => setEdge({ ...edge, to: e.target.value })}><option value="">To</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}</select>
        <input aria-label="Label" placeholder="Label" maxLength={80} value={edge.label} onChange={(e) => setEdge({ ...edge, label: e.target.value })}/>
        <input aria-label="Protocol" placeholder="Protocol" maxLength={40} value={edge.protocol} onChange={(e) => setEdge({ ...edge, protocol: e.target.value })}/>
        <button type="button" className="button-small" onClick={addEdge}>Add arrow</button></div>
      <ul className="q-list">{edges.map((e, i) => <li key={i}>{nodes.find((n) => n.id === e.from)?.label} → {nodes.find((n) => n.id === e.to)?.label}{e.protocol ? ` (${e.protocol})` : ""}
        <button type="button" className="button-small" onClick={() => setDiagram({ nodes, edges: edges.filter((_, j) => j !== i) })}>Remove</button></li>)}</ul>
    </fieldset>}
    {question.sections?.map((s) => <label key={s}>{SECTION_LABELS[s] ?? s}<textarea rows={4} maxLength={10000} disabled={disabled} value={design.sections[s] ?? ""}
      onChange={(e) => onChange({ ...design, sections: { ...design.sections, [s]: e.target.value } })}/></label>)}
    {question.estimates && <label>Capacity estimates<textarea rows={3} maxLength={5000} disabled={disabled} value={design.estimates ?? ""} onChange={(e) => onChange({ ...design, estimates: e.target.value })}/></label>}
  </div>;
}
