import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// Internal API authentication: the control plane signs every request with a shared secret
// (RUNNER_SECRET): HMAC-SHA256 over `time \n METHOD \n path \n sha256(body)`, in x-runner-time and
// x-runner-signature (server/src/coding.ts signRunnerRequest). Requests older or newer than
// MAX_SKEW_MS are refused, and a signature is accepted once (replay cache).

export const MAX_SKEW_MS = 60_000;

export function sign(secret, method, path, body, at = Date.now()) {
  const digest = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret).update(`${at}\n${method.toUpperCase()}\n${path}\n${digest}`).digest("hex");
}

export class Verifier {
  constructor(secret, now = () => Date.now()) {
    if (typeof secret !== "string" || secret.length < 32) throw new Error("RUNNER_SECRET must be at least 32 characters");
    this.secret = secret;
    this.now = now;
    this.seen = new Map();
  }
  /** True when the headers sign this request; false otherwise (never throws). */
  verify(method, path, body, headers) {
    const at = Number(headers["x-runner-time"]);
    const given = String(headers["x-runner-signature"] ?? "");
    const now = this.now();
    if (!Number.isSafeInteger(at) || Math.abs(now - at) > MAX_SKEW_MS || !/^[0-9a-f]{64}$/.test(given)) return false;
    const want = sign(this.secret, method, path, body, at);
    if (!timingSafeEqual(Buffer.from(want), Buffer.from(given))) return false;
    for (const [sig, t] of this.seen) if (now - t > 2 * MAX_SKEW_MS) this.seen.delete(sig);
    if (this.seen.has(given)) return false;
    this.seen.set(given, now);
    return true;
  }
}
