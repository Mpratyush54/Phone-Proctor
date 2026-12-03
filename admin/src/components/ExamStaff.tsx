import React from "react";
import { api } from "../api/client";
import { plural, roleLabel } from "../labels";
import { assignable, EXAM_STAFF_ROLES, groupAssignments, type Assignment, type Person } from "../staff";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, useResource } from "./ui";

/** Exam setup: who is assigned to this exam and in which role. */
export function ExamStaff({ examId, canManage }: { examId: string; canManage: boolean }) {
  const prefix = `/api/v1/exams/${examId}/staff`;
  const staff = useResource<{ items: Assignment[] }>(() => api(prefix), [examId]);
  const [picking, setPicking] = React.useState(false);
  const [role, setRole] = React.useState<string>("invigilator");
  const [userId, setUserId] = React.useState("");
  const people = useResource<{ items: Person[] } | null>(() => picking ? api(`/api/v1/staff?role=${role}`) : Promise.resolve(null), [picking, role]);
  const [removing, setRemoving] = React.useState<{ user_id: string; name: string; role: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  const [notice, setNotice] = React.useState("");
  const rows = staff.data?.items || [];
  const grouped = groupAssignments(rows);
  const options = assignable(people.data?.items || [], rows, role);

  async function assign(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(null); setNotice("");
    try {
      await api(prefix, { method: "POST", body: JSON.stringify({ user_id: userId, role }) });
      const name = people.data?.items.find((p) => p.user_id === userId)?.name || "Staff member";
      setNotice(`${name} is now assigned as ${roleLabel(role).toLowerCase()}.`);
      setUserId(""); setPicking(false); staff.refresh();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  async function remove() {
    if (!removing) return;
    setBusy(true); setError(null); setNotice("");
    try {
      await api(`${prefix}/${encodeURIComponent(removing.user_id)}?role=${encodeURIComponent(removing.role)}`, { method: "DELETE" });
      setNotice(`${removing.name} is no longer assigned as ${roleLabel(removing.role).toLowerCase()}.`);
      setRemoving(null); staff.refresh();
    } catch (err) { setRemoving(null); setError(err); } finally { setBusy(false); }
  }

  return <section className="panel" aria-labelledby="exam-staff-title">
    <div className="panel-heading"><div><h2 id="exam-staff-title">Staff</h2><p>Invigilators and reviewers only see exams they are assigned to. Exam administrators see every exam.</p></div>
      <span className="muted">{staff.data ? plural(grouped.length, "person", "people") : "—"}</span></div>
    <ErrorNotice error={staff.error} retry={staff.retry}/><ErrorNotice error={error}/>
    {notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    {staff.loading && !staff.data ? <Loading label="Loading staff…"/> : grouped.length ? <ul className="row-list staff-list">{grouped.map((person) =>
      <li key={person.user_id}><span className="avatar" aria-hidden="true">{person.name.trim().slice(0, 1).toUpperCase()}</span><div><strong>{person.name}</strong>
        <span className="role-chips">{person.roles.map((r) => <span className="role-chip" key={r}>{roleLabel(r)}
          {canManage && <button type="button" className="role-chip-remove" aria-label={`Remove ${person.name} as ${roleLabel(r).toLowerCase()}`} disabled={busy}
            onClick={() => setRemoving({ user_id: person.user_id, name: person.name, role: r })}><Icon name="close" size={12}/></button>}</span>)}</span></div></li>)}
    </ul> : !staff.error && <EmptyState icon="people" title="No staff assigned yet" description="Invigilators and reviewers only see exams they are assigned to. Assign them here before the exam starts."
      action={canManage && !picking ? <button onClick={() => setPicking(true)}>Assign staff</button> : undefined}/>}
    {canManage && (picking ? <form className="panel-body staff-picker" onSubmit={assign}>
        <label>Role<select value={role} onChange={(e) => { setRole(e.target.value); setUserId(""); }}>
          {EXAM_STAFF_ROLES.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}</select></label>
        <label>Person<select required value={userId} disabled={people.loading} onChange={(e) => setUserId(e.target.value)}>
          <option value="">{people.loading ? "Loading people…" : options.length ? "Choose a person" : "No one else holds this role"}</option>
          {options.map((p) => <option key={p.user_id} value={p.user_id}>{p.name} ({p.email})</option>)}</select></label>
        <div className="staff-picker-actions"><button type="button" disabled={busy} onClick={() => { setPicking(false); setUserId(""); }}>Cancel</button>
          <button className="button-primary" disabled={busy || !userId}>{busy ? "Assigning…" : "Assign"}</button></div>
        <ErrorNotice error={people.error} retry={people.retry}/>
        {!people.loading && !people.error && !options.length && <p className="field-help">Only people who already hold the {roleLabel(role).toLowerCase()} role in your organization can be assigned. Ask your identity administrator to add the role.</p>}
      </form> : grouped.length > 0 && <div className="panel-footer"><button onClick={() => setPicking(true)}><Icon name="plus" size={15}/>Assign staff</button></div>)}
    {removing && <ConfirmDialog title={`Remove ${removing.name} as ${roleLabel(removing.role).toLowerCase()}?`}
      description={`${removing.name} will no longer see this exam in that role. If they hold no other role on it, the exam disappears from their console.`}
      confirmLabel="Remove" busyLabel="Removing…" busy={busy} danger onConfirm={() => void remove()} onCancel={() => setRemoving(null)}/>}
  </section>;
}
