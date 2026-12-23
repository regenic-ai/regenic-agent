import { withTimeout } from "./command-attempt";

export const EXECUTION_CONCURRENCY = 8;

/**
 * Owns real kernel I/O. Waiting may time out; the underlying request stays
 * registered until it actually finishes. Network work never takes the agent gate.
 */
export class ExecutionRuntime {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit = EXECUTION_CONCURRENCY) {}

  busy(key: string): boolean {
    return this.inFlight.has(key);
  }

  activeCount(): number {
    return this.active;
  }

  invoke<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const run = this.withSlot(work).finally(() => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    });
    this.inFlight.set(key, run);
    return run;
  }

  wait<T>(work: Promise<T>, ms: number): Promise<T> {
    return withTimeout(work, ms);
  }

  private async withSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}
