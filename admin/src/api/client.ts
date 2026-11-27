let csrf = "";
export function setCsrf(token: string) { csrf = token; }
export function getCsrf() { return csrf; }
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Your session has expired. Sign in again to continue.";
    if (error.code === "STEP_UP_REQUIRED") return "Verify your identity before performing this sensitive action.";
    if (error.code === "CSRF_DENIED") return "This security check has expired. Reload the page and try again.";
    if (error.status === 403) return "You do not have permission for this action, or additional verification is required.";
    if (error.status === 404) return "This record is no longer available.";
    return error.message;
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
