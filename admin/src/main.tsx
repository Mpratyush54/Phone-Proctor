import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import { createBrowserRouter, RouterProvider, Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api } from "./api/client";
import { AuthProvider, useAuth } from "./auth";
import { Login } from "./pages/Login";
import { Home } from "./pages/Home";
import { Exams } from "./pages/Exams";
import { ExamSetup } from "./pages/ExamSetup";
import { safeLogoutUrl } from "./logout";
import { CommandCenter } from "./pages/CommandCenter";
import { LiveDesk } from "./pages/LiveDesk";
import { Review } from "./pages/Review";
import { Appeals } from "./pages/Appeals";
import { PlatformHealth } from "./pages/PlatformHealth";
import { Candidate } from "./pages/Candidate";
import { ProductHome } from "./pages/ProductHome";
import { ObservationDemo } from "./pages/ObservationDemo";
import { AssessmentSetup } from "./pages/AssessmentSetup";
import { Queue } from "./pages/Queue";
import { Privacy } from "./pages/Privacy";
import { Checks } from "./pages/Checks";
import { FindReference } from "./pages/FindReference";
import { Results } from "./pages/Results";
import { StudentDrawer } from "./components/StudentDrawer";
import { CommandPalette, type PaletteItem } from "./components/CommandPalette";
import { EmptyState, ErrorNotice, Icon, Loading, ShellContext, SquareIcon, useMediaQuery, useResource } from "./components/ui";
import { initials, roleLabel } from "./labels";
import { ExamsContext, isOpen, loadAllExams, type Exam } from "./exams";
import "./styles.css";
import { UnsavedGuard, UnsavedProvider } from "./unsaved";
import { examCrumb, isExamsSection, isLiveDeskSection } from "./navigation";

type NavItem = { path: string; label: string; icon: string; permission?: string; match?: (path: string) => boolean };
const navigation: NavItem[] = [
  { path: "/home", label: "Home", icon: "home" },
  { path: "/exams", label: "Exams", icon: "exams", permission: "exam.read", match: isExamsSection },
  { path: "/live", label: "Live desk", icon: "live", permission: "exam.read", match: isLiveDeskSection },
  { path: "/review", label: "Review", icon: "review", permission: "review.annotate" },
  { path: "/appeals", label: "Appeals", icon: "appeals", permission: "review.annotate" },
  { path: "/platform", label: "Platform health", icon: "health", permission: "platform.ops" },
  { path: "/settings/privacy", label: "Privacy", icon: "shield", permission: "privacy.read" },
];
const isActive = (item: NavItem, path: string) => item.match ? item.match(path) : path.startsWith(item.path);


function Guard({ children, perm }: { children: React.ReactNode; perm?: string }) {
  const auth = useAuth(); const location = useLocation();
  if (auth.status === "loading") return <Loading label="Checking your access…"/>;
  if (auth.status === "error") return <main><ErrorNotice error={auth.error} retry={() => void auth.refresh()}/></main>;
  if (auth.status === "anonymous") return <Navigate to="/login" state={{ from: location.pathname }} replace/>;
  if (perm && !auth.can(perm)) return <main><EmptyState large icon="lock" title="Access restricted" description="Your role doesn't include this page. Ask an exam administrator to review your access."/></main>;
  return <>{children}</>;
}

function HelpDialog({ onClose }: { onClose: () => void }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  React.useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return <dialog ref={ref} className="confirm-dialog" aria-labelledby="help-title" onCancel={(e) => { e.preventDefault(); onClose(); }}>
    <h2 id="help-title">Help</h2>
    <p>Phone-Proctor helps invigilators run online exams: prepare an exam, watch candidates on the live desk, and review findings afterwards. Signals are reasons to look closer, never verdicts.</p>
    <ul className="row-list" style={{ marginTop: 16 }}>
      <li><div><strong>Search and go to</strong><small>Jump to any page or open exam</small></div><span className="kbd">{mac ? "⌘" : "Ctrl"}</span><span className="kbd">K</span></li>
      <li><div><strong>Need access?</strong><small>Ask your exam administrator to change your role.</small></div></li>
    </ul>
    <div className="dialog-actions"><button className="button-primary" onClick={onClose}>Done</button></div>
  </dialog>;
}

function Shell() {
  const auth = useAuth(); const location = useLocation(); const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const mobile = useMediaQuery("(max-width: 650px)");
  const sidebarRef = React.useRef<HTMLElement>(null);
  const [online, setOnline] = React.useState(navigator.onLine);
  const [logoutError, setLogoutError] = React.useState<unknown>(null);
  const [loggingOut, setLoggingOut] = React.useState(false);
  const [palette, setPalette] = React.useState(false);
  const [help, setHelp] = React.useState(false);
  const [popover, setPopover] = React.useState<"workspace" | "user" | null>(null);
  const [groupOpen, setGroupOpen] = React.useState(() => { try { return localStorage.getItem("pp.activeExamsOpen") !== "0"; } catch { return true; } });
  const [actionsSlot, setActionsSlot] = React.useState<HTMLElement | null>(null);
  const [pageTitle, setPageTitle] = React.useState<string | null>(null);
  const authenticated = auth.status === "authenticated";
  const exams = useResource<Exam[]>(() => authenticated && auth.can("exam.read") ? loadAllExams() : Promise.resolve([]), [authenticated]);
  const openExams = (exams.data || []).filter(isOpen);
  const visibleNav = navigation.filter((n) => !n.permission || !authenticated || auth.can(n.permission));
  const active = visibleNav.find((n) => isActive(n, location.pathname));
  const workspaceName = auth.staff?.org_name || "Phone-Proctor";
  const person = auth.staff?.name || auth.staff?.email || "Signed-in staff";
  const shell = React.useMemo(() => ({ actions: mobile ? null : actionsSlot, setTitle: setPageTitle }), [mobile, actionsSlot]);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);

  React.useEffect(() => { setMenuOpen(false); setPopover(null); document.querySelector(".workspace-content")?.scrollTo(0, 0); }, [location.pathname]);
  React.useEffect(() => { if (menuOpen && mobile) sidebarRef.current?.querySelector<HTMLButtonElement>(".sidebar-close")?.focus(); }, [menuOpen, mobile]);
  React.useEffect(() => { const update = () => setOnline(navigator.onLine); window.addEventListener("online", update); window.addEventListener("offline", update); return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); }; }, []);
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPalette(true); } };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, []);
  React.useEffect(() => {
    if (!popover) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !(event.target as Element).closest?.(".menu, [data-popover-trigger]")) setPopover(null);
    };
    window.addEventListener("mousedown", close); window.addEventListener("keydown", close);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("keydown", close); };
  }, [popover]);
  React.useEffect(() => { try { localStorage.setItem("pp.activeExamsOpen", groupOpen ? "1" : "0"); } catch { /* preference only */ } }, [groupOpen]);

  async function logout() {
    setLoggingOut(true); setLogoutError(null);
    try {
      const result = await api("/api/v1/auth/logout", { method: "POST", body: "{}" });
      if (result.logout_url) {
        // RP-initiated logout ends the identity provider session too, but only at the provider itself.
        const config = await api("/api/v1/auth/config").catch(() => ({}));
        const target = safeLogoutUrl(result.logout_url, config.idpOrigin);
        if (target) { window.location.assign(target); return; }
      }
      await auth.refresh(); navigate("/login");
    }
    catch (e) { setLogoutError(e); } finally { setLoggingOut(false); }
  }
  function closeDrawer() { setMenuOpen(false); document.querySelector<HTMLButtonElement>(".mobile-menu")?.focus(); }

  const paletteItems: PaletteItem[] = [
    ...visibleNav.map((n) => ({ id: n.path, label: n.label, to: n.path, group: "Go to", icon: n.icon })),
    ...openExams.map((e) => ({ id: "live-" + e.id, label: e.title, to: `/exams/${e.id}`, group: "Active exams", hint: e.code, seed: e.id })),
    ...(exams.data || []).filter((e) => !isOpen(e)).map((e) => ({ id: "setup-" + e.id, label: e.title, to: `/exams/${e.id}/setup`, group: "Other exams", hint: e.code, seed: e.id })),
  ];

  if (location.pathname === "/login") return <><UnsavedGuard/><Login/></>;
  const showTitle = pageTitle && pageTitle !== active?.label;
  const examLink = examCrumb(location.pathname, exams.data || []);
  return <ExamsContext.Provider value={{ exams: exams.data || [], reload: exams.refresh }}><ShellContext.Provider value={shell}>
    <UnsavedGuard/><a className="skip-link" href="#main-content">Skip to content</a>
    <div className="workspace">
      {menuOpen && mobile && <button className="sidebar-scrim" tabIndex={-1} aria-label="Close navigation" onClick={closeDrawer}/>}
      <aside ref={sidebarRef} id="workspace-sidebar" className={`sidebar ${menuOpen ? "sidebar-open" : ""}`} aria-label="Workspace navigation" aria-hidden={mobile && !menuOpen} {...(mobile && !menuOpen ? { inert: "" } : {})} role={mobile && menuOpen ? "dialog" : undefined} aria-modal={mobile && menuOpen ? true : undefined} onKeyDown={(event) => {
        if (!mobile || !menuOpen) return;
        if (event.key === "Escape" && !popover) closeDrawer();
        if (event.key === "Tab") { const items = sidebarRef.current?.querySelectorAll<HTMLElement>('a[href],button:not([disabled])'); if (!items?.length) return; const first = items[0]; const last = items[items.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } }
      }}>
        <button className="icon-button sidebar-close" aria-label="Close navigation" onClick={closeDrawer}><Icon name="close"/></button>
        <div style={{ position: "relative" }}>
          <button className="workspace-switcher" data-popover-trigger aria-haspopup="menu" aria-expanded={popover === "workspace"} onClick={() => setPopover(popover === "workspace" ? null : "workspace")}>
            <span className="brand-mark"><Icon name="shield" size={16}/></span><span className="workspace-name">{workspaceName}</span><Icon name="chevron" size={15}/>
          </button>
          {popover === "workspace" && <div className="menu workspace-menu" role="menu" aria-label="Workspace">
            <p>{authenticated ? `Signed in as ${person}` : "Not signed in"}</p>
            {auth.staff && <p>{auth.staff.roles.map(roleLabel).join(" · ")}</p>}
            <hr/>
            <Link role="menuitem" to="/">Product overview</Link>
            {authenticated && <button role="menuitem" disabled={loggingOut} onClick={() => void logout()}><Icon name="logout" size={16}/>{loggingOut ? "Signing out…" : "Sign out"}</button>}
          </div>}
        </div>
        <button className="sidebar-search" onClick={() => setPalette(true)} aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}><Icon name="search" size={16}/><span>Search</span><span className="kbd" aria-hidden="true">{mac ? "⌘K" : "Ctrl K"}</span></button>
        <nav aria-label="Main">{visibleNav.map((n) => <NavLink key={n.path} to={n.path} className={() => `nav-link ${isActive(n, location.pathname) ? "active" : ""}`} aria-current={isActive(n, location.pathname) ? "page" : undefined}><Icon name={n.icon} size={17}/><span className="nav-label">{n.label}</span></NavLink>)}</nav>
        {authenticated && auth.can("exam.read") && <div className="sidebar-group">
          <button className="sidebar-group-toggle" aria-expanded={groupOpen} aria-controls="active-exams" onClick={() => setGroupOpen(!groupOpen)}><Icon name="chevron" size={14}/>Active exams{openExams.length > 0 && <span className="count">{openExams.length}</span>}</button>
          {groupOpen && <div id="active-exams">{openExams.length ? openExams.slice(0, 12).map((e) => <NavLink key={e.id} to={`/exams/${e.id}`} title={`${e.title} (${e.code})`} className={({ isActive: on }) => `nav-link ${on ? "active" : ""}`}><SquareIcon seed={e.id} label={e.title}/><span className="nav-label">{e.title}</span></NavLink>)
            : <p className="sidebar-group-empty">{exams.loading ? "Loading…" : "No exams are open right now."}</p>}
            {openExams.length > 12 && <Link className="nav-link" to="/live"><span className="nav-label muted">View all {openExams.length}</span></Link>}</div>}
        </div>}
        <div className="sidebar-bottom" style={{ position: "relative" }}>
          <button onClick={() => setHelp(true)}><Icon name="help" size={17}/>Help</button>
          {authenticated && <button className="user-row" data-popover-trigger aria-haspopup="menu" aria-expanded={popover === "user"} onClick={() => setPopover(popover === "user" ? null : "user")}>
            <span className="avatar" aria-hidden="true">{initials(auth.staff?.name, auth.staff?.email)}</span>
            <span><strong>{person}</strong><small>{auth.staff?.email && auth.staff.name ? auth.staff.email : roleLabel(auth.staff?.roles[0] || "")}</small></span>
          </button>}
          {popover === "user" && <div className="menu user-menu" role="menu" aria-label="Account">
            <button role="menuitem" disabled={loggingOut} onClick={() => void logout()}><Icon name="logout" size={16}/>{loggingOut ? "Signing out…" : "Sign out"}</button>
          </div>}
        </div>
      </aside>
      <div className="workspace-body">
        <header className="topbar">
          <button className="icon-button mobile-menu" aria-label="Open navigation" aria-controls="workspace-sidebar" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><Icon name="menu"/></button>
          <nav aria-label="Breadcrumb" style={{ minWidth: 0, flex: 1 }}><ol className="breadcrumb">
            {/* "⌂ Home": the section's icon and name first, no workspace crumb (the sidebar names the workspace). */}
            {active && (showTitle ? <li><Link className="crumb-section" to={active.path}><Icon name={active.icon} size={16}/>{active.label}</Link></li> : <li><span aria-current="page"><Icon name={active.icon} size={16}/>{active.label}</span></li>)}
            {examLink && <li className="crumb-exam"><Link to={examLink.to} title={examLink.label}>{examLink.label}</Link></li>}
            {showTitle && <li><span aria-current="page" className="crumb-page" title={pageTitle!}>{pageTitle}</span></li>}
          </ol></nav>
          <div className="topbar-actions">
            {!online && <span className="connection-label" role="status"><span/>Offline</span>}
            <div className="topbar-actions" ref={setActionsSlot}/>
          </div>
        </header>
        <div className="workspace-content" id="main-content" tabIndex={-1}>
          {!online && <div className="notice notice-warning" role="status"><Icon name="alert"/><span>You're offline. Updates and actions resume when your connection returns.</span></div>}
          <ErrorNotice error={logoutError}/>
          <Routes>
            <Route path="/home" element={<Guard><Home/></Guard>}/>
            <Route path="/exams" element={<Guard perm="exam.read"><Exams/></Guard>}/>
            <Route path="/live" element={<Guard perm="exam.read"><LiveDesk/></Guard>}/>
            <Route path="/exams/:id/setup" element={<Guard perm="exam.read"><ExamSetup/></Guard>}/>
            <Route path="/exams/:id/assessment" element={<Guard perm="exam.write"><AssessmentSetup/></Guard>}/>
            <Route path="/exams/:id/checks" element={<Guard perm="session.read"><Checks/></Guard>}/>
            <Route path="/exams/:id/queue" element={<Guard perm="session.live_view"><Queue/></Guard>}/>
            <Route path="/exams/:id/results" element={<Guard perm="results.mark"><Results/></Guard>}/>
            <Route path="/exams/:id" element={<Guard perm="exam.read"><CommandCenter/></Guard>}/>
            <Route path="/sessions/:id" element={<Guard perm="session.read"><StudentDrawer/></Guard>}/>
            <Route path="/find/:ref" element={<Guard perm="session.read"><FindReference/></Guard>}/>
            <Route path="/review" element={<Guard perm="review.annotate"><Review/></Guard>}/>
            <Route path="/appeals" element={<Guard perm="review.annotate"><Appeals/></Guard>}/>
            <Route path="/platform" element={<Guard perm="platform.ops"><PlatformHealth/></Guard>}/>
            <Route path="/settings/privacy" element={<Guard perm="privacy.read"><Privacy/></Guard>}/>
            <Route path="*" element={<main><EmptyState large title="Page not found" description="This address doesn't match a page in your workspace." action={<Link className="button" to="/home">Go to Home</Link>}/></main>}/>
          </Routes>
        </div>
      </div>
    </div>
    {palette && <CommandPalette items={paletteItems} onClose={() => setPalette(false)}/>}
    {help && <HelpDialog onClose={() => setHelp(false)}/>}
  </ShellContext.Provider></ExamsContext.Provider>;
}

class AppBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <main><EmptyState large icon="alert" title="Something went wrong displaying this page" description="Reload the page to reconnect. Actions you already confirmed are recorded by the server." action={<button onClick={() => window.location.reload()}>Reload</button>}/></main> : this.props.children; }
}
const router = createBrowserRouter([
  { path: "/", element: <ProductHome/> },
  { path: "/demo/observation", element: <ObservationDemo/> },
  { path: "/candidate", element: <Candidate/> },
  { path: "*", element: <AuthProvider><UnsavedProvider><Shell/></UnsavedProvider></AuthProvider> },
]);
createRoot(document.getElementById("root")!).render(<React.StrictMode><AppBoundary><RouterProvider router={router}/></AppBoundary></React.StrictMode>);
