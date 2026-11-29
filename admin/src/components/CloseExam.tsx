import React from "react";
import { api, ApiError, errorMessage } from "../api/client";
import { needsStepUp, verifyIdentity } from "../step-up";
import { ConfirmDialog, Icon } from "./ui";

/**
 * "Close exam" panel and dialog for an open exam (exam administrators). With `dialogOnly` it is
 * just the dialog, already open: the exam workspace's "End exam" action.
 */
export function CloseExam({ examId, title, onClosed, dialogOnly = false, onCancel }: { examId: string; title: string; onClosed: (message: string) => void | Promise<void>;
  dialogOnly?: boolean; onCancel?: () => void }) {
  const [open, setOpen] = React.useState(dialogOnly);
  const [busy, setBusy] = React.useState<"" | "close" | "verify">("");
  const [error, setError] = React.useState<unknown>(null);
  const [stillTaking, setStillTaking] = React.useState("");
  const [force, setForce] = React.useState(false);
  const [verified, setVerified] = React.useState(false);

  function reset() { setOpen(false); setError(null); setStillTaking(""); setForce(false); if (dialogOnly) onCancel?.(); }
  async function close() {
    setBusy("close"); setError(null);
    try {
      const result = await api(`/api/v1/exams/${examId}/close`, { method: "POST", body: JSON.stringify(stillTaking ? { force } : {}) });
      setOpen(false); setError(null); setStillTaking(""); setForce(false);
      const ended = Number(result.ended_sessions) || 0;
      await onClosed(ended ? `Exam closed. ${ended === 1 ? "1 candidate's exam was" : `${ended} candidates' exams were`} ended and their saved answers submitted.` : "Exam closed. Results stay available.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && /still taking/i.test(err.message)) setStillTaking(err.message.replace(/\s*End their exams first.*$/i, ""));
      else setError(err);
    } finally { setBusy(""); }
  }
  async function verify() {
    setBusy("verify"); setError(null);
    try { if (await verifyIdentity() === "verified") { setVerified(true); setError(null); } } catch (err) { setError(err); } finally { setBusy(""); }
  }
  const stepUp = needsStepUp(error) && !verified;

  const dialog = open && <ConfirmDialog title={`End and close ${title}?`} danger busy={busy === "close"} busyLabel="Closing…"
    description="Closing is permanent. Submissions, findings and results stay available for review."
    confirmLabel={stillTaking ? "End exams and close" : "Close exam"} confirmDisabled={(!!stillTaking && !force) || stepUp || busy === "verify"}
    onConfirm={() => void close()} onCancel={reset}>
    <ul className="dialog-list">
      <li>No one can be added to the roster, and no new sign-in details, laptop tokens, candidate codes or phone pairings can be issued for this exam.</li>
      <li>Laptop tokens that have not been used stop working.</li>
      <li>Candidates who have not started cannot start.</li>
    </ul>
    {stillTaking && <><div className="notice notice-warning" role="alert"><Icon name="alert"/><span>{stillTaking}</span></div>
      <label className="dialog-check"><input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)}/>
        <span>End their exams now. Their saved answers are submitted, and each ended exam is recorded in the audit log.</span></label></>}
    {stepUp ? <div className="notice notice-warning" role="alert"><Icon name="lock"/><span>Verify your identity to close this exam.</span>
      <button className="button-small" disabled={!!busy} onClick={() => void verify()}>{busy === "verify" ? "Verifying…" : "Verify identity"}</button></div>
      : verified && !error ? <div className="notice notice-success" role="status"><Icon name="check"/><span>Identity verified. You can close the exam now.</span></div>
      : error ? <div className="notice notice-error" role="alert"><Icon name="alert"/><span>{errorMessage(error)}</span></div> : null}
  </ConfirmDialog>;
  if (dialogOnly) return dialog || null;
  return <section className="panel">
    <div className="panel-heading danger-zone"><div><h2>Close exam</h2><p>When everyone has finished, close the exam. No one can join or start it afterwards; results stay available.</p></div>
      <button className="button-danger-quiet" onClick={() => setOpen(true)}>Close exam</button></div>
    {dialog}
  </section>;
}
