import {
  isDue,
  RECEIPT_CONCURRENCY,
  RECEIPT_TIMEOUT_MS,
  type AttemptRecord,
} from "./command-attempt";
import { commitCheckingBackoff } from "./command-commit";
import { dispatchDaily, startDispatch, steerDispatch, type DailyAttemptPayload } from "./command-dispatcher";
import type { DailyOperation } from "./daily";
import type { ExecutionRuntime } from "./execution-runtime";
import { isDailyAddressConflict, isDefiniteDailyFailure, type DailyFlowResult, type DailyTryResult, type InputReceipt, type KernelPort, type StartRunInput } from "./kernel";
import { parseStartRequest } from "./start-request";
import type { AgentStore } from "./store";

export interface ReceiptReconcilerHost {
  store: AgentStore;
  kernel: KernelPort;
  runtime: ExecutionRuntime;
  now: () => Date;
  commit: (work: () => void | Promise<void>) => Promise<void>;
  releaseWait: <T>(work: () => Promise<T>) => Promise<T>;
  applySteer: (bubbleId: string, receipt: InputReceipt, attempt: AttemptRecord) => void;
  commitStart: (bubbleId: string, run: Awaited<ReturnType<KernelPort["startRun"]>>, attempt: AttemptRecord) => Promise<void>;
  settleStartError: (bubbleId: string, request: StartRunInput, error: unknown) => void;
  commitDaily: (bubbleId: string, operation: DailyOperation, result: DailyFlowResult | void, attempt: AttemptRecord) => Promise<void>;
  commitDailyTry: (bubbleId: string, payload: DailyAttemptPayload, result: DailyTryResult | void, attempt: AttemptRecord, error?: unknown) => Promise<void>;
  holdDaily: (bubbleId: string, attempt: AttemptRecord, error: unknown) => void;
  conflictDaily: (bubbleId: string, attempt: AttemptRecord) => Promise<void>;
  failDaily: (bubbleId: string, attempt: AttemptRecord, error: unknown) => Promise<void>;
  dailyOperationFor: (bubbleId: string) => DailyOperation | null;
  timeoutMs?: number;
  concurrency?: number;
}

/**
 * Check original receipts independently of dispatch.
 * One real in-flight query per attempt. Failures stay unknown and back off.
 * Recovery replays the original request through the dispatcher.
 */
export class ReceiptReconciler {
  constructor(private readonly host: ReceiptReconcilerHost) {}

  busy(attemptId: string): boolean {
    return this.host.runtime.busy(`getInput:${attemptId}`)
      || this.host.runtime.busy(`start:${attemptId}`)
      || this.host.runtime.busy(`steer:${attemptId}`)
      || this.host.runtime.busy(`daily:${attemptId}`)
      || this.host.runtime.busy(`daily-try:${attemptId}`);
  }

  async reconcileDue(onlyAttemptIds?: ReadonlySet<string>): Promise<void> {
    const now = this.host.now();
    const due = this.host.store.dueAttempts(now.toISOString())
      .filter((attempt) => isDue(attempt.next_check_at, now) && !this.busy(attempt.attempt_id))
      .filter((attempt) => !onlyAttemptIds || onlyAttemptIds.has(attempt.attempt_id))
      .slice(0, this.host.concurrency ?? RECEIPT_CONCURRENCY);
    await Promise.all(due.map((attempt) => this.checkAttempt(attempt)));
  }

  private dispatchHost() {
    return {
      store: this.host.store,
      kernel: this.host.kernel,
      runtime: this.host.runtime,
    };
  }

  private async checkAttempt(attempt: AttemptRecord): Promise<void> {
    const current = this.host.store.attempt(attempt.attempt_id);
    if (!current || (current.state !== "submitting" && current.state !== "reconciling")) return;
    const command = this.host.store.command(current.command_id);
    if (!command || command.waiting_reason === "verify") return;
    if (current.operation === "daily-try" || command.operation === "daily-try") {
      try {
        await this.checkDailyTry(current);
      } catch {
        await this.host.commit(() => this.backoff(current));
      }
      return;
    }
    const bubble = this.host.store.bubble(command.source_message_id);
    if (!bubble || bubble.role !== "user" || bubble.turn_state === "done" || bubble.turn_state === "cancelled") {
      return;
    }
    try {
      if (current.operation === "steer") {
        await this.checkSteer(current, bubble.id);
        return;
      }
      if (current.operation === "daily") {
        await this.checkDaily(current, bubble.id);
        return;
      }
      await this.checkStart(current, bubble.id);
    } catch {
      await this.host.commit(() => this.backoff(current));
    }
  }

  private async checkSteer(attempt: AttemptRecord, bubbleId: string): Promise<void> {
    const runId = attempt.target_run_id;
    if (!runId) {
      await this.host.commit(() => this.backoff(attempt));
      return;
    }
    const timeoutMs = this.host.timeoutMs ?? RECEIPT_TIMEOUT_MS;
    const pending = this.host.runtime.invoke(
      `getInput:${attempt.attempt_id}`,
      () => this.host.kernel.getInput(runId, attempt.client_request_id),
      "background",
    );
    let receipt: InputReceipt | null;
    try {
      receipt = await this.host.releaseWait(() => this.host.runtime.wait(pending, timeoutMs));
    } catch {
      await this.host.commit(() => this.backoff(attempt));
      void pending.then((late) => this.host.commit(() => {
        if (!late) return;
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        this.host.applySteer(bubbleId, late, latest);
      })).catch(() => undefined);
      return;
    }
    if (receipt) {
      await this.host.commit(() => {
        this.host.applySteer(bubbleId, receipt, attempt);
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (latest && (latest.state === "submitting" || latest.state === "reconciling")) this.backoff(latest);
      });
      return;
    }
    const run = this.host.store.run(runId);
    if (!run || run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      await this.host.commit(() => this.backoff(attempt));
      return;
    }
    const replay = steerDispatch(this.dispatchHost(), attempt, "background");
    try {
      const replayed = await this.host.releaseWait(() => this.host.runtime.wait(replay, timeoutMs));
      await this.host.commit(() => {
        this.host.applySteer(bubbleId, replayed, attempt);
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (latest && (latest.state === "submitting" || latest.state === "reconciling")) this.backoff(latest);
      });
    } catch {
      await this.host.commit(() => this.backoff(attempt));
      void replay.then((late) => this.host.commit(() => {
        const current = this.host.store.attempt(attempt.attempt_id);
        if (!current || (current.state !== "submitting" && current.state !== "reconciling")) return;
        this.host.applySteer(bubbleId, late, current);
      })).catch(() => undefined);
    }
  }

  private async checkDaily(attempt: AttemptRecord, bubbleId: string): Promise<void> {
    const operation = this.host.dailyOperationFor(bubbleId);
    const timeoutMs = this.host.timeoutMs ?? RECEIPT_TIMEOUT_MS;
    try {
      const result = await this.host.releaseWait(() => this.host.runtime.wait(
        dispatchDaily(this.dispatchHost(), attempt, "background"),
        timeoutMs,
      ));
      if (!operation) {
        await this.host.commit(() => this.backoff(attempt));
        return;
      }
      await this.host.commit(() => this.host.commitDaily(bubbleId, operation, result as DailyFlowResult | void, attempt));
    } catch (error) {
      if (isDailyAddressConflict(error)) {
        await this.host.conflictDaily(bubbleId, attempt);
        return;
      }
      if (isDefiniteDailyFailure(error)) {
        await this.host.failDaily(bubbleId, attempt, error);
        return;
      }
      await this.host.commit(() => this.host.holdDaily(bubbleId, attempt, error));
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
      await this.host.commit(() => this.backoff(attempt));
      return;
    }
    const timeoutMs = this.host.timeoutMs ?? RECEIPT_TIMEOUT_MS;
    const pending = startDispatch(this.dispatchHost(), attempt, "background");
    try {
      const run = await this.host.releaseWait(() => this.host.runtime.wait(pending, timeoutMs));
      await this.host.commit(() => this.host.commitStart(bubbleId, run, attempt));
    } catch (error) {
      await this.host.commit(() => {
        this.host.settleStartError(bubbleId, request, error);
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (latest && (latest.state === "submitting" || latest.state === "reconciling")) this.backoff(latest);
      });
      void pending.then((run) => this.host.commit(() => this.host.commitStart(bubbleId, run, attempt))).catch(() => undefined);
    }
  }

  private async checkDailyTry(attempt: AttemptRecord): Promise<void> {
    const payload = JSON.parse(attempt.payload) as DailyAttemptPayload;
    const originId = payload.origin_bubble_id ?? payload.bubbleId;
    if (!originId || !payload.flowId) {
      await this.host.commit(() => this.backoff(attempt));
      return;
    }
    if (!this.host.kernel.tryDailyFlow) throw new Error("核心不支持试跑");
    const timeoutMs = this.host.timeoutMs ?? RECEIPT_TIMEOUT_MS;
    try {
      const result = await this.host.releaseWait(() => this.host.runtime.wait(
        dispatchDaily(this.dispatchHost(), attempt, "background"),
        timeoutMs,
      ));
      await this.host.commit(() => this.host.commitDailyTry(originId, payload, result as DailyTryResult | void, attempt));
    } catch (error) {
      const timeout = error instanceof Error && error.message === "receipt timeout";
      if (!timeout) {
        await this.host.commit(() => this.host.commitDailyTry(originId, payload, undefined, attempt, error));
        return;
      }
      await this.host.commit(() => this.host.holdDaily(originId, attempt, error));
    }
  }

  private backoff(attempt: AttemptRecord): void {
    commitCheckingBackoff(
      this.host.store,
      this.host.now(),
      attempt,
      attempt.operation === "steer" ? "held" : "reconciling",
    );
  }
}
