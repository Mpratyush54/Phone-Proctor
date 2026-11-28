import React from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { api, setCsrf } from "../api/client";
import { useAuth } from "../auth";
import { ErrorNotice, Icon, Loading, useResource } from "../components/ui";

const safe = (path: string) => path.startsWith("/") && !path.startsWith("//") ? path : "/home";

export function Login() {
  const auth = useAuth(); const navigate = useNavigate(); const location = useLocation();
  const config = useResource<{ developmentLogin: boolean; oidcEnabled?: boolean }>(() => api("/api/v1/auth/config"));
  const [busy, setBusy] = React.useState<"oidc" | "development" | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const destination = safe((location.state as { from?: string } | null)?.from || "/home");
  if (auth.status === "authenticated") return <Navigate to={destination} replace/>;
  async function signIn(development = false) {
    setBusy(development ? "development" : "oidc"); setError(null);
    try {
      if (development) { const result = await api("/api/v1/auth/dev-login", { method: "POST", body: "{}" }); setCsrf(result.csrf); await auth.refresh(); navigate(destination, { replace: true }); }
      else { const result = await api(`/api/v1/auth/login?return_to=${encodeURIComponent(destination)}`); const url = new URL(result.url); if (!["http:", "https:"].includes(url.protocol)) throw new Error("The sign-in provider returned an invalid address."); window.location.assign(url.href); }
    } catch (e) { setError(e); setBusy(null); }
  }
  const sso = config.data?.oidcEnabled === true;
  const dev = config.data?.developmentLogin === true;
  return <div className="login-page">
    <header><Link className="login-brand" to="/"><span className="brand-mark"><Icon name="shield" size={18}/></span>Phone-Proctor</Link></header>
    <main className="login-card" id="main-content">
      <section className="login-form" aria-label="Sign in">
        <ErrorNotice error={error}/><ErrorNotice error={config.error} retry={config.retry}/>
        {config.loading ? <Loading label="Checking sign-in options…"/> : !config.error && <div className="login-actions">
          {sso && <button className="button-primary" disabled={!!busy || auth.status === "loading"} onClick={() => void signIn()}>{busy === "oidc" ? "Connecting to your institution…" : "Sign in with your institution"}</button>}
          {sso && dev && <hr className="login-divider"/>}
          {dev && <button className={sso ? "" : "button-primary"} disabled={!!busy} onClick={() => void signIn(true)}>{busy === "development" ? "Signing in…" : "Continue with development account"}</button>}
          {dev && <p className="field-help">Development sign-in is only available on this local server.</p>}
          {!sso && !dev && <div className="notice notice-warning" role="status"><Icon name="alert"/><span>Institution sign-in isn't set up for this workspace yet. Contact your exam administrator.</span></div>}
        </div>}
        <p className="login-legal">Access is limited to staff your institution has assigned to exams. Sign-ins and sensitive actions are recorded for audit.</p>
      </section>
      <section className="login-story">
        <h1>Welcome to Phone-Proctor.</h1>
        <p>Prepare online exams, supervise candidates live, and review what happened — with every decision left to people.</p>
        <p>Signals point you to moments worth a closer look. They never decide an outcome.</p>
      </section>
    </main>
    <footer className="login-footer"><span>© {new Date().getFullYear()} Phone-Proctor</span><Link to="/">Product overview</Link><span>Candidates: open your exam in the installed Phone-Proctor app.</span></footer>
  </div>;
}
