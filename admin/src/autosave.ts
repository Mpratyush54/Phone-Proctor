/**
 * Candidate autosave (#117): what to do after a failed save, how long to wait before retrying,
 * a local copy of the unsaved draft that survives a reload, and status wording that is true.
 */

export type SaveFailure = { status: number; code?: string; message?: string; network?: boolean };
/**
 * - `retry`: transient (network, 5xx, a busy or full server queue, rate limit): try again with backoff.
 * - `conflict`: the answer changed in another window; show the conflict choice, do not overwrite.
 * - `paused`: editing is paused (supervision, pause, reconnecting); keep the draft and save it when editing resumes.
 * - `stop`: needs the candidate (access ended, security check, invalid answer).
 */
export type SaveOutcome = "retry" | "conflict" | "paused" | "stop";

export function classifySaveFailure(failure: SaveFailure): SaveOutcome {
  if (failure.network || failure.status === 0) return "retry";
  if (failure.status >= 500 || failure.status === 429 || failure.code === "QUOTA" || failure.code === "OVERLOADED") return "retry";
  if (failure.status === 409) return /another view|refresh before editing/i.test(failure.message || "") ? "conflict" : "paused";
  return "stop";
}

/** First retry after 1 s, then twice as long each time, up to every 15 s. */
export const SAVE_RETRY = { firstMs: 1_000, maxMs: 15_000 };

/** Delay before retry number `attempt` (0-based), with ±20% jitter so a room does not retry in step. */
export function saveRetryDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(SAVE_RETRY.maxMs, SAVE_RETRY.firstMs * 2 ** Math.max(0, Math.min(attempt, 10)));
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** An answer typed but not yet confirmed by the server. */
export type StoredDraft = { number: number; version?: number; value: string; savedAt: number };
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** One pending draft per attempt (the session identifies the candidate's attempt on this laptop). */
export const draftKey = (sessionId: string) => `pp-candidate-draft:${sessionId}`;

export function storeDraft(storage: DraftStorage | undefined, sessionId: string | undefined, draft: Omit<StoredDraft, "savedAt">, now = Date.now()): void {
  if (!storage || !sessionId) return;
  try { storage.setItem(draftKey(sessionId), JSON.stringify({ ...draft, savedAt: now })); } catch { /* storage full or blocked: the in-memory draft still saves */ }
}

export function loadDraft(storage: DraftStorage | undefined, sessionId: string | undefined): StoredDraft | undefined {
  if (!storage || !sessionId) return undefined;
  try {
    const raw = storage.getItem(draftKey(sessionId));
    if (!raw) return undefined;
    const draft = JSON.parse(raw) as Partial<StoredDraft>;
    if (!Number.isInteger(draft.number) || draft.number! < 0 || typeof draft.value !== "string" || draft.value.length > 200_000) return undefined;
    if (draft.version !== undefined && !Number.isInteger(draft.version)) return undefined;
    return { number: draft.number!, version: draft.version, value: draft.value, savedAt: Number(draft.savedAt) || 0 };
  } catch { return undefined; }
}

export function clearDraft(storage: DraftStorage | undefined, sessionId: string | undefined): void {
  if (!storage || !sessionId) return;
  try { storage.removeItem(draftKey(sessionId)); } catch { /* nothing to clear */ }
}

/** The save indicator under the answer. Never claims "Saved" while a change is pending. */
export function saveLabel(input: { saving: boolean; hasDraft: boolean; retrying: boolean; conflict: boolean; answered: boolean }): string {
  if (input.saving) return "Saving…";
  if (input.conflict) return "Not saved — choose which answer to keep";
  if (input.retrying) return "Not saved yet — retrying";
  if (input.hasDraft) return "Not saved yet";
  return input.answered ? "Saved" : "Not answered";
}

/**
 * Wording about saved answers for status screens and banners: true whether or not a change is
 * pending, and never "saved" when nothing has been saved (`saved`: answers saved so far).
 */
export function savedNote(hasDraft: boolean, saved?: number): string {
  if (hasDraft) return "Your last change isn't saved yet — it's kept on this laptop and saved as soon as you can continue.";
  if (saved === 0) return "You haven't saved any answers yet.";
  return "Your answers are saved.";
}
