import React from "react";
import { api } from "../api/client";
import { ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
type View = { exams: number; sessions: number; agents_online: number; checks: Record<string, unknown>; event_partitioning?: boolean; kafka?: boolean };
const labels: Record<string, string> = { postgres: "Database", redis: "Presence service", object: "Evidence storage", livekit: "Live observation", fanout: "Event delivery", source: "Presence source", redis_ttl_s: "Presence lifetime" };
export function PlatformHealth() {
  const view = useResource<View>(() => api("/api/v1/platform/view"));
  const [lastUpdated, setLastUpdated] = React.useState("");
  React.useEffect(() => { if (view.data && !view.loading) setLastUpdated(new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })); }, [view.data, view.loading]);
  return <main><PageHeader eyebrow="OPERATIONS" title="System health" description="Service availability across your platform. Candidate identities stay private." actions={<button disabled={view.loading} onClick={view.retry}><Icon name="refresh" size={16}/>{view.loading ? "Checking…" : "Refresh status"}</button>}/>
    <ErrorNotice error={view.error} retry={view.retry}/>{view.loading && !view.data ? <Loading label="Checking service status…"/> : view.data && <>
    <div className="overview-strip"><div><span className="overview-label">Exams</span><strong>{view.data.exams}</strong></div><div><span className="overview-label">Sessions</span><strong>{view.data.sessions}</strong></div><div><span className="overview-label">Agents online</span><strong>{view.data.agents_online}</strong></div><div className="overview-note"><Icon name="health"/><p>Last checked<br/><span>{lastUpdated || "Checking…"}</span></p></div></div>
    <section className="panel"><div className="panel-heading"><h2>Service status</h2><span className="muted">{view.loading ? "Refreshing…" : "Most recent server report"}</span></div><div className="service-list">{Object.entries(view.data.checks || {}).map(([key, value]) => <div className="service-row" key={key}><span className="record-icon"><Icon name={key === "livekit" ? "review" : "health"}/></span><div><strong>{labels[key] || key.replaceAll("_", " ")}</strong>{value === "memory" && <p className="field-help">Using temporary storage. Configure the database before running a real exam.</p>}{value === "unconfigured" && <p className="field-help">This service has not been configured.</p>}</div>{typeof value === "number" ? <span className="mono">{value} seconds</span> : <Status value={value}/>}</div>)}</div></section><p className="workspace-footnote">Service reports reflect the latest check. An unconfigured or degraded service requires operator attention before a live exam.</p>
    </>}
  </main>;
}
