import { createHash, createHmac, hkdfSync } from "node:crypto";

/**
 * Per-purpose keys. Each purpose gets its own 256-bit key derived with
 * HKDF-SHA256 from either a dedicated secret (CHECKPOINT_KEY, ...) or the
 * master secret (SESSION_SECRET). Every ciphertext or proof carries the id of
 * the key that produced it, so a previous key (`*_PREVIOUS`) can still open
 * old material while new material is sealed with the current key.
 *
 * The derivation is the same for a dedicated secret and the master secret, so
 * moving from the master to a dedicated key is a rotation: set the dedicated
 * key and put the old SESSION_SECRET in `<PURPOSE>_KEY_PREVIOUS`.
 */
export type KeyPurpose = "checkpoint" | "evidence" | "desktop-proof" | "receipt" | "screen-code" | "beacon" | "worker"
  | "worker-baseline";
export const KEY_PURPOSES: readonly KeyPurpose[] = ["checkpoint", "evidence", "desktop-proof", "receipt", "screen-code", "beacon", "worker",
  "worker-baseline"];

/** Environment variable holding the dedicated secret for each purpose. */
export const KEY_ENV: Record<KeyPurpose, string> = {
  checkpoint: "CHECKPOINT_KEY",
  evidence: "EVIDENCE_KEY",
  "desktop-proof": "DESKTOP_PROOF_KEY",
  receipt: "RECEIPT_KEY",
  "screen-code": "SCREEN_CODE_KEY",
  beacon: "BEACON_KEY",
  /** Exam-scoped AI worker credentials (triage.ts). */
  worker: "WORKER_CREDENTIAL_KEY",
  /** AI worker baselines: face templates, head-pose and phone placement references (worker-baselines.ts). */
  "worker-baseline": "WORKER_BASELINE_KEY",
};

const SALT = Buffer.from("phone-proctor/keyring/v1");
/** Key ids are short fingerprints: `k` followed by 12 hex characters. */
export const KEY_ID = /^k[0-9a-f]{12}$/;

export interface DerivedKey { id: string; key: Buffer }

export function deriveKey(secret: string, purpose: KeyPurpose): DerivedKey {
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), SALT, Buffer.from("purpose:" + purpose), 32));
  const id = "k" + createHmac("sha256", key).update("phone-proctor/key-id").digest("hex").slice(0, 12);
  return { id, key };
}

/** Pre-keyring derivations (format without a key id). Kept only to open old material. */
export function legacyKey(purpose: "checkpoint" | "evidence", secret: string): Buffer {
  return createHash("sha256").update(`phone-proctor/${purpose}/v1:` + secret).digest();
}

export interface KeyringSecrets {
  /** Master secret (SESSION_SECRET). */
  master: string;
  /** Token-hash pepper. Only used to verify legacy desktop proofs. */
  pepper?: string;
  dedicated?: Partial<Record<KeyPurpose, string>>;
  previous?: Partial<Record<KeyPurpose, string>>;
}

export class Keyring {
  private currentKeys = new Map<KeyPurpose, DerivedKey>();
  private all = new Map<KeyPurpose, Map<string, Buffer>>();
  private legacySecrets: string[];
  readonly legacyPepper?: string;

  constructor(secrets: KeyringSecrets) {
    if (!secrets.master) throw new Error("keyring needs a master secret");
    for (const purpose of KEY_PURPOSES) {
      const current = deriveKey(secrets.dedicated?.[purpose] || secrets.master, purpose);
      const keys = new Map([[current.id, current.key]]);
      const previous = secrets.previous?.[purpose];
      if (previous) {
        const old = deriveKey(previous, purpose);
        if (!keys.has(old.id)) keys.set(old.id, old.key);
      }
      this.currentKeys.set(purpose, current);
      this.all.set(purpose, keys);
    }
    this.legacySecrets = [...new Set([secrets.master, ...Object.values(secrets.previous || {}).filter(Boolean) as string[]])];
    this.legacyPepper = secrets.pepper;
  }

  /** Keyring whose only secret is `master` (tests, tools, development). */
  static fromSecret(master: string, pepper?: string): Keyring {
    return new Keyring({ master, pepper });
  }

  static fromEnv(env: { SESSION_SECRET: string; TOKEN_PEPPER?: string } & Record<string, unknown>): Keyring {
    const dedicated: Partial<Record<KeyPurpose, string>> = {};
    const previous: Partial<Record<KeyPurpose, string>> = {};
    for (const purpose of KEY_PURPOSES) {
      const name = KEY_ENV[purpose];
      const value = env[name], old = env[name + "_PREVIOUS"];
      if (typeof value === "string" && value.trim()) dedicated[purpose] = value;
      if (typeof old === "string" && old.trim()) previous[purpose] = old;
    }
    return new Keyring({ master: env.SESSION_SECRET, pepper: env.TOKEN_PEPPER, dedicated, previous });
  }

  current(purpose: KeyPurpose): DerivedKey {
    return this.currentKeys.get(purpose)!;
  }

  /** Key for `id` within `purpose` only: a key id from another purpose never resolves. */
  find(purpose: KeyPurpose, id: string): Buffer | undefined {
    return this.all.get(purpose)?.get(id);
  }

  /** Every key of `purpose`, current first (verifying material that carries no key id). */
  keys(purpose: KeyPurpose): Buffer[] {
    return [...(this.all.get(purpose)?.values() ?? [])];
  }

  /** Candidate keys for material written before key ids existed. */
  legacy(purpose: "checkpoint" | "evidence"): Buffer[] {
    return this.legacySecrets.map((secret) => legacyKey(purpose, secret));
  }
}

/** Accept either a ready keyring or a bare master secret (older call sites and tests). */
export function asKeyring(value: Keyring | string): Keyring {
  return typeof value === "string" ? Keyring.fromSecret(value) : value;
}
