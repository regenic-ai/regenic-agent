import {
  isDue,
  nextCheckAt,
  RECEIPT_CONCURRENCY,
  RECEIPT_TIMEOUT_MS,
  withTimeout,
  type AttemptRecord,
} from "./command-attempt";
import type { InputReceipt, KernelPort, StartRunInput } from "./kernel";
import { parseStartRequest } from "./start-request";
import type { AgentStore } from "./store";

export interface ReceiptReconcilerHost {
  store: AgentStore;
  kernel: KernelPort;
  now: () => Date;
  step: <T>(work: () => Promise<T>) => Promise<T>;
  applySteer: (bubbleId: string, receipt: InputReceipt, attempt: AttemptRecord) => void;
  commitStart: (bubbleId: string, run: Awaited<ReturnType<KernelPort["startRun"]>>, attempt: AttemptRecord) => Promise<void>;
  settleStartError: (bubbleId: string, request: StartRunInput, error: unknown) => void;
  timeoutMs?: number;
  concurrency?: number;
}

/**
 * Check original receipts independently of dispatch.
 * One in-flight query per attempt. Failures stay unknown and back off.
 */
export class ReceiptReconciler {
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly host: ReceiptReconcilerHost) {}

  busy(attemptId: string): boolean {
    return this.inFlight.has(attemptId);
  }

  async reconcileDue(onlyAttemptIds?: ReadonlySet<string>): Promise<void> {
    const now = this.host.now();
    const due = this.host.store.dueAttempts(now.toISOString())
      .filter((attempt) => isDue(attempt.next_check_at, now) && !this.inFlight.has(attempt.attempt_id))
      .filter((attempt) => !onlyAttemptIds || onlyAttemptIds.has(attempt.attempt_id))
      .slice(0, this.host.concurrency ?? RECEIPT_CONCURRENCY);
    await Promise.all(due.map((attempt) => this.reconcileOne(attempt)));
  }

  private reconcileOne(attempt: AttemptRecord): Promise<void> {
    const existing = this.inFlight.get(attempt.attempt_id);
    if (existing) return existing;
    const work = this.checkAttempt(attempt).finally(() => {
      if (this.inFlight.get(attempt.attempt_id) === work) this.inFlight.delete(attempt.attempt_id);
    });
    this.inFlight.set(attempt.attempt_id, work);
    return work;
  }

  private async checkAttempt(attempt: AttemptRecord): Promise<void> {
    const current = this.host.store.attempt(attempt.attempt_id);
    if (!current || (current.state !== "submitting" && current.state !== "reconciling")) return;
    const command = this.host.store.command(current.command_id);
    const bubble = command ? this.host.store.bubble(command.source_message_id) : null;
    if (!command || !bubble || bubble.role !== "user" || bubble.turn_state === "done" || bubble.turn_state === "cancelled") {
      return;
    }
    try {
      if (current.operation === "steer") {
        await this.checkSteer(current, bubble.id);
        return;
      }
      await this.checkStart(current, bubble.id);
    } catch {
      this.backoff(current);
    }
  }

  private async checkSteer(attempt: AttemptRecord, bubbleId: string): Promise<void> {
    const runId = attempt.target_run_id;
    if (!runId) {
      this.backoff(attempt);
      return;
    }
    const timeoutMs = this.host.timeoutMs ?? RECEIPT_TIMEOUT_MS;
    let receipt: InputReceipt | null;
    try {
      receipt = await withTimeout(
        this.host.step(() => this.host.kernel.getInput(runId, attempt.client_request_id)),
        timeoutMs,
      );
    } catch {
      this.backoff(attempt);
      return;
    }
    if (receipt) {
      this.host.applySteer(bubbleId, receipt, attempt);
      return;
    }
    const run = this.host.store.run(runId);
    if (!run || run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      this.backoff(attempt);
      return;
    }
    try {
      const replayed = await withTimeout(
        this.host.step(() => this.host.kernel.steerRun(runId, {
          text: JSON.parse(attempt.payload).text ?? "",
          clientRequestId: attempt.client_request_id,
        })),
        timeoutMs,
      );
      this.host.applySteer(bubbleId, replayed, attempt);
    } catch {
      this.backoff(attempt);
    }
  }

  private async checkStart(attempt: AttemptRecord, bubbleId: string): Promise<void> {
    if (attempt.returned_run_id && this.host.store.run(attempt.returned_run_id)) return;
    if (this.host.store.runByBubble(bubbleId)) return;
    const command = this.host.store.command(attempt.command_id);
    if (command?.run_id && this.host.store.run(command.run_id)) return;
    const task = this.host.store.task(bubbleId);
    if (task?.run_id && this.host.store.run(task.run_id)) return;
    const request = parseStartRequest(attempt.payload);
    if (!request) {
      this.backoff(attempt);
      return;
    }
    const timeoutMs = this.host.timeoutMs ?? RECEIPT_TIMEOUT_MS;
    try {
      const run = await withTimeout(
        this.host.step(() => this.host.kernel.startRun(request)),
        timeoutMs,
      );
      await this.host.commitStart(bubbleId, run, attempt);
    } catch (error) {
      this.host.settleStartError(bubbleId, request, error);
      const latest = this.host.store.attempt(attempt.attempt_id);
      if (latest && (latest.state === "submitting" || latest.state === "reconciling")) this.backoff(latest);
    }
  }

  private backoff(attempt: AttemptRecord): void {
    const latest = this.host.store.attempt(attempt.attempt_id) ?? attempt;
    if (latest.state !== "submitting" && latest.state !== "reconciling") return;
    const checkCount = latest.check_count + 1;
    this.host.store.commitAttempt(latest.attempt_id, latest.version, {
      state: "reconciling",
      waiting_reason: "checking",
      check_count: checkCount,
      next_check_at: nextCheckAt(this.host.now(), checkCount),
    });
    const command = this.host.store.command(latest.command_id);
    if (!command) return;
    this.host.store.updateCommand(command.command_id, {
      state: "reconciling",
      waiting_reason: "checking",
      next_check_at: nextCheckAt(this.host.now(), checkCount),
      attempt_count: checkCount,
    });
    const bubble = this.host.store.bubble(command.source_message_id);
    if (bubble && bubble.turn_state !== "cancelled" && bubble.turn_state !== "done") {
      this.host.store.updateBubble(bubble.id, {
        turn_state: latest.operation === "steer" ? "held" : "reconciling",
        waiting_reason: "checking",
      });
    }
  }
}
