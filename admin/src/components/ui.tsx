import React from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { errorMessage } from "../api/client";
import { statusLabel, statusTone } from "../labels";
import { RefreshGate } from "../refresh-gate";

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    shield: <><path d="m12 3 8 3v6c0 5-8 9-8 9S4 17 4 12V6Z"/><path d="m8 12 3 3 5-6"/></>,
    home: <><path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1Z"/></>,
    exams: <><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 3h6v3H9zM9 11h6M9 15h4"/></>,
    live: <><rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/><circle cx="12" cy="11" r="2"/></>,
    review: <><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 12 3 3 7-7"/></>,
    appeals: <><path d="M4 5h16v12H9l-5 4Z"/><path d="M8 9h8M8 13h5"/></>,
    health: <><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 12h5l2-5 4 10 2-5h5"/></>,
    search: <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>,
    plus: <path d="M12 5v14M5 12h14"/>, arrow: <path d="m9 5 7 7-7 7"/>,
    chevron: <path d="m6 9 6 6 6-6"/>,
    back: <path d="m14 5-7 7 7 7M7 12h14"/>,
    logout: <><path d="M9 4H4v16h5M13 7l5 5-5 5M8 12h11"/></>,
    check: <path d="m5 12 4 4L19 6"/>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/></>,
    alert: <><path d="m12 3 10 18H2Z"/><path d="M12 9v5M12 17v.2"/></>,
    lock: <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></>,
    people: <><circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M17 5a3 3 0 0 1 0 6M17 15a5 5 0 0 1 4 5"/></>,
    help: <><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17v.2"/></>,
    calendar: <><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3v4M16 3v4M4 10h16"/></>,
    phone: <><rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/></>,
    database: <><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/></>,
    box: <><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/></>,
    broadcast: <><circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8"/></>,
    clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
    settings: <><circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M4.6 4.6l2.1 2.1M17.3 17.3l2.1 2.1M2.5 12h3M18.5 12h3M4.6 19.4l2.1-2.1M17.3 6.7l2.1-2.1"/></>,
    flag: <><path d="M5 21V4M5 4h11l-2 4 2 4H5"/></>,
    panel: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></>,
    menu: <path d="M4 6h16M4 12h16M4 18h16"/>, close: <path d="m6 6 12 12M18 6 6 18"/>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.exams}</svg>;
}

/** Shell-provided slots: page actions render in the top bar and the page title becomes the last breadcrumb. */
export const ShellContext = React.createContext<{ actions: HTMLElement | null; setTitle: (title: string | null) => void;
  /** The breadcrumb's slot for the exam workspace (name, code, status chip). */ crumb?: HTMLElement | null } | null>(null);

/** Renders into the top bar's breadcrumb slot (the exam workspace header), or nowhere without a shell. */
export function TopbarCrumb({ children }: { children: React.ReactNode }) {
  const shell = React.useContext(ShellContext);
  return shell?.crumb ? createPortal(children, shell.crumb) : null;
}

export function usePageTitle(title: string | undefined) {
  const shell = React.useContext(ShellContext);
  const setTitle = shell?.setTitle;
  React.useEffect(() => { if (!setTitle || !title) return; setTitle(title); return () => setTitle(null); }, [title, setTitle]);
}

export function TopbarActions({ children }: { children: React.ReactNode }) {
  const shell = React.useContext(ShellContext);
  return shell?.actions ? createPortal(children, shell.actions) : <div className="heading-actions">{children}</div>;
}

/** `crumb` replaces the last breadcrumb when the heading repeats what an earlier crumb already shows. */
export function PageHeader({ eyebrow, title, description, actions, crumb }: { eyebrow?: string; title: string; description?: string; actions?: React.ReactNode; crumb?: string }) {
  usePageTitle(crumb ?? title);
  return <><div className="page-heading"><div>{eyebrow && <p className="eyebrow">{eyebrow}</p>}<h1>{title}</h1>{description && <p className="page-description">{description}</p>}</div></div>{actions && <TopbarActions>{actions}</TopbarActions>}</>;
}

/** A "More" button with a menu of page links, for page actions that don't fit the top bar. */
export function MoreMenu({ label = "More", items }: { label?: string; items: { label: string; to: string }[] }) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key === "Escape") { setOpen(false); ref.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus(); }
        return;
      }
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close); window.addEventListener("keydown", close);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("keydown", close); };
  }, [open]);
  function onKeyDown(event: React.KeyboardEvent) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const links = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = links.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? links.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
    links[next]?.focus();
  }
  if (!items.length) return null;
  return <div className="more-menu" ref={ref}>
    <button aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{label}<Icon name="chevron" size={15}/></button>
    {open && <div className="menu" role="menu" aria-label={label} onKeyDown={onKeyDown}>
      {items.map((item) => <Link key={item.to} role="menuitem" to={item.to} onClick={() => setOpen(false)}>{item.label}</Link>)}
    </div>}
  </div>;
}

export function EmptyState({ icon, title, description, action, large = false }: { icon?: string; title: string; description: string; action?: React.ReactNode; large?: boolean }) {
  return <div className={`empty-state ${large ? "is-large" : ""}`}>{icon && <span className="empty-icon"><Icon name={icon} size={22}/></span>}<h3>{title}</h3><p>{description}</p>{action}</div>;
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return <div className="loading-state" role="status"><span className="spinner" aria-hidden="true"/>{label}</div>;
}

export function ErrorNotice({ error, retry }: { error: unknown; retry?: () => void }) {
  if (!error) return null;
  return <div className="notice notice-error" role="alert"><Icon name="alert"/><span>{errorMessage(error)}</span>{retry && <button className="button-small" onClick={retry}>Try again</button>}</div>;
}

export function Status({ value }: { value: unknown }) {
  const tone = statusTone(value);
  return <span className={`status ${tone === "neutral" ? "" : `status-${tone}`}`}><span aria-hidden="true"/>{statusLabel(value)}</span>;
}

/** Link text that may be long: shows one line and keeps the full text available on hover. */
export function Truncated({ text, max = 80 }: { text: string; max?: number }) {
  const short = text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
  return <span className="truncate" title={text.length > max ? text : undefined}>{short}</span>;
}

export function useResource<T>(load: () => Promise<T>, dependencies: React.DependencyList = []) {
  const resourceKey = JSON.stringify(dependencies);
  const previousKey = React.useRef(resourceKey);
  const [data, setData] = React.useState<T | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [loading, setLoading] = React.useState(true);
  const [revision, setRevision] = React.useState(0);
  const silent = React.useRef(false);
  /** Background refreshes are coalesced while a request is outstanding instead of replacing it. */
  const gate = React.useRef(new RefreshGate());
  const retry = React.useCallback(() => { silent.current = false; gate.current.reset(); setRevision((n) => n + 1); }, []);
  /** Background reload: keeps the current data, loading state and buttons steady. */
  const refresh = React.useCallback(() => { if (gate.current.request()) { silent.current = true; setRevision((n) => n + 1); } }, []);
  React.useEffect(() => {
    if (previousKey.current !== resourceKey) { previousKey.current = resourceKey; setData(null); silent.current = false; }
    const background = silent.current; silent.current = false;
    let active = true;
    gate.current.start();
    if (!background) { setLoading(true); setError(null); }
    load()
      .then((result) => { if (active) { setData(result); setError(null); } })
      .catch((e) => { if (active) setError(e); })
      .finally(() => {
        if (!active) return;
        // The current request always settles the loading state, whether or not it began in the background.
        setLoading(false);
        if (gate.current.finish()) { silent.current = true; setRevision((n) => n + 1); }
      });
    return () => { active = false; gate.current.abandon(); };
  }, [...dependencies, revision]);
  const current = previousKey.current === resourceKey;
  return { data: current ? data : null, error: current ? error : null, loading: loading || !current, retry, refresh, setData };
}

export function ConfirmDialog({ title, description, confirmLabel, busyLabel, busy, onConfirm, onCancel, danger = false, children, confirmDisabled = false }: { title: string; description: string; confirmLabel: string; busyLabel?: string; busy?: boolean; onConfirm: () => void; onCancel: () => void; danger?: boolean; children?: React.ReactNode; confirmDisabled?: boolean }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const id = React.useId();
  React.useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  return <dialog className="confirm-dialog" ref={ref} onCancel={(e) => { e.preventDefault(); if (!busy) onCancel(); }} aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}>
    <h2 id={`${id}-title`}>{title}</h2><p id={`${id}-description`}>{description}</p>{children}
    <div className="dialog-actions"><button disabled={busy} onClick={onCancel}>Cancel</button><button className={danger ? "button-danger" : "button-primary"} disabled={busy || confirmDisabled} onClick={onConfirm}>{busy ? busyLabel || "Working…" : confirmLabel}</button></div>
  </dialog>;
}

/** Stable colour for a record's square icon, derived from its id. */
const tags = ["tag-blue", "tag-green", "tag-orange", "tag-purple", "tag-teal", "tag-pink"];
export function SquareIcon({ seed, label, large = false }: { seed: string; label: string; large?: boolean }) {
  let hash = 0; for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return <span className={`square-icon ${tags[hash % tags.length]} ${large ? "is-large" : ""}`} aria-hidden="true">{(label.trim()[0] || "?").toUpperCase()}</span>;
}

export function useMediaQuery(query: string) {
  const [matches, setMatches] = React.useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  React.useEffect(() => { const list = window.matchMedia(query); const update = () => setMatches(list.matches); update(); list.addEventListener("change", update); return () => list.removeEventListener("change", update); }, [query]);
  return matches;
}
