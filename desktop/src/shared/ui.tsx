import React from "react";

/** The console's icons (admin/src/components/ui.tsx), the subset the candidate screens use. */
export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    shield: <><path d="m12 3 8 3v6c0 5-8 9-8 9S4 17 4 12V6Z"/><path d="m8 12 3 3 5-6"/></>,
    check: <path d="m5 12 4 4L19 6"/>,
    alert: <><path d="m12 3 10 18H2Z"/><path d="M12 9v5M12 17v.2"/></>,
    lock: <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></>,
    phone: <><rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/></>,
    clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/></>,
    exams: <><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 3h6v3H9zM9 11h6M9 15h4"/></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.exams}</svg>;
}

/** admin/src/components/ui.tsx ConfirmDialog, unchanged. */
export function ConfirmDialog({ title, description, confirmLabel, busyLabel, busy, onConfirm, onCancel, danger = false, children, confirmDisabled = false }: { title: string; description: string; confirmLabel: string; busyLabel?: string; busy?: boolean; onConfirm: () => void; onCancel: () => void; danger?: boolean; children?: React.ReactNode; confirmDisabled?: boolean }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const id = React.useId();
  React.useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open && typeof dialog.showModal === "function") dialog.showModal(); return () => dialog?.close?.(); }, []);
  return <dialog className="confirm-dialog" ref={ref} onCancel={(e) => { e.preventDefault(); if (!busy) onCancel(); }} aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}>
    <h2 id={`${id}-title`}>{title}</h2><p id={`${id}-description`}>{description}</p>{children}
    <div className="dialog-actions"><button disabled={busy} onClick={onCancel}>Cancel</button><button className={danger ? "button-danger" : "button-primary"} disabled={busy || confirmDisabled} onClick={onConfirm}>{busy ? busyLabel || "Working…" : confirmLabel}</button></div>
  </dialog>;
}
