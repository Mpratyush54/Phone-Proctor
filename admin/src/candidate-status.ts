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
