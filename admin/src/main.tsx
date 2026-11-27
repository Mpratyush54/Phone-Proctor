import React from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api } from "./api/client";
import { AuthProvider, useAuth } from "./auth";
import { Login } from "./pages/Login";
import { Exams } from "./pages/Exams";
import { ExamSetup } from "./pages/ExamSetup";
import { CommandCenter } from "./pages/CommandCenter";
import { Review } from "./pages/Review";
import { Appeals } from "./pages/Appeals";
import { PlatformHealth } from "./pages/PlatformHealth";
import { Candidate } from "./pages/Candidate";
import { ProductHome } from "./pages/ProductHome";
import { ObservationDemo } from "./pages/ObservationDemo";
import { AssessmentSetup } from "./pages/AssessmentSetup";
import { StudentDrawer } from "./components/StudentDrawer";
import { EmptyState, ErrorNotice, Icon, Loading } from "./components/ui";
import "./styles.css";
import { UnsavedGuard, UnsavedProvider } from "./unsaved";
const navigation = [
  { path: "/exams", label: "Exams", icon: "exams", permission: "exam.read" },
  { path: "/review", label: "Evidence review", icon: "review", permission: "review.annotate" },
  { path: "/appeals", label: "Appeals", icon: "appeals", permission: "review.annotate" },
  { path: "/platform", label: "System health", icon: "health", permission: "platform.ops" },
];
function Guard({ children, perm }: { children: React.ReactNode; perm?: string }) {
  const auth = useAuth(); const location = useLocation();
  if (auth.status === "loading") return <Loading label="Checking your access…"/>;
  if (auth.status === "error") return <main><ErrorNotice error={auth.error} retry={() => void auth.refresh()}/></main>;
  if (auth.status === "anonymous") return <Navigate to="/login" state={{ from: location.pathname }} replace/>;
  if (perm && !auth.can(perm)) return <main><EmptyState icon="lock" title="Access restricted" description="Your current role does not include this workspace. Ask an exam administrator to review your access."/></main>;
  return <>{children}</>;
}
function Shell() {
  const auth = useAuth(); const location = useLocation(); const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [mobile, setMobile] = React.useState(() => window.matchMedia("(max-width: 650px)").matches);
  const sidebarRef = React.useRef<HTMLElement>(null);
  const [online, setOnline] = React.useState(navigator.onLine);
  const [logoutError, setLogoutError] = React.useState<unknown>(null);
  const [loggingOut, setLoggingOut] = React.useState(false);
  React.useEffect(() => { setMenuOpen(false); document.querySelector(".workspace-content")?.scrollTo(0, 0); }, [location.pathname]);
  React.useEffect(() => { const query = window.matchMedia("(max-width: 650px)"); const update = () => setMobile(query.matches); query.addEventListener("change", update); return () => query.removeEventListener("change", update); }, []);
  React.useEffect(() => { if (menuOpen && mobile) sidebarRef.current?.querySelector<HTMLButtonElement>(".sidebar-close")?.focus(); }, [menuOpen, mobile]);
  React.useEffect(() => { const update = () => setOnline(navigator.onLine); window.addEventListener("online", update); window.addEventListener("offline", update); return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); }; }, []);
  const active = navigation.find((n) => location.pathname.startsWith(n.path));
  async function logout() {
    setLoggingOut(true); setLogoutError(null);
    try { await api("/api/v1/auth/logout", { method: "POST", body: "{}" }); await auth.refresh(); navigate("/login"); }
    catch (e) { setLogoutError(e); } finally { setLoggingOut(false); }
  }
  return <><UnsavedGuard/><a className="skip-link" href="#main-content">Skip to content</a>
    {location.pathname === "/login" ? <Login/> : <div className="workspace">
      {menuOpen && <button className="sidebar-scrim" tabIndex={-1} aria-label="Dismiss navigation overlay" onClick={() => setMenuOpen(false)}/>}
      <aside ref={sidebarRef} className={`sidebar ${menuOpen ? "sidebar-open" : ""}`} aria-label="Workspace navigation" aria-hidden={mobile && !menuOpen} {...(mobile && !menuOpen ? { inert: "" } : {})} role={mobile && menuOpen ? "dialog" : undefined} aria-modal={mobile && menuOpen ? true : undefined} onKeyDown={(event) => {
        if (!mobile || !menuOpen) return;
        if (event.key === "Escape") { setMenuOpen(false); document.querySelector<HTMLButtonElement>(".mobile-menu")?.focus(); }
        if (event.key === "Tab") { const items = sidebarRef.current?.querySelectorAll<HTMLElement>('a[href],button:not([disabled])'); if (!items?.length) return; const first = items[0]; const last = items[items.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } }
      }}>
        <button className="icon-button sidebar-close" aria-label="Close navigation" onClick={() => { setMenuOpen(false); document.querySelector<HTMLButtonElement>(".mobile-menu")?.focus(); }}><Icon name="close"/></button>
        <NavLink className="workspace-brand" to="/exams"><span className="brand-mark"><Icon name="shield" size={21}/></span><span>Phone-Proctor<span className="brand-caption">Exam operations</span></span></NavLink>
        <div className="sidebar-section-label">Workspace</div>
        <nav>{navigation.filter((n) => auth.status !== "authenticated" || auth.can(n.permission)).map((n) => <NavLink key={n.path} to={n.path} className={({ isActive }) => `nav-link ${isActive ? "active" : ""}`}><Icon name={n.icon}/><span>{n.label}</span></NavLink>)}</nav>
        <div className="sidebar-principle"><span className="principle-icon"><Icon name="shield" size={16}/></span><strong>Observation, with care.</strong><p>Signals support human review. They never decide a candidate’s outcome.</p></div>
        <div className="sidebar-bottom"><div className="workspace-context"><span className="avatar">{auth.staff ? "ST" : "PP"}</span><span><strong>{auth.staff ? "Staff workspace" : "Phone-Proctor"}</strong><small>{auth.staff?.roles.join(" · ").replaceAll("_", " ") || "Sign in to continue"}</small></span></div>{auth.status === "authenticated" && <button className="logout-button" disabled={loggingOut} onClick={() => void logout()}><Icon name="logout"/>{loggingOut ? "Signing out…" : "Sign out"}</button>}</div>
      </aside>
      <div className="workspace-body"><header className="topbar"><div className="topbar-title"><button className="icon-button mobile-menu" aria-label="Open navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}><Icon name="menu"/></button><Icon name={active?.icon || "exams"}/><span>{active?.label || "Session details"}</span><span className="topbar-divider">/</span><span className="muted">Workspace</span></div><span className={`connection-label ${!online ? "offline" : ""}`}><span/>{online ? "Network available" : "Offline"}</span></header>
        <div className="workspace-content" id="main-content" tabIndex={-1}>{!online && <div className="notice notice-warning" role="status">You are offline. Updates and actions will resume when your connection returns.</div>}<ErrorNotice error={logoutError}/><Routes>
          <Route path="/exams" element={<Guard perm="exam.read"><Exams/></Guard>}/>
          <Route path="/exams/:id/setup" element={<Guard perm="exam.read"><ExamSetup/></Guard>}/>
          <Route path="/exams/:id/assessment" element={<Guard perm="exam.write"><AssessmentSetup/></Guard>}/>
          <Route path="/exams/:id" element={<Guard perm="exam.read"><CommandCenter/></Guard>}/>
          <Route path="/sessions/:id" element={<Guard perm="session.read"><StudentDrawer/></Guard>}/>
          <Route path="/review" element={<Guard perm="review.annotate"><Review/></Guard>}/>
          <Route path="/appeals" element={<Guard perm="review.annotate"><Appeals/></Guard>}/>
          <Route path="/platform" element={<Guard perm="platform.ops"><PlatformHealth/></Guard>}/>
          <Route path="*" element={<main><EmptyState title="Page not found" description="This address does not belong to a Phone-Proctor workspace." action={<NavLink className="button" to="/exams">Go to exams</NavLink>}/></main>}/>
        </Routes></div>
      </div>
    </div>}
  </>;
}
class AppBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <main><EmptyState icon="alert" title="The workspace could not be displayed" description="Reload the page to reconnect. Accepted actions remain recorded by the server." action={<button onClick={() => window.location.reload()}>Reload workspace</button>}/></main> : this.props.children; }
}
const router = createBrowserRouter([
  { path: "/", element: <ProductHome/> },
  { path: "/demo/observation", element: <ObservationDemo/> },
  { path: "/candidate", element: <Candidate/> },
  { path: "*", element: <AuthProvider><UnsavedProvider><Shell/></UnsavedProvider></AuthProvider> },
]);
createRoot(document.getElementById("root")!).render(<React.StrictMode><AppBoundary><RouterProvider router={router}/></AppBoundary></React.StrictMode>);
