import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, errors as joseErrors, jwtVerify, type JSONWebKeySet, type JWTPayload, type JWTHeaderParameters, type FlattenedJWSInput } from "jose";
import type { AppConfig } from "./config.js";
import { ApiError, type Store } from "./store.js";

/** Asymmetric ID token algorithms accepted from the identity provider. `none` and HS* are never accepted. */
export const ID_TOKEN_ALGORITHMS = ["RS256", "ES256", "PS256"] as const;
/** Clock tolerance for exp, nbf, iat and auth_time. */
export const CLOCK_SKEW_S = 60;
/** Step-up asks the provider for max_age=0 (fresh authentication); auth_time must be within max_age + skew. */
export const STEP_UP_MAX_AGE_S = 0;
const TRANSACTION_TTL_MS = 5 * 60_000;
const MAX_PENDING = 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;

interface Transaction {
  state: string; nonce: string; verifier: string; binding: string; created: number; expires: number;
  session?: string; destination: string;
}

interface Discovery {
  issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string;
  end_session_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
}

export interface OidcOptions {
  /** Discovery document cache lifetime. */
  discoveryTtlMs?: number;
  /** JWKS cache lifetime before a scheduled refetch. */
  jwksTtlMs?: number;
  /** Minimum interval between JWKS refetches triggered by an unknown key ID. */
  jwksCooldownMs?: number;
  /** After a failed discovery request, how long the failure is remembered before the provider is asked again (#135). */
  discoveryRetryMs?: number;
  /** How long logout waits for discovery when nothing is cached (#135); the session is already revoked by then. */
  logoutWaitMs?: number;
  /** Timeout of each request to the provider. */
  fetchTimeoutMs?: number;
  /** Clock for caches and claim checks (tests). */
  now?: () => number;
}

/** Remove a single trailing slash so `https://idp/` and `https://idp` name the same issuer. */
export function normalizeIssuer(value: string) {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

export function staffDestination(value: unknown): string {
  const allowed = /^\/(?:exams(?:\/[\da-f-]{36}(?:\/(?:setup|assessment))?)?|sessions\/[\da-f-]{36}|review|appeals|platform|settings\/privacy)$/i;
  return typeof value === "string" && allowed.test(value) ? value : "/exams";
}

function deny(reason: string): never {
  throw new ApiError("AUTH_DENIED", `identity verification failed: ${reason}`, 401);
}

function safeStringEqual(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function base64url(bytes: Buffer) { return bytes.toString("base64url"); }

export type VerifiedLogin = Awaited<ReturnType<OidcLogin["verify"]>>;

/**
 * Authorization code flow with PKCE (S256) against the institution's provider. Discovery, the token
 * exchange and ID token validation are implemented here so every check is explicit and tested:
 * signature against the provider JWKS, algorithm allowlist, iss, aud/azp, exp/nbf/iat with bounded skew,
 * nonce, at_hash, and for step-up acr and auth_time. Server-held PKCE material; the browser receives only
 * a random binding cookie.
 */
export class OidcLogin {
  private pending = new Map<string, Transaction>();
  private discovery?: { value: Discovery; fetchedAt: number };
  private discovering?: Promise<Discovery>;
  /** The last discovery failure (#135): within discoveryRetryMs it is answered from here, not the provider. */
  private discoveryFailure?: { at: number; error: unknown };
  private jwks?: { uri: string; set: ReturnType<typeof createLocalJWKSet>; fetchedAt: number };
  private jwksLoading?: Promise<NonNullable<OidcLogin["jwks"]>>;
  private readonly now: () => number;
  private readonly discoveryTtl: number;
  private readonly jwksTtl: number;
  private readonly jwksCooldown: number;
  private readonly discoveryRetry: number;
  private readonly logoutWait: number;
  private readonly fetchTimeout: number;
  /** Network fetch counters (diagnostics and tests). */
  readonly fetches = { discovery: 0, jwks: 0 };

  constructor(private cfg: AppConfig, private store: Store, options: OidcOptions = {}) {
    this.now = options.now || Date.now;
    this.discoveryTtl = options.discoveryTtlMs ?? 3600_000;
    this.jwksTtl = options.jwksTtlMs ?? 600_000;
    this.jwksCooldown = options.jwksCooldownMs ?? 30_000;
    this.discoveryRetry = options.discoveryRetryMs ?? 30_000;
    this.logoutWait = options.logoutWaitMs ?? 2_000;
    this.fetchTimeout = options.fetchTimeoutMs ?? 10_000;
  }

  private get issuer() { return normalizeIssuer(this.cfg.OIDC_ISSUER); }

  private endpoint(value: unknown, name: string) {
    if (typeof value !== "string") throw new Error(`discovery is missing ${name}`);
    const url = new URL(value);
    if (this.cfg.production ? url.protocol !== "https:" : !["https:", "http:"].includes(url.protocol)) {
      throw new Error(`discovery ${name} must use HTTPS`);
    }
    return url.href;
  }

  private async fetchJson(url: string, init: RequestInit = {}) {
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(this.fetchTimeout),
      headers: { accept: "application/json", ...(init.headers as Record<string, string> | undefined) } });
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new Error("provider response too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error("provider response is not JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("provider response is not an object");
    return { status: response.status, ok: response.ok, body: body as Record<string, unknown> };
  }

  /**
   * Discovery document, cached for discoveryTtlMs. Concurrent callers share one request. When the
   * provider fails, an expired document is served stale (#135), and the failure is remembered for
   * discoveryRetryMs: within it callers get the stale document, or the failure, without a request.
   */
  async config(): Promise<Discovery> {
    if (this.discovery && this.now() - this.discovery.fetchedAt < this.discoveryTtl) return this.discovery.value;
    const failure = this.discoveryFailure;
    if (failure && this.now() - failure.at < this.discoveryRetry) {
      if (this.discovery) return this.discovery.value;
      throw failure.error;
    }
    return this.refreshDiscovery().catch((error) => {
      if (this.discovery) return this.discovery.value;
      throw error;
    });
  }

  /** One discovery request (shared by concurrent callers); a failure is remembered for discoveryRetryMs. */
  private refreshDiscovery(): Promise<Discovery> {
    this.discovering ??= (async () => {
      try {
        this.fetches.discovery += 1;
        const { ok, body } = await this.fetchJson(this.issuer + "/.well-known/openid-configuration");
        if (!ok) throw new Error("discovery request failed");
        if (typeof body.issuer !== "string" || normalizeIssuer(body.issuer) !== this.issuer) throw new Error("discovery issuer does not match OIDC_ISSUER");
        const list = (key: string) => {
          const value = body[key];
          if (value === undefined) return undefined;
          if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new Error(`discovery ${key} is invalid`);
          return value as string[];
        };
        const value: Discovery = {
          issuer: body.issuer,
          authorization_endpoint: this.endpoint(body.authorization_endpoint, "authorization_endpoint"),
          token_endpoint: this.endpoint(body.token_endpoint, "token_endpoint"),
          jwks_uri: this.endpoint(body.jwks_uri, "jwks_uri"),
          end_session_endpoint: body.end_session_endpoint === undefined ? undefined : this.endpoint(body.end_session_endpoint, "end_session_endpoint"),
          token_endpoint_auth_methods_supported: list("token_endpoint_auth_methods_supported"),
          code_challenge_methods_supported: list("code_challenge_methods_supported"),
          id_token_signing_alg_values_supported: list("id_token_signing_alg_values_supported"),
        };
        if (value.code_challenge_methods_supported && !value.code_challenge_methods_supported.includes("S256")) throw new Error("provider does not support PKCE S256");
        if (value.id_token_signing_alg_values_supported && !value.id_token_signing_alg_values_supported.some((alg) => (ID_TOKEN_ALGORITHMS as readonly string[]).includes(alg))) {
          throw new Error("provider signs ID tokens with no accepted algorithm");
        }
        this.discovery = { value, fetchedAt: this.now() };
        this.discoveryFailure = undefined;
        return value;
      } catch (error) {
        this.discoveryFailure = { at: this.now(), error };
        throw error;
      } finally { this.discovering = undefined; }
    })();
    return this.discovering;
  }

  private loadJwks(uri: string) {
    this.jwksLoading ??= (async () => {
      try {
        this.fetches.jwks += 1;
        const { ok, body } = await this.fetchJson(uri);
        if (!ok || !Array.isArray(body.keys)) throw new Error("JWKS request failed");
        return this.jwks = { uri, set: createLocalJWKSet(body as unknown as JSONWebKeySet), fetchedAt: this.now() };
      } finally { this.jwksLoading = undefined; }
    })();
    return this.jwksLoading;
  }

  /** Resolve the verification key; an unknown kid refetches the JWKS once per cooldown (key rotation). */
  private async key(uri: string, header: JWTHeaderParameters, token: FlattenedJWSInput) {
    let cached = this.jwks;
    if (!cached || cached.uri !== uri || this.now() - cached.fetchedAt >= this.jwksTtl) cached = await this.loadJwks(uri);
    try {
      return await cached.set(header, token);
    } catch (error) {
      if (!(error instanceof joseErrors.JWKSNoMatchingKey) || this.now() - cached.fetchedAt < this.jwksCooldown) throw error;
      return (await this.loadJwks(uri)).set(header, token);
    }
  }

  private stepUpAcr() {
    return (this.cfg.OIDC_STEP_UP_ACR || "").split(/[\s,]+/).filter(Boolean);
  }

  async begin(session?: string, returnTo?: unknown) {
    const now = this.now();
    for (const [key, value] of this.pending) if (value.expires < now) this.pending.delete(key);
    if (this.pending.size >= MAX_PENDING) throw new ApiError("QUOTA", "too many pending sign-ins", 429);
    if (session && !this.stepUpAcr().length) throw new ApiError("UNAVAILABLE", "verified step-up is not configured", 503);
    const discovery = await this.config();
    const verifier = base64url(randomBytes(32));
    const tx: Transaction = {
      state: base64url(randomBytes(32)), nonce: base64url(randomBytes(32)), verifier,
      binding: randomBytes(32).toString("hex"), created: now, expires: now + TRANSACTION_TTL_MS, session,
      destination: session ? "/exams" : staffDestination(returnTo),
    };
    const url = new URL(discovery.authorization_endpoint);
    const params: Record<string, string> = {
      client_id: this.cfg.OIDC_CLIENT_ID, redirect_uri: this.cfg.OIDC_REDIRECT_URL, scope: "openid email profile", response_type: "code",
      state: tx.state, nonce: tx.nonce, code_challenge: base64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
    };
    if (session) Object.assign(params, { max_age: String(STEP_UP_MAX_AGE_S), prompt: "login", acr_values: this.stepUpAcr().join(" ") });
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    this.pending.set(tx.state, tx);
    return { url: url.href, state: tx.state, binding: tx.binding };
  }

  async complete(url: URL, binding: unknown, currentSession?: string) {
    return this.finish(await this.verify(url, binding), currentSession);
  }

  private async exchange(discovery: Discovery, code: string, tx: Transaction) {
    const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.cfg.OIDC_REDIRECT_URL, code_verifier: tx.verifier });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    const methods = discovery.token_endpoint_auth_methods_supported || ["client_secret_basic"];
    if (methods.includes("client_secret_basic")) {
      const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
      headers.authorization = "Basic " + Buffer.from(`${encode(this.cfg.OIDC_CLIENT_ID)}:${encode(this.cfg.OIDC_CLIENT_SECRET || "")}`).toString("base64");
    } else if (methods.includes("client_secret_post")) {
      body.set("client_id", this.cfg.OIDC_CLIENT_ID);
      body.set("client_secret", this.cfg.OIDC_CLIENT_SECRET || "");
    } else throw new Error("provider supports no client secret authentication method");
    const response = await this.fetchJson(discovery.token_endpoint, { method: "POST", headers, body });
    if (!response.ok) deny("token exchange rejected");
    const { id_token: idToken, access_token: accessToken } = response.body;
    if (typeof idToken !== "string") deny("id_token missing");
    if (accessToken !== undefined && typeof accessToken !== "string") deny("access_token invalid");
    return { idToken, accessToken: accessToken as string | undefined };
  }

  private async validateIdToken(discovery: Discovery, idToken: string, accessToken: string | undefined, tx: Transaction) {
    const nowS = Math.floor(this.now() / 1000);
    let payload: JWTPayload, alg: string;
    try {
      const verified = await jwtVerify(idToken, (header, token) => this.key(discovery.jwks_uri, header, token), {
        algorithms: [...ID_TOKEN_ALGORITHMS], audience: this.cfg.OIDC_CLIENT_ID, clockTolerance: CLOCK_SKEW_S,
        requiredClaims: ["iss", "sub", "aud", "exp", "iat"], currentDate: new Date(this.now()),
      });
      payload = verified.payload;
      alg = verified.protectedHeader.alg;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const code = (error as { code?: string }).code || "invalid";
      deny(`id_token ${code}`);
    }
    if (typeof payload.iss !== "string" || normalizeIssuer(payload.iss) !== this.issuer) deny("issuer mismatch");
    if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 255) deny("subject missing");
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (payload.azp !== undefined || audiences.length > 1) {
      if (payload.azp !== this.cfg.OIDC_CLIENT_ID) deny("authorized party mismatch");
    }
    if (typeof payload.iat !== "number" || payload.iat > nowS + CLOCK_SKEW_S) deny("issued in the future");
    if (typeof payload.nonce !== "string" || !safeStringEqual(payload.nonce, tx.nonce)) deny("nonce mismatch");
    if (payload.at_hash !== undefined && accessToken !== undefined) {
      const digest = createHash(alg.endsWith("384") ? "sha384" : alg.endsWith("512") ? "sha512" : "sha256").update(accessToken).digest();
      const expected = base64url(digest.subarray(0, digest.length / 2));
      if (typeof payload.at_hash !== "string" || !safeStringEqual(payload.at_hash, expected)) deny("access token hash mismatch");
    }
    if (tx.session) {
      const acr = this.stepUpAcr();
      if (typeof payload.acr !== "string" || !acr.includes(payload.acr)) deny("step-up assurance level not met");
      const authTime = payload.auth_time;
      if (typeof authTime !== "number" || !Number.isFinite(authTime)) deny("step-up auth_time missing");
      if (authTime > nowS + CLOCK_SKEW_S || nowS - authTime > STEP_UP_MAX_AGE_S + CLOCK_SKEW_S ||
        authTime < Math.floor(tx.created / 1000) - CLOCK_SKEW_S) deny("step-up authentication is not recent");
    }
    return payload as JWTPayload & { iss: string; sub: string };
  }

  /** Network half of the callback: token exchange and ID token validation. Does not touch the store. */
  async verify(url: URL, binding: unknown) {
    const state = url.searchParams.get("state");
    const tx = state ? this.pending.get(state) : undefined;
    if (!tx || tx.expires < this.now() || typeof binding !== "string" || !safeStringEqual(binding, tx.binding)) {
      throw new ApiError("AUTH_DENIED", "invalid or expired sign-in transaction", 401);
    }
    // Consume before token exchange: the state is single-use, so the code is exchanged at most once and
    // failed or replayed callbacks must start a new transaction.
    this.pending.delete(tx.state);
    try {
      if (url.searchParams.has("error")) deny("provider returned an error");
      const discovery = await this.config();
      // RFC 9207: when the provider identifies itself in the response it must be the configured issuer.
      const responseIssuer = url.searchParams.get("iss");
      if (responseIssuer !== null && normalizeIssuer(responseIssuer) !== this.issuer) deny("response issuer mismatch");
      const code = url.searchParams.get("code");
      if (!code || code.length > 4096) deny("authorization code missing");
      const { idToken, accessToken } = await this.exchange(discovery, code, tx);
      const claims = await this.validateIdToken(discovery, idToken, accessToken, tx);
      return { tx, claims };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError("AUTH_DENIED", "identity verification failed", 401);
    }
  }

  /** State half of the callback: runs inside the durable write transaction. */
  finish({ tx, claims }: VerifiedLogin, currentSession?: string) {
    const issuer = normalizeIssuer(claims.iss);
    const user = [...this.store.users.values()].find((u) => normalizeIssuer(u.issuer) === issuer && u.subject === claims.sub);
    if (!user) throw new ApiError("AUTH_DENIED", "identity has not been granted access", 403);
    if (tx.session) {
      const context = currentSession === tx.session ? this.store.lookupStaff(tx.session) : null;
      if (!context || context.userId !== user.id) throw new ApiError("AUTH_DENIED", "recent strong authentication required", 403);
      this.store.markStepUp(tx.session);
      return { stepUp: true as const };
    }
    const memberships = [...this.store.memberships.values()].filter((m) => m.userId === user.id);
    if (memberships.length !== 1) throw new ApiError("AUTH_DENIED", "one explicit organization membership is required", 403);
    return { stepUp: false as const, session: this.store.createStaffSession(memberships[0].orgId, user.id, { issuer, subject: claims.sub }), destination: tx.destination };
  }

  /**
   * RP-initiated logout URL when the provider publishes end_session_endpoint. Never throws. Runs
   * outside the write queue (#135) and prefers the cached discovery document, even an expired one
   * (refreshed in the background); with nothing cached it waits at most logoutWaitMs for it.
   */
  async logoutUrl(): Promise<string | undefined> {
    if (!this.cfg.oidcEnabled) return undefined;
    try {
      let discovery = this.discovery?.value;
      if (discovery) void this.config().catch(() => undefined);
      else {
        let timer: NodeJS.Timeout | undefined;
        const waited = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.logoutWait); timer.unref?.(); });
        const pending = this.config();
        pending.catch(() => undefined);
        discovery = await Promise.race([pending, waited]).finally(() => clearTimeout(timer));
      }
      if (!discovery) return undefined;
      if (!discovery.end_session_endpoint) return undefined;
      const url = new URL(discovery.end_session_endpoint);
      url.searchParams.set("client_id", this.cfg.OIDC_CLIENT_ID);
      if (this.cfg.OIDC_POST_LOGOUT_REDIRECT_URL) url.searchParams.set("post_logout_redirect_uri", this.cfg.OIDC_POST_LOGOUT_REDIRECT_URL);
      return url.href;
    } catch { return undefined; }
  }
}
