import React from "react";
import { useBlocker } from "react-router-dom";
import { ConfirmDialog } from "./components/ui";
const UnsavedContext = React.createContext<{ set: (id: string, dirty: boolean) => void; dirty: boolean } | null>(null);
export function UnsavedProvider({ children }: { children: React.ReactNode }) {
  const [records, setRecords] = React.useState(new Set<string>());
  const set = React.useCallback((id: string, dirty: boolean) => setRecords((current) => { const next = new Set(current); if (dirty) next.add(id); else next.delete(id); return next; }), []);
  return <UnsavedContext.Provider value={{ set, dirty: records.size > 0 }}>{children}</UnsavedContext.Provider>;
}
export function useUnsavedChanges(dirty: boolean) {
  const id = React.useId(); const context = React.useContext(UnsavedContext); const set = context?.set;
  React.useEffect(() => { set?.(id, dirty); return () => set?.(id, false); }, [id, dirty, set]);
}
export function UnsavedGuard() {
  const context = React.useContext(UnsavedContext);
  const blocker = useBlocker(!!context?.dirty);
  React.useEffect(() => {
    if (!context?.dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, [context?.dirty]);
  return blocker.state === "blocked" ? <ConfirmDialog title="Discard unsaved changes?" description="You have changes that have not been saved. Leave this page only if you want to discard them." confirmLabel="Discard and leave" onCancel={() => blocker.reset()} onConfirm={() => blocker.proceed()}/> : null;
}
