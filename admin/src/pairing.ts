/**
 * Phone pairing QR contract (shared with the phone app's scanner — do not change):
 *   phoneproctor://pair?v=1&o=<urlencoded https origin>&s=<session uuid lowercase>&c=<pairing code>
 */
export function pairingUrl(origin: string, sessionId: string, code: string): string {
  const o = new URL(origin).origin;
  return `phoneproctor://pair?v=1&o=${encodeURIComponent(o)}&s=${encodeURIComponent(sessionId.trim().toLowerCase())}&c=${encodeURIComponent(code.trim())}`;
}

/** The API origin phones should reach: VITE_PUBLIC_API_ORIGIN when configured, else this page's origin. */
export function publicApiOrigin(configured: string | undefined, pageOrigin: string): string {
  const value = (configured || "").trim();
  if (value) {
    try { return new URL(value).origin; } catch { /* fall through to the page origin */ }
  }
  return new URL(pageOrigin).origin;
}
