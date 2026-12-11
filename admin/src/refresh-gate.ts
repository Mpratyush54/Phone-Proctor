/**
 * Coalesces background refreshes while a load is outstanding, so a slow first request is never
 * replaced (and its loading state never orphaned) by a timer-driven refresh.
 */
export class RefreshGate {
  private inFlight = false;
  private queued = false;

  /** A load started (foreground or background). */
  start(): void { this.inFlight = true; }

  /** Ask for a background refresh. Returns true when it may start now; otherwise it runs after the current load. */
  request(): boolean {
    if (this.inFlight) { this.queued = true; return false; }
    return true;
  }

  /** A foreground retry supersedes any queued background refresh. */
  reset(): void { this.queued = false; }

  /** The current load settled. Returns true when a queued refresh should start now. */
  finish(): boolean {
    this.inFlight = false;
    const run = this.queued; this.queued = false;
    return run;
  }

  /** The load was abandoned (dependencies changed or unmounted); its replacement owns the gate. */
  abandon(): void { this.inFlight = false; }
}

/**
 * Keeps only the latest answer for the current key (#145): the live desk's queue refresh. Switching
 * the key (another exam) aborts every request for the old one and refuses its late answers; within
 * one key an older answer never overwrites a newer one already applied.
 */
export class LatestOnly {
  private key: string | undefined;
  private started = 0;
  private applied = 0;
  private controllers = new Set<AbortController>();

  /** The key changed (or the page unmounted): abort and forget everything in flight. */
  reset(key?: string): void {
    this.key = key;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    this.applied = this.started;
  }

  /** Start a request for `key`; call `accept()` with its answer to learn whether to apply it, or `settle()` when it failed. */
  begin(key: string): { signal: AbortSignal; accept: () => boolean; settle: () => void } {
    const seq = ++this.started;
    const controller = new AbortController();
    if (key !== this.key) controller.abort();
    else this.controllers.add(controller);
    const settle = () => { this.controllers.delete(controller); };
    return {
      signal: controller.signal,
      settle,
      accept: () => {
        settle();
        if (controller.signal.aborted || key !== this.key || seq <= this.applied) return false;
        this.applied = seq;
        return true;
      },
    };
  }
}
