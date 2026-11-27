/** Orders status reads and invalidates them across an answer action or page cleanup. */
export class CandidateStatusReads {
  private epoch = 0;

  begin(): number {
    return ++this.epoch;
  }

  invalidate(): void {
    this.epoch += 1;
  }

  isCurrent(ticket: number): boolean {
    return ticket === this.epoch;
  }
}

/** The question and server version a pending draft belongs to, kept apart from whichever view is current. */
export type DraftTarget = { number: number; version?: number };

/**
 * Whether a pending draft must be sent now because time is up. A `closing` response omits the
 * question, so this deliberately does not depend on one: the server accepts the draft in its grace window.
 */
export function shouldFlushDraft(input: { hasDraft: boolean; busy: boolean; connectionLost: boolean; error: boolean; receipt: boolean; state?: string; remaining?: number }): boolean {
  if (!input.hasDraft || input.busy || input.connectionLost || input.error || input.receipt) return false;
  return input.state === "closing" || input.remaining === 0;
}
