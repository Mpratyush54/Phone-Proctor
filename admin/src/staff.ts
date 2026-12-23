/** Exam staff assignments: pure helpers for the Exam setup "Staff" section. */

export const EXAM_STAFF_ROLES = ["invigilator", "lead_invigilator", "exam_admin", "reviewer"] as const;
export type ExamStaffRole = typeof EXAM_STAFF_ROLES[number];
export type Assignment = { user_id: string; role: string; name?: string };
export type Person = { user_id: string; name: string; email: string };
export type AssignedPerson = { user_id: string; name: string; roles: string[] };

/** One entry per person, roles in the fixed order above, people sorted by name. */
export function groupAssignments(rows: Assignment[]): AssignedPerson[] {
  const people = new Map<string, AssignedPerson>();
  for (const row of rows) {
    const person = people.get(row.user_id) ?? { user_id: row.user_id, name: row.name || "Staff member " + row.user_id.slice(0, 8), roles: [] };
    if (!person.roles.includes(row.role)) person.roles.push(row.role);
    people.set(row.user_id, person);
  }
  const order = (role: string) => { const index = (EXAM_STAFF_ROLES as readonly string[]).indexOf(role); return index < 0 ? 99 : index; };
  return [...people.values()]
    .map((person) => ({ ...person, roles: [...person.roles].sort((a, b) => order(a) - order(b)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** People holding a role who are not yet assigned to this exam in that role. */
export function assignable(candidates: Person[], rows: Assignment[], role: string): Person[] {
  const taken = new Set(rows.filter((row) => row.role === role).map((row) => row.user_id));
  return candidates.filter((person) => !taken.has(person.user_id));
}
