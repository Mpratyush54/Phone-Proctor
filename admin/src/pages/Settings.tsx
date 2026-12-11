import { Link, Navigate, NavLink, Route, Routes } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { EmptyState, ErrorNotice, Loading, PageHeader, useResource } from "../components/ui";
import { roleLabel } from "../labels";
import { EXAM_STAFF_ROLES } from "../staff";
import { settingsPages } from "../navigation";
import { Privacy } from "./Privacy";
import { PlatformHealth } from "./PlatformHealth";
import "./workspace.css";

type StaffRow = { user_id: string; name?: string; email?: string };

/** Everyone in the institution with a staff role, and their roles (read only; roles come from the identity provider or provisioning). */
export function StaffDirectory() {
  const staff = useResource<Map<string, { name: string; email: string; roles: string[] }>>(async () => {
    const people = new Map<string, { name: string; email: string; roles: string[] }>();
    for (const role of EXAM_STAFF_ROLES) {
      const result: { items: StaffRow[] } = await api(`/api/v1/staff?role=${role}`);
      for (const row of result.items) {
        const person = people.get(row.user_id) ?? { name: row.name || row.email || "Staff member " + row.user_id.slice(0, 8), email: row.email ?? "", roles: [] };
        person.roles.push(role);
        people.set(row.user_id, person);
      }
    }
    return people;
  });
  const rows = [...(staff.data?.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  return <main>
    <PageHeader title="Staff" description="Everyone in your institution with a staff role. Assign people to an exam in that exam's Setup, step 4."/>
    <section className="panel">
      <ErrorNotice error={staff.error} retry={staff.retry}/>
      {staff.loading ? <Loading label="Loading staff…"/> : rows.length ? <div className="table-scroll"><table><thead><tr><th>Name</th><th>Email</th><th>Roles</th></tr></thead>
        <tbody>{rows.map((person) => <tr key={person.email + person.name}><td>{person.name}</td><td className="muted">{person.email}</td><td>{person.roles.map(roleLabel).join(", ")}</td></tr>)}</tbody></table></div>
        : !staff.error && <EmptyState title="No staff yet" description="Staff appear here once they have signed in with a role."/>}
    </section>
  </main>;
}

/** Settings (administrators): Privacy, Staff and Platform health, each shown to the roles that can use it. */
export function Settings() {
  const auth = useAuth();
  const pages = settingsPages(auth.can);
  if (!pages.length) return <main><EmptyState large icon="lock" title="Settings are for administrators" description="Your role doesn't include any settings. Ask an exam administrator if you need access." action={<Link className="button" to="/exams">Go to Exams</Link>}/></main>;
  const allowed = new Set<string>(pages.map((page) => page.id));
  return <>
    <nav className="workspace-tabs" aria-label="Settings sections">
      {pages.map((page) => <NavLink key={page.id} to={`/settings/${page.id}`} className={({ isActive }) => `workspace-tab ${isActive ? "active" : ""}`}>{page.label}</NavLink>)}
    </nav>
    <div className="workspace-tab-content">
      <Routes>
        <Route index element={<Navigate to={`/settings/${pages[0].id}`} replace/>}/>
        {allowed.has("privacy") && <Route path="privacy" element={<Privacy/>}/>}
        {allowed.has("staff") && <Route path="staff" element={<StaffDirectory/>}/>}
        {allowed.has("platform") && <Route path="platform" element={<PlatformHealth/>}/>}
        <Route path="*" element={<main><EmptyState large icon="lock" title="Not available" description="This setting isn't part of your role."/></main>}/>
      </Routes>
    </div>
  </>;
}
