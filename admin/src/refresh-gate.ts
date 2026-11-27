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
