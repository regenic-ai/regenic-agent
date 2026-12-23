import { withTimeout } from "./command-attempt";
import { runWithKernelSignal } from "./kernel-signal";

export const EXECUTION_CONCURRENCY = 8;
export const INTERACTIVE_CONCURRENCY = 4;
export const BACKGROUND_CONCURRENCY = 4;
export const EXECUTOR_CONCURRENCY = 2;
export const READ_CONCURRENCY = 8;
export const OBSERVE_READ_CONCURRENCY = 6;
export const DELIVERY_READ_CONCURRENCY = 2;

export type RuntimeLane = "interactive" | "background" | "read" | "delivery";

interface SlotWaiter {
  lane: RuntimeLane;
  executorId?: string;
  resolve: () => void;
}

/**
 * Owns real kernel I/O. Waiting may time out; the underlying request stays
 * registered until it actually finishes. Network work never takes the agent gate.
 * Interactive starts keep reserved slots when background receipt queries hang.
 */
export class ExecutionRuntime {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly controllers = new Map<string, AbortController>();
  private active = 0;
  private interactive = 0;
  private background = 0;
  private reads = 0;
  private observeReads = 0;
  private deliveryReads = 0;
  private readonly executorActive = new Map<string, number>();
  private readonly waiters: SlotWaiter[] = [];

  constructor(
    private readonly limit = EXECUTION_CONCURRENCY,
    private readonly interactiveLimit = INTERACTIVE_CONCURRENCY,
    private readonly backgroundLimit = BACKGROUND_CONCURRENCY,
    private readonly executorLimit = EXECUTOR_CONCURRENCY,
  ) {}

  busy(key: string): boolean {
    return this.inFlight.has(key);
  }

  activeCount(lane?: RuntimeLane): number {
    if (lane === "interactive") return this.interactive;
    if (lane === "background") return this.background;
    if (lane === "read") return this.observeReads;
    if (lane === "delivery") return this.deliveryReads;
    return this.active;
  }

  invoke<T>(
    key: string,
    work: (signal: AbortSignal) => Promise<T>,
    lane: RuntimeLane = "interactive",
    executorId?: string,
  ): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const run = this.withSlot(lane, executorId, () => runWithKernelSignal(controller.signal, () => work(controller.signal))).finally(() => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
      if (this.controllers.get(key) === controller) this.controllers.delete(key);
    });
    this.inFlight.set(key, run);
    return run;
  }

  wait<T>(work: Promise<T>, ms: number): Promise<T> {
    return withTimeout(work, ms);
  }

  cancel(key: string): void {
    this.controllers.get(key)?.abort();
  }

  private canTake(lane: RuntimeLane, executorId?: string): boolean {
    if (lane === "read") return this.observeReads < OBSERVE_READ_CONCURRENCY && this.reads < READ_CONCURRENCY;
    if (lane === "delivery") return this.deliveryReads < DELIVERY_READ_CONCURRENCY && this.reads < READ_CONCURRENCY;
    if (this.active >= this.limit) return false;
    if (lane === "interactive" && this.interactive >= this.interactiveLimit) return false;
    if (lane === "background" && this.background >= this.backgroundLimit) return false;
    if (executorId && (this.executorActive.get(executorId) ?? 0) >= this.executorLimit) return false;
    return true;
  }

  private async withSlot<T>(lane: RuntimeLane, executorId: string | undefined, work: () => Promise<T>): Promise<T> {
    while (!this.canTake(lane, executorId)) {
      await new Promise<void>((resolve) => this.waiters.push({ lane, executorId, resolve }));
    }
    if (lane === "read" || lane === "delivery") {
      this.reads += 1;
      if (lane === "read") this.observeReads += 1;
      else this.deliveryReads += 1;
    } else {
      this.active += 1;
      if (lane === "interactive") this.interactive += 1;
      else this.background += 1;
      if (executorId) this.executorActive.set(executorId, (this.executorActive.get(executorId) ?? 0) + 1);
    }
    try {
      return await work();
    } finally {
      if (lane === "read" || lane === "delivery") {
        this.reads -= 1;
        if (lane === "read") this.observeReads -= 1;
        else this.deliveryReads -= 1;
      } else {
        this.active -= 1;
        if (lane === "interactive") this.interactive -= 1;
        else this.background -= 1;
        if (executorId) {
          const next = (this.executorActive.get(executorId) ?? 1) - 1;
          if (next <= 0) this.executorActive.delete(executorId);
          else this.executorActive.set(executorId, next);
        }
      }
      this.wakeWaiters();
    }
  }

  private wakeWaiters(): void {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const waiter of pending) waiter.resolve();
  }
}
