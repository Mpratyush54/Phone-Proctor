import { Link } from "react-router-dom";
import React from "react";
import type { Snapshot } from "../stream";
import { EmptyState, Icon, Status } from "./ui";
const CELL = 156; const OVERSCAN = 3;
export function LiveGrid({ sessions }: { sessions: Snapshot["sessions"] }) {
  const ref = React.useRef<HTMLDivElement>(null); const [width, setWidth] = React.useState(800); const [scroll, setScroll] = React.useState(0);
  React.useEffect(() => { const el = ref.current; if (!el) return; const ro = new ResizeObserver(() => setWidth(el.clientWidth || 800)); ro.observe(el); return () => ro.disconnect(); }, []);
  const cols = Math.max(1, Math.floor(width / 230)); const rows = Math.ceil(sessions.length / cols);
  const startRow = Math.max(0, Math.floor(scroll / CELL) - OVERSCAN); const endRow = Math.min(rows, startRow + Math.ceil(480 / CELL) + OVERSCAN * 2);
  if (!sessions.length) return <EmptyState icon="people" title="Waiting for candidates" description="Sessions appear here after candidates redeem their enrollment tokens and connect their devices."/>;
  return <div ref={ref} className="grid-window" style={{ height: Math.min(480, rows * CELL), overflow: "auto", position: "relative" }} onScroll={(e) => setScroll(e.currentTarget.scrollTop)} aria-label="Candidate sessions">
    <div style={{ height: rows * CELL, position: "relative" }}><div className="live-grid" style={{ position: "absolute", top: startRow * CELL, left: 0, right: 0, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {sessions.slice(startRow * cols, endRow * cols).map((s) => <Link className="session-cell" key={s.session_id} to={`/sessions/${s.session_id}`}><div className="session-cell-title"><span className="avatar">{String(s.display_name || "C").slice(0, 2).toUpperCase()}</span><strong>{String(s.display_name || "Candidate")}</strong><Icon name="arrow" size={14}/></div><div className="session-states"><Status value={s.lifecycle}/><Status value={s.connectivity}/></div><span className="cell-caption">{s.thumbnail_available ? "Snapshot available" : "No snapshot available"}<span>Attention: {String(s.attention || "unknown")}</span></span></Link>)}
    </div></div>
  </div>;
}
