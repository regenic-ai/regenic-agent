/** One independently wakeable loop. A hung cycle does not own the other loops. */
export class IndependentLoop {
  private running: Promise<void> | null = null;
  private queued = false;

  constructor(private readonly work: () => Promise<void>) {}

  get current(): Promise<void> | null {
    return this.running;
  }

  kick(): void {
    if (this.running) {
      this.queued = true;
      return;
    }
    this.running = this.work().catch((error: unknown) => {
      console.error("assistant loop failed", error);
    }).finally(() => {
      this.running = null;
      if (this.queued) {
        this.queued = false;
        this.kick();
      }
    });
  }
}
