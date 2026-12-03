import { api, ApiError } from "./api/client";

/**
 * Recent identity verification for sensitive actions. With institution sign-in the browser
 * leaves for the identity provider ("redirected"); development sign-in verifies in place.
 */
export async function verifyIdentity(): Promise<"verified" | "redirected"> {
  const result = await api("/api/v1/auth/step-up", { method: "POST", body: "{}" });
  if (result.url) { window.location.assign(result.url); return "redirected"; }
  return "verified";
}

export const needsStepUp = (error: unknown) => error instanceof ApiError && error.code === "STEP_UP_REQUIRED";
