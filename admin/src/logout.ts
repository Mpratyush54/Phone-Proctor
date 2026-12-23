/**
 * Where to send the browser after signing out. The server may return an RP-initiated
 * logout URL for the identity provider; follow it only when it is https and, when the
 * provider's origin is known, on that origin. A loopback development provider over http
 * is allowed only when it is exactly the configured provider origin.
 */
export function safeLogoutUrl(candidate: unknown, idpOrigin?: string): string | null {
  if (typeof candidate !== "string" || !candidate) return null;
  let url: URL;
  try { url = new URL(candidate); } catch { return null; }
  if (url.username || url.password) return null;
  if (idpOrigin) {
    let idp: URL;
    try { idp = new URL(idpOrigin); } catch { return null; }
    if (url.origin !== idp.origin) return null;
    if (url.protocol === "https:") return url.href;
    return url.protocol === "http:" && isLoopback(url.hostname) ? url.href : null;
  }
  return url.protocol === "https:" ? url.href : null;
}

function isLoopback(host: string) {
  return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}
