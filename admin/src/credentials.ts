/** Candidate sign-in credentials in the console: the one-time batch view, its CSV and printable slips. */

export type SignInStatus = { issued: boolean; issued_at: string | null; locked_until: string | null };
export type IssuedCredential = { enrollment_id: string; user_id: string; display_name: string; password: string };
export type CredentialBatch = { exam: { id: string; title: string; code: string }; items: IssuedCredential[] };

/** Roster column wording. */
export function signInLabel(status: SignInStatus | undefined, now = Date.now()): string {
  if (!status) return "—";
  if (!status.issued) return "Not issued";
  if (status.locked_until && Date.parse(status.locked_until) > now) {
    return `Locked until ${new Date(status.locked_until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
  }
  return "Issued";
}

/** One CSV field: quoted when needed, and a leading formula character neutralised for spreadsheets. */
function field(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function credentialsCsv(batch: CredentialBatch, server: string): string {
  const rows = [["User ID", "Name", "Password", "Exam", "Server address"],
    ...batch.items.map((item) => [item.user_id, item.display_name, item.password, batch.exam.title, server])];
  return rows.map((row) => row.map(field).join(",")).join("\r\n") + "\r\n";
}

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A self-contained printable page: one cut-out slip per candidate. No scripts. */
export function credentialSlipsHtml(batch: CredentialBatch, server: string): string {
  const title = escapeHtml(batch.exam.title);
  const slips = batch.items.map((item) => `<section class="slip">
  <p class="exam">${title}</p>
  <p class="name">${escapeHtml(item.display_name)}</p>
  <dl>
    <dt>User ID</dt><dd class="mono">${escapeHtml(item.user_id)}</dd>
    <dt>Password</dt><dd class="mono">${escapeHtml(item.password)}</dd>
    <dt>Server address</dt><dd class="mono">${escapeHtml(server)}</dd>
  </dl>
  <p class="help">Open the Phone-Proctor app on your laptop and sign in with this User ID and password. Capitals don't matter. Keep this slip private.</p>
</section>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign-in slips · ${title}</title>
<style>
  body { margin: 16px; font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #111; background: #fff; }
  .sheet { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .slip { border: 1px dashed #777; border-radius: 6px; padding: 12px 14px; break-inside: avoid; page-break-inside: avoid; }
  .exam { margin: 0; font-size: 12px; color: #444; }
  .name { margin: 2px 0 8px; font-weight: 600; font-size: 16px; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 0 0 8px; }
  dt { color: #444; } dd { margin: 0; }
  .mono { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 16px; letter-spacing: 0.04em; }
  .help { margin: 0; font-size: 12px; color: #444; }
  .note { margin: 0 0 12px; color: #444; }
  @media print { body { margin: 0; } .note { display: none; } }
</style>
</head>
<body>
<p class="note">Print this page, cut along the dashed lines and hand each candidate their own slip. These passwords are not shown again.</p>
<div class="sheet">
${slips}
</div>
</body>
</html>
`;
}
