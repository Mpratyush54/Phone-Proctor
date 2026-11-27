import React from "react";
import { api, ApiError, setCsrf } from "./api/client";
export interface Staff { user_id: string; org_id: string; roles: string[]; permissions: string[]; csrf: string; name?: string; email?: string; org_name?: string; }
type AuthState = { status: "loading" | "authenticated" | "anonymous" | "error"; staff: Staff | null; error: unknown; refresh: () => Promise<void>; can: (permission: string) => boolean; };
const AuthContext = React.createContext<AuthState | null>(null);

/** /me may not carry a display name; look the signed-in person up in the staff directory when allowed. */
async function withProfile(me: Staff): Promise<Staff> {
  if (me.name || me.email) return me;
  if (!me.permissions.some((p) => p === "review.annotate" || p === "exam.write")) return me;
  for (const role of ["reviewer", "exam_admin", "lead_invigilator", "invigilator"].filter((r) => me.roles.includes(r))) {
    try {
      const result: { items: { user_id: string; name?: string; email?: string }[] } = await api(`/api/v1/staff?role=${role}`);
      const self = result.items.find((row) => row.user_id === me.user_id);
      if (self) return { ...me, name: self.name || undefined, email: self.email || undefined };
    } catch { /* the directory is optional; initials fall back to the email or a neutral mark */ }
  }
  return me;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = React.useState<AuthState["status"]>("loading");
  const [staff, setStaff] = React.useState<Staff | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const refresh = React.useCallback(async () => {
    setStatus("loading"); setError(null);
    try {
      const result: Staff = await api("/api/v1/me"); setCsrf(result.csrf); setStaff(result); setStatus("authenticated");
      const profiled = await withProfile(result);
      if (profiled !== result) setStaff((current) => current?.user_id === profiled.user_id ? profiled : current);
    }
    catch (e) { setStaff(null); setCsrf(""); if (e instanceof ApiError && e.status === 401) setStatus("anonymous"); else { setError(e); setStatus("error"); } }
  }, []);
  React.useEffect(() => {
    void refresh();
    const expire = () => { setCsrf(""); setStaff(null); setStatus("anonymous"); };
    window.addEventListener("session-expired", expire);
    return () => window.removeEventListener("session-expired", expire);
  }, [refresh]);
  const can = React.useCallback((permission: string) => !!staff?.permissions.includes(permission), [staff]);
  return <AuthContext.Provider value={{ status, staff, error, refresh, can }}>{children}</AuthContext.Provider>;
}
export function useAuth() { const value = React.useContext(AuthContext); if (!value) throw new Error("AuthProvider missing"); return value; }
