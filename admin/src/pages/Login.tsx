import React from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { api, setCsrf } from "../api/client";
import { useAuth } from "../auth";
import { ErrorNotice, Icon, Loading, useResource } from "../components/ui";
export function Login() {
  const auth = useAuth(); const navigate = useNavigate(); const location = useLocation();
  const config = useResource<{ developmentLogin: boolean; oidcEnabled?: boolean }>(() => api("/api/v1/auth/config"));
  const [busy, setBusy] = React.useState<"oidc" | "development" | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const destination = (location.state as { from?: string } | null)?.from || "/exams";
  if (auth.status === "authenticated") return <Navigate to={destination.startsWith("/") && !destination.startsWith("//") ? destination : "/exams"} replace/>;
  async function signIn(development = false) {
    setBusy(development ? "development" : "oidc"); setError(null);
    try {
      if (development) { const result = await api("/api/v1/auth/dev-login", { method: "POST", body: "{}" }); setCsrf(result.csrf); await auth.refresh(); navigate(destination, { replace: true }); }
      else { const result = await api(`/api/v1/auth/login?return_to=${encodeURIComponent(destination)}`); const url = new URL(result.url); if (!["http:", "https:"].includes(url.protocol)) throw new Error("The sign-in provider returned an invalid address."); window.location.assign(url.href); }
    } catch (e) { setError(e); setBusy(null); }
  }
  return <div className="login-page"><header><Link className="login-brand" to="/"><span className="brand-mark"><Icon name="shield" size={24}/></span>Phone-Proctor</Link></header>
    <main className="login-card" id="main-content"><section className="login-form"><span className="eyebrow">STAFF WORKSPACE</span><h1>Welcome back.</h1><p className="muted">Sign in to your institution’s exam workspace.</p>
      <ErrorNotice error={error}/><ErrorNotice error={config.error} retry={config.retry}/>
      {config.loading ? <Loading label="Checking sign-in options…"/> : !config.error && <>{config.data?.oidcEnabled !== false ? <><button className="button-primary login-continue" disabled={!!busy || auth.status === "loading"} onClick={() => void signIn()}><Icon name="lock"/>{busy === "oidc" ? "Connecting to your institution…" : "Continue with institution SSO"}<Icon name="arrow"/></button>
      <p className="login-security"><Icon name="shield" size={15}/> Secure institutional sign-in</p></>
      : !config.data?.developmentLogin && <p className="notice notice-warning" role="status">Institution sign-in is not set up for this workspace yet. Contact your exam administrator.</p>}
      {config.data?.developmentLogin && <div className="development-login"><span>Local development</span><p>This workspace uses a local staff account for setup and testing.</p><button disabled={!!busy} onClick={() => void signIn(true)}>{busy === "development" ? "Opening workspace…" : "Open development workspace"}</button></div>}</>}
      <p className="login-caption">Access is limited to staff assigned by your institution. Contact your exam administrator if you need access.</p>
    </section><section className="login-story"><span className="login-story-mark"><Icon name="shield" size={34}/></span><h2>A clearer view.<br/>A fairer review.</h2><p>One place to prepare exams, follow candidate sessions, and review the evidence that needs your attention.</p><div className="login-principle"><Icon name="check"/><span>Every sensitive action requires authorization.</span></div><div className="login-principle"><Icon name="check"/><span>Observation supports a human decision.</span></div></section></main>
    <footer className="login-footer">Phone-Proctor <span>·</span> Exam operations, with care</footer></div>;
}
