import React from "react";
import { api } from "../api/client";
import { ErrorNotice, Icon, Loading, PageHeader, Status, useResource } from "../components/ui";
import { plural } from "../labels";
type View = { exams: number; sessions: number; agents_online: number; checks: Record<string, unknown>; event_partitioning?: boolean; kafka?: boolean };
const labels: Record<string, string> = { postgres: "Database", redis: "Presence service", object: "Evidence storage", livekit: "Live observation", fanout: "Event delivery", source: "Presence source", redis_ttl_s: "Presence lifetime" };
export function PlatformHealth() {
  const view = useResource<View>(() => api("/api/v1/platform/view"));
  const [lastUpdated, setLastUpdated] = React.useState("");
  React.useEffect(() => { if (view.data && !view.loading) setLastUpdated(new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })); }, [view.data, view.loading]);
  return <main><PageHeader title="Platform health" description="Whether each service is ready for a live exam. No candidate details are shown here." actions={<button disabled={view.loading} onClick={view.retry}><Icon name="refresh" size={16}/>{view.loading ? "Checking…" : "Check again"}</button>}/>
    <ErrorNotice error={view.error} retry={view.retry}/>{view.loading && !view.data ? <Loading label="Checking service status…"/> : view.data && <>
    <div className="overview-strip"><div><span className="overview-label">Exams</span><strong>{view.data.exams}</strong></div><div><span className="overview-label">Candidate sessions</span><strong>{view.data.sessions}</strong></div><div><span className="overview-label">Laptops online</span><strong>{view.data.agents_online}</strong></div><div><span className="overview-label">Last checked</span><strong style={{ fontSize: 15 }}>{lastUpdated || "Checking…"}</strong></div></div>
    <section className="panel"><div className="panel-heading"><h2>Services</h2><span className="muted">{view.loading ? "Checking…" : "Latest report from the server"}</span></div><div className="service-list">{Object.entries(view.data.checks || {}).map(([key, value]) => <div className="service-row" key={key}><span className="record-icon"><Icon name={key === "livekit" ? "review" : "health"}/></span><div><strong>{labels[key] || key.replaceAll("_", " ")}</strong>{value === "memory" && <p className="field-help">Using temporary storage. Set up the database before running a real exam.</p>}{value === "unconfigured" && <p className="field-help">This service isn't set up yet.</p>}</div>{typeof value === "number" ? <span className="muted">{plural(value, "second")}</span> : <Status value={value}/>}</div>)}</div></section><p className="workspace-footnote">Any service that is not set up or not healthy needs attention before a live exam.</p>
    </>}
  </main>;
}
