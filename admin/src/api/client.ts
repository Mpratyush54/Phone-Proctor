let csrf = "";
export function setCsrf(token: string) { csrf = token; }
export function getCsrf() { return csrf; }
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/**
 * Friendly wording for known server errors, keyed by code and the server's (lower-cased) message.
 * Unknown messages fall back to the server's own text, which is already written for people.
 */
const friendly: Record<string, Record<string, string>> = {
  CONFLICT: {
    "exam code exists": "An exam with this code already exists. Choose a different code.",
    "duplicate student": "This candidate is already on the roster.",
    "only a draft exam can be opened": "Enrollment is already open for this exam.",
    "policy immutable after open": "The observation policy is locked because enrollment is open.",
    "policy has changed; reload before saving": "Someone else changed this policy. Reload the page to see the latest version, then save again.",
    "phone evidence is disabled by the exam policy": "Phone evidence is turned off in this exam's policy.",
    "ended enrollment cannot issue new credentials": "This candidate's session has ended, so no new laptop token can be issued.",
    "ended sessions cannot be changed": "This session has ended and can no longer be changed.",
    "ended session is terminal": "This session has ended and can no longer be changed.",
    "ended sessions cannot pair devices": "This session has ended, so a phone can no longer be paired.",
    "active attempt exists": "This candidate already has an exam in progress.",
    "only an active session can pause": "Only an exam in progress can be paused.",
    "session is not interrupted": "This candidate's exam is not interrupted.",
    "session is not ready to start; pending commands cannot be duplicated": "A start request is already waiting for this candidate's laptop.",
    "resume requires a paused session or the current control generation for explicit recovery": "The laptop's state changed since this page loaded. Refresh, then try again.",
    "idempotency key reused for another command": "This request was already used for a different action. Refresh and try again.",
    "observed lifecycle disagrees with command target": "The laptop reported a different state. Refresh to see the latest status.",
    "an active claim is required for handoff": "Claim this session before handing it over.",
    "claimed": "Another invigilator is handling this session.",
    "this finding has already been reviewed.": "This finding has already been decided.",
    "this appeal already has a decision.": "This appeal has already been decided.",
    "only a confirmed or cleared finding can be appealed.": "This finding can't be appealed yet: only a confirmed or cleared finding can be appealed. The list now shows each finding's current status.",
    "this finding decision already has an appeal.": "This decision already has an appeal. The list now shows the current appeals.",
    "only an open exam can be closed.": "Only an open exam can be closed. Refresh to see its current status.",
    "this exam is closed.": "This exam is closed. No one can join or start it.",
  },
  QUOTA: {
    "one watched student": "You can only watch one candidate at a time in this view.",
    "too many pending sign-ins": "Too many sign-in attempts are in progress. Wait a minute and try again.",
  },
  VALIDATION: {
    "unknown role": "That role is not recognised.",
    "invalid json request body": "The request could not be read. Reload the page and try again.",
  },
  PRECONDITION_REQUIRED: {
    "policy version is required": "Reload the page to get the latest policy, then save again.",
  },
  UNAVAILABLE: {
    "live media integration is not configured": "Live media is not set up on this server.",
    "private evidence storage is not configured": "Evidence storage is not set up on this server.",
    "identity provider unavailable": "Your institution's sign-in service is not responding. Try again shortly.",
  },
};

export function friendlyMessage(code: string, message: string): string {
  const table = friendly[code];
  const match = table?.[message.trim().toLowerCase()];
  if (match) return match;
  if (code === "UNAVAILABLE" && /database ownership lost/i.test(message)) return "The exam service is restarting. Try again in a moment.";
  return message;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Your session has expired. Sign in again to continue.";
    if (error.code === "STEP_UP_REQUIRED") return "Verify your identity before performing this sensitive action.";
    if (error.code === "PRECHECK_INCOMPLETE") return "This candidate hasn't finished the checks before the exam. Open Checks to see what is left.";
    if (error.code === "PHONE_NOT_PAIRED") return "Phone not paired. Ask the candidate to scan the code shown in the desktop app with the Phone Proctor app, then start again.";
    if (error.code === "ATTEMPTS_EXHAUSTED") return "This step was tried three times. It can now only be approved.";
    if (error.code === "CSRF_DENIED") return "This security check has expired. Reload the page and try again.";
    if (error.status === 403 && error.code === "TENANT_DENIED" && error.message && !/^[a-z]/.test(error.message)) return error.message;
    if (error.status === 403) return "You do not have permission for this action, or additional verification is required.";
    if (error.status === 404) return "This record is no longer available.";
    return friendlyMessage(error.code, error.message);
  }
  if (error instanceof Error) return error.message;
  return "The request could not be completed. Try again.";
}

export async function api(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  const method = (init.method || "GET").toUpperCase();
  if (!["GET", "HEAD"].includes(method)) headers.set("x-csrf-token", csrf);
  if (init.body) headers.set("content-type", "application/json");
  let res: Response;
  try { res = await fetch(path, { ...init, headers, credentials: "same-origin" }); }
  catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new Error("Cannot reach Phone-Proctor. Check your connection and try again.");
  }
  const text = await res.text();
  let data: any;
  try { data = text ? JSON.parse(text) : {}; }
  catch { throw new ApiError(res.status, "INVALID_RESPONSE", "The server returned an unexpected response. Try again."); }
  if (!res.ok) {
    if (res.status === 401 && !path.includes("/auth/")) window.dispatchEvent(new Event("session-expired"));
    throw new ApiError(res.status, data.code || "REQUEST_FAILED", data.error || "The request could not be completed.");
  }
  return data;
}
