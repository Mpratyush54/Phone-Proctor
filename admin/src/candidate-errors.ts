/** Candidate-facing wording for exam service failures. Calm, specific, and never blaming. */
export const CONNECTION_LOST = "Connection lost — your answers are saved; reconnecting…";
/** The same banner before anything is saved: it must not claim answers are saved. */
export const CONNECTION_LOST_NOTHING_SAVED = "Connection lost — reconnecting…";
/**
 * Said when the sign-in the app handed this page could not be used (expired, or the page was opened
 * twice). The app renews it by itself when the page tells it (SIGN_IN_AGAIN_SIGNAL).
 */
export const HANDOFF_FAILED = "We couldn't confirm your sign-in on this page. The Phone-Proctor app is reconnecting you — if this message stays, close the app, open it again and sign in. Your saved answers are kept.";
/** Logged by the exam page so the installed app renews its sign-in handoff (agent/desktop_client.py). */
export const SIGN_IN_AGAIN_SIGNAL = "__PHONE_PROCTOR_SIGN_IN_AGAIN__";

export type CandidateFailure = { status: number; code?: string; message?: string; network?: boolean };

/**
 * `signedIn`: the page was opened by the app the candidate signed into with their User ID and
 * password, so access problems are fixed by the app, never by asking for a candidate code.
 */
export function candidateMessage(failure: CandidateFailure, context: "join" | "exam" = "exam", signedIn = false): string {
  if (failure.network) return CONNECTION_LOST;
  if (failure.code === "DESKTOP_REQUIRED" || (failure.status === 403 && /installed phone-proctor app/i.test(failure.message || ""))) {
    return "Open the installed Phone-Proctor app to take this exam.";
  }
  if (failure.code === "CSRF_DENIED") {
    return signedIn ? "This page's security check expired. Reload the page. Your saved answers are kept."
      : "This page's security check expired. Reload the page, then enter your candidate code again. Your saved answers are kept.";
  }
  if (failure.code === "AUTH_DENIED" || failure.status === 401) {
    if (signedIn) return HANDOFF_FAILED;
    return context === "join"
      ? "That candidate code didn't work. Codes work once and expire after 30 minutes — ask your invigilator for a new one."
      : "Your exam access has ended. Ask your invigilator for a new candidate code and enter it here. Your saved answers are kept.";
  }
  if (failure.code === "QUOTA") return "Too many attempts. Wait a minute, then try again.";
  if (failure.status >= 500) return "The exam service is having trouble. Your saved answers are kept — try again in a moment.";
  return failure.message || "Something went wrong. Try again, or ask your invigilator for help.";
}

/**
 * The one-time sign-in handoff the app put in the page address (`/candidate#handoff=<64 hex>`), if
 * any. The fragment never reaches the server or its logs; the page removes it once read.
 */
export function readHandoff(hash: string): string | undefined {
  const match = /^#handoff=([a-f0-9]{64})$/.exec(hash);
  return match?.[1];
}
