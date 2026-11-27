import React from "react";
import { errorMessage } from "../api/client";
export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    shield: <><path d="m12 3 8 3v6c0 5-8 9-8 9S4 17 4 12V6Z"/><path d="m8 12 3 3 5-6"/></>,
    home: <><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M9 21v-8h6v8"/></>,
    exams: <><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 3h6v3H9zM9 11h6M9 15h4"/></>,
    review: <><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 12 3 3 7-7"/></>,
    appeals: <><path d="M4 5h16v12H9l-5 4Z"/><path d="M8 9h8M8 13h5"/></>,
    health: <><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 12h5l2-5 4 10 2-5h5"/></>,
    search: <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>,
    plus: <path d="M12 5v14M5 12h14"/>, arrow: <path d="m9 5 7 7-7 7"/>,
    back: <path d="m14 5-7 7 7 7M7 12h14"/>,
    logout: <><path d="M9 4H4v16h5M13 7l5 5-5 5M8 12h11"/></>,
    check: <path d="m5 12 4 4L19 6"/>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/></>,
    alert: <><path d="m12 3 10 18H2Z"/><path d="M12 9v5M12 17v.2"/></>,
    lock: <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></>,
    people: <><circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M17 5a3 3 0 0 1 0 6M17 15a5 5 0 0 1 4 5"/></>,
    menu: <path d="M4 6h16M4 12h16M4 18h16"/>, close: <path d="m6 6 12 12M18 6 6 18"/>
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.exams}</svg>;
}
export function PageHeader({ eyebrow, title, description, actions }: { eyebrow?: string; title: string; description?: string; actions?: React.ReactNode }) {
  return <div className="page-heading"><div>{eyebrow && <p className="eyebrow">{eyebrow}</p>}<h1>{title}</h1>{description && <p className="page-description">{description}</p>}</div>{actions && <div className="heading-actions">{actions}</div>}</div>;
}
export function EmptyState({ icon = "exams", title, description, action }: { icon?: string; title: string; description: string; action?: React.ReactNode }) {
  return <div className="empty-state"><span className="empty-icon"><Icon name={icon} size={23}/></span><h3>{title}</h3><p>{description}</p>{action}</div>;
}
export function Loading({ label = "Loading…" }: { label?: string }) {
  return <div className="loading-state" role="status"><span className="spinner"/>{label}</div>;
}
export function ErrorNotice({ error, retry }: { error: unknown; retry?: () => void }) {
  if (!error) return null;
  return <div className="notice notice-error" role="alert"><Icon name="alert"/><span>{errorMessage(error)}</span>{retry && <button className="button-small" onClick={retry}>Try again</button>}</div>;
}
export function Status({ value }: { value: unknown }) {
  const label = value == null || value === "" ? "Unknown" : String(value).replaceAll("_", " ").toLowerCase();
  const good = ["ok", "ready", "online", "running", "connected", "active", "accepted", "acked", "acknowledged", "verified", "succeeded"].includes(label);
  const bad = ["down", "failed", "rejected", "expired", "offline", "revoked", "unavailable", "error"].includes(label);
  const warning = ["degraded", "pending", "dispatched", "reconnecting", "memory", "unconfigured", "unverified"].includes(label);
  return <span className={`status ${good ? "status-good" : bad ? "status-bad" : warning ? "status-warning" : ""}`}><span/>{label}</span>;
}
export function useResource<T>(load: () => Promise<T>, dependencies: React.DependencyList = []) {
  const resourceKey = JSON.stringify(dependencies);
  const previousKey = React.useRef(resourceKey);
  const [data, setData] = React.useState<T | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [loading, setLoading] = React.useState(true);
  const [revision, setRevision] = React.useState(0);
  const silent = React.useRef(false);
  const retry = React.useCallback(() => { silent.current = false; setRevision((n) => n + 1); }, []);
  /** Background reload: keeps the current data, loading state and buttons steady. */
  const refresh = React.useCallback(() => { silent.current = true; setRevision((n) => n + 1); }, []);
  React.useEffect(() => {
    if (previousKey.current !== resourceKey) { previousKey.current = resourceKey; setData(null); silent.current = false; }
    const background = silent.current; silent.current = false;
    let active = true;
    if (!background) { setLoading(true); setError(null); }
    load().then((result) => { if (active) { setData(result); setError(null); } }).catch((e) => { if (active) setError(e); }).finally(() => { if (active && !background) setLoading(false); });
    return () => { active = false; };
  }, [...dependencies, revision]);
  const current = previousKey.current === resourceKey;
  return { data: current ? data : null, error: current ? error : null, loading: loading || !current, retry, refresh, setData };
}
export function ConfirmDialog({ title, description, confirmLabel, busy, onConfirm, onCancel, danger = false, children, confirmDisabled = false }: { title: string; description: string; confirmLabel: string; busy?: boolean; onConfirm: () => void; onCancel: () => void; danger?: boolean; children?: React.ReactNode; confirmDisabled?: boolean }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  React.useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog className="confirm-dialog" ref={ref} onCancel={(e) => { e.preventDefault(); if (!busy) onCancel(); }} aria-labelledby="confirm-title"><h2 id="confirm-title">{title}</h2><p>{description}</p>{children}<div className="dialog-actions"><button disabled={busy} onClick={onCancel}>Cancel</button><button className={danger ? "button-danger" : "button-primary"} disabled={busy || confirmDisabled} onClick={onConfirm}>{busy ? "Please wait…" : confirmLabel}</button></div></dialog>;
}
