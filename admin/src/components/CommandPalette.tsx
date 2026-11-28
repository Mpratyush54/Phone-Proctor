import React from "react";
import { useNavigate } from "react-router-dom";
import { Icon, SquareIcon } from "./ui";
import { parseReference } from "../labels";

export type PaletteItem = { id: string; label: string; to: string; group: string; icon?: string; hint?: string; seed?: string };

/** Keyboard-first navigation: type to filter, arrows to move, Enter to open, Esc to close. */
export function CommandPalette({ items, onClose }: { items: PaletteItem[]; onClose: () => void }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const navigate = useNavigate();
  const [query, setQuery] = React.useState("");
  const [index, setIndex] = React.useState(0);
  const listId = React.useId();
  React.useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  const q = query.trim().toLowerCase();
  // A candidate reference read out from the exam page ("C2599F2D") opens that candidate.
  const reference = parseReference(query);
  const lookup: PaletteItem[] = reference ? [{ id: "ref-" + reference, label: `Candidate with reference ${reference}`, to: `/find/${reference}`, group: "Candidate reference", icon: "search" }] : [];
  const results = [...lookup, ...items.filter((item) => !q || (item.label + " " + (item.hint || "")).toLowerCase().includes(q))].slice(0, 30);
  React.useEffect(() => { setIndex(0); }, [query]);
  function open(item: PaletteItem | undefined) { if (!item) return; onClose(); navigate(item.to); }
  function onKey(event: React.KeyboardEvent) {
    if (event.key === "ArrowDown") { event.preventDefault(); setIndex((i) => Math.min(results.length - 1, i + 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
    else if (event.key === "Enter") { event.preventDefault(); open(results[index]); }
  }
  React.useEffect(() => { document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" }); }, [index, listId]);
  let lastGroup = "";
  return <dialog ref={ref} className="palette" aria-label="Search and go to" onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === ref.current) onClose(); }}>
    <div className="palette-input"><Icon name="search" size={17}/>
      <input autoFocus role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={results[index] ? `${listId}-${index}` : undefined}
        aria-autocomplete="list" placeholder="Search pages, exams or a candidate reference…" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey}/>
    </div>
    {results.length ? <ul id={listId} role="listbox" aria-label="Results">{results.map((item, i) => {
      const header = item.group !== lastGroup ? <li role="presentation" className="palette-group" key={"g-" + item.group}>{item.group}</li> : null;
      lastGroup = item.group;
      return <React.Fragment key={item.id}>{header}<li id={`${listId}-${i}`} role="option" aria-selected={i === index} onMouseMove={() => setIndex(i)} onClick={() => open(item)}>
        {item.seed ? <SquareIcon seed={item.seed} label={item.label}/> : <Icon name={item.icon || "arrow"} size={17}/>}<span>{item.label}</span>{item.hint && <small>{item.hint}</small>}</li></React.Fragment>;
    })}</ul> : <p className="palette-empty">No pages or exams match “{query}”.</p>}
    <div className="palette-footer" aria-hidden="true"><span><span className="kbd">↑</span> <span className="kbd">↓</span> to move</span><span><span className="kbd">Enter</span> to open</span><span><span className="kbd">Esc</span> to close</span></div>
  </dialog>;
}
