import * as client from "openid-client";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "./config.js";
import { ApiError, type Store } from "./store.js";

interface Transaction {
  state: string; nonce: string; verifier: string; binding: string; expires: number;
  session?: string; destination: string;
}

export function staffDestination(value: unknown): string {
  const allowed = /^\/(?:exams(?:\/[\da-f-]{36}(?:\/(?:setup|assessment))?)?|sessions\/[\da-f-]{36}|review|appeals|platform)$/i;
  return typeof value === "string" && allowed.test(value) ? value : "/exams";
}

/** Server-held PKCE material. The browser receives only a random binding cookie. */
export class OidcLogin {
  private pending = new Map<string, Transaction>();
  private configuration?: Promise<client.Configuration>;
  constructor(private cfg: AppConfig, private store: Store) {}

  private config() {
    if (!this.configuration) {
      this.configuration = client.discovery(new URL(this.cfg.OIDC_ISSUER), this.cfg.OIDC_CLIENT_ID,
        this.cfg.OIDC_CLIENT_SECRET, undefined,
        { execute: this.cfg.production ? [client.enableNonRepudiationChecks] : [client.allowInsecureRequests, client.enableNonRepudiationChecks], timeout: 10 })
        .catch((error) => { this.configuration = undefined; throw error; });
    }
    return this.configuration;
  }

  async begin(session?: string, returnTo?: unknown) {
    for (const [key, value] of this.pending) if (value.expires < Date.now()) this.pending.delete(key);
    if (this.pending.size >= 1000) throw new ApiError("QUOTA", "too many pending sign-ins", 429);
    if (session && !this.cfg.OIDC_STEP_UP_ACR) throw new ApiError("UNAVAILABLE", "verified step-up is not configured", 503);
    const configuration = await this.config();
    const tx: Transaction = {
      state: client.randomState(), nonce: client.randomNonce(), verifier: client.randomPKCECodeVerifier(),
      binding: randomBytes(32).toString("hex"), expires: Date.now() + 5 * 60_000, session,
      destination: session ? "/exams" : staffDestination(returnTo),
    };
    const params: Record<string, string> = {
      redirect_uri: this.cfg.OIDC_REDIRECT_URL, scope: "openid email profile", response_type: "code",
      state: tx.state, nonce: tx.nonce, code_challenge: await client.calculatePKCECodeChallenge(tx.verifier),
      code_challenge_method: "S256",
    };
    if (session) Object.assign(params, { max_age: "0", prompt: "login", acr_values: this.cfg.OIDC_STEP_UP_ACR! });
    const url = client.buildAuthorizationUrl(configuration, params);
    this.pending.set(tx.state, tx);
    return { url: url.href, state: tx.state, binding: tx.binding };
  }

  async complete(url: URL, binding: unknown, currentSession?: string) {
    return this.finish(await this.verify(url, binding), currentSession);
  }

  /** Network half of the callback: token exchange with the identity provider. Does not touch the store. */
  async verify(url: URL, binding: unknown) {
    const state = url.searchParams.get("state");
    const tx = state ? this.pending.get(state) : undefined;
    if (!tx || tx.expires < Date.now() || typeof binding !== "string" ||
      binding.length !== tx.binding.length || !timingSafeEqual(Buffer.from(binding), Buffer.from(tx.binding))) {
      throw new ApiError("AUTH_DENIED", "invalid or expired sign-in transaction", 401);
    }
    // Consume before token exchange: failed and replayed callbacks must start a new transaction.
    this.pending.delete(tx.state);
    const tokens = await client.authorizationCodeGrant(await this.config(), url, {
      expectedState: tx.state, expectedNonce: tx.nonce, pkceCodeVerifier: tx.verifier,
      idTokenExpected: true, ...(tx.session ? { maxAge: 60 } : {}),
    });
    const claims = tokens.claims();
    if (!claims?.sub || claims.iss !== this.cfg.OIDC_ISSUER) throw new ApiError("AUTH_DENIED", "identity missing", 401);
    return { tx, claims };
  }

  /** State half of the callback: runs inside the durable write transaction. */
  finish({ tx, claims }: Awaited<ReturnType<OidcLogin["verify"]>>, currentSession?: string) {
    const user = [...this.store.users.values()].find((u) => u.issuer === claims.iss && u.subject === claims.sub);
    if (!user) throw new ApiError("AUTH_DENIED", "identity has not been granted access", 403);
    if (tx.session) {
      const context = currentSession === tx.session ? this.store.lookupStaff(tx.session) : null;
      if (!context || context.userId !== user.id || claims.acr !== this.cfg.OIDC_STEP_UP_ACR ||
        typeof claims.auth_time !== "number" || claims.auth_time < Math.floor(Date.now() / 1000) - 60) {
        throw new ApiError("AUTH_DENIED", "recent strong authentication required", 403);
      }
      this.store.markStepUp(tx.session);
      return { stepUp: true as const };
    }
    const memberships = [...this.store.memberships.values()].filter((m) => m.userId === user.id);
    if (memberships.length !== 1) throw new ApiError("AUTH_DENIED", "one explicit organization membership is required", 403);
    return { stepUp: false as const, session: this.store.createStaffSession(memberships[0].orgId, user.id), destination: tx.destination };
  }
}
