/** Candidate-facing wording for exam service failures. Calm, specific, and never blaming. */
export const CONNECTION_LOST = "Connection lost — your answers are saved; reconnecting…";
/** The same banner before anything is saved: it must not claim answers are saved. */
export const CONNECTION_LOST_NOTHING_SAVED = "Connection lost — reconnecting…";

export type CandidateFailure = { status: number; code?: string; message?: string; network?: boolean };

export function candidateMessage(failure: CandidateFailure, context: "join" | "exam" = "exam"): string {
  if (failure.network) return CONNECTION_LOST;
  if (failure.code === "DESKTOP_REQUIRED" || (failure.status === 403 && /installed phone-proctor app/i.test(failure.message || ""))) {
    return "Open the installed Phone-Proctor app to take this exam.";
  }
  if (failure.code === "CSRF_DENIED") {
    return "This page's security check expired. Reload the page, then enter your candidate code again. Your saved answers are kept.";
  }
  if (failure.code === "AUTH_DENIED" || failure.status === 401) {
    return context === "join"
      ? "That candidate code didn't work. Codes work once and expire after 30 minutes — ask your invigilator for a new one."
      : "Your exam access has ended. Ask your invigilator for a new candidate code and enter it here. Your saved answers are kept.";
  }
  if (failure.code === "QUOTA") return "Too many attempts. Wait a minute, then try again.";
  if (failure.status >= 500) return "The exam service is having trouble. Your saved answers are kept — try again in a moment.";
  return failure.message || "Something went wrong. Try again, or ask your invigilator for help.";
}
