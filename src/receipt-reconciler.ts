import {
  isDue,
  nextCheckAt,
  RECEIPT_CONCURRENCY,
  RECEIPT_TIMEOUT_MS,
  type AttemptRecord,
} from "./command-attempt";
import type { DailyAttemptPayload } from "./command-dispatcher";
import type { DailyOperation } from "./daily";
import type { ExecutionRuntime } from "./execution-runtime";
import type { DailyFlowResult, InputReceipt, KernelPort, StartRunInput } from "./kernel";
import { parseStartRequest } from "./start-request";
import type { AgentStore } from "./store";

export interface ReceiptReconcilerHost {
  store: AgentStore;
  kernel: KernelPort;
  runtime: ExecutionRuntime;
  now: () => Date;
  commit: (work: () => void | Promise<void>) => Promise<void>;
  applySteer: (bubbleId: string, receipt: InputReceipt, attempt: AttemptRecord) => void;
  commitStart: (bubbleId: string, run: Awaited<ReturnType<KernelPort["startRun"]>>, attempt: AttemptRecord) => Promise<void>;
  settleStartError: (bubbleId: string, request: StartRunInput, error: unknown) => void;
  commitDaily: (bubbleId: string, operation: DailyOperation, result: DailyFlowResult | void, attempt: AttemptRecord) => Promise<void>;
  holdDaily: (bubbleId: string, attempt: AttemptRecord, error: unknown) => void;
  dailyOperationFor: (bubbleId: string) => DailyOperation | null;
  timeoutMs?: number;
  concurrency?: number;
}

/**
 * Check original receipts independently of dispatch.
 * One real in-flight query per attempt. Failures stay unknown and back off.
 */
export class ReceiptReconciler {
  constructor(private readonly host: ReceiptReconcilerHost) {}

  busy(attemptId: string): boolean {
    return this.host.runtime.busy(`getInput:${attemptId}`)
      || this.host.runtime.busy(`start:${attemptId}`)
      || this.host.runtime.busy(`steer:${attemptId}`)
      || this.host.runtime.busy(`daily:${attemptId}`);
  }

  async reconcileDue(onlyAttemptIds?: ReadonlySet<string>): Promise<void> {
    const now = this.host.now();
    const due = this.host.store.dueAttempts(now.toISOString())
      .filter((attempt) => isDue(attempt.next_check_at, now) && !this.busy(attempt.attempt_id))
      .filter((attempt) => !onlyAttemptIds || onlyAttemptIds.has(attempt.attempt_id))
      .slice(0, this.host.concurrency ?? RECEIPT_CONCURRENCY);
    await Promise.all(due.map((attempt) => this.checkAttempt(attempt)));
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
      if (current.operation === "daily") {
        await this.checkDaily(current, bubble.id);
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
    const pending = this.host.runtime.invoke(
      `getInput:${attempt.attempt_id}`,
      () => this.host.kernel.getInput(runId, attempt.client_request_id),
    );
    let receipt: InputReceipt | null;
    try {
      receipt = await this.host.runtime.wait(pending, timeoutMs);
    } catch {
      this.backoff(attempt);
      void pending.then((late) => this.host.commit(() => {
        if (!late) return;
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        this.host.applySteer(bubbleId, late, latest);
      })).catch(() => undefined);
      return;
    }
    if (receipt) {
      this.host.applySteer(bubbleId, receipt, attempt);
      const latest = this.host.store.attempt(attempt.attempt_id);
      if (latest && (latest.state === "submitting" || latest.state === "reconciling")) this.backoff(latest);
      return;
    }
    const run = this.host.store.run(runId);
    if (!run || run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      this.backoff(attempt);
      return;
    }
    const replay = this.host.runtime.invoke(
      `steer:${attempt.attempt_id}`,
      () => this.host.kernel.steerRun(runId, {
        text: JSON.parse(attempt.payload).text ?? "",
        clientRequestId: attempt.client_request_id,
      }),
    );
    try {
      const replayed = await this.host.runtime.wait(replay, timeoutMs);
      this.host.applySteer(bubbleId, replayed, attempt);
      const latest = this.host.store.attempt(attempt.attempt_id);
      if (latest && (latest.state === "submitting" || latest.state === "reconciling")) this.backoff(latest);
    } catch {
      this.backoff(attempt);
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
    const payload = JSON.parse(attempt.payload) as DailyAttemptPayload;
    try {
      let result: DailyFlowResult | { schedule?: string } | void;
      if (payload.kind === "retarget") {
        if (!this.host.kernel.retargetDailyFlow || !payload.similarId) throw new Error("核心不支持改投");
        result = await this.host.runtime.wait(
          this.host.runtime.invoke(`daily:${attempt.attempt_id}`, () => this.host.kernel.retargetDailyFlow!(payload.similarId!, payload.flow)),
          timeoutMs,
        );
      } else {
        if (!this.host.kernel.ensureDailyFlow) throw new Error("核心不支持定时调研");
        result = await this.host.runtime.wait(
          this.host.runtime.invoke(
            `daily:${attempt.attempt_id}`,
            () => this.host.kernel.ensureDailyFlow!(payload.flow, payload.create ? { create: true } : undefined),
          ),
          timeoutMs,
        );
      }
      if (!operation) {
        this.backoff(attempt);
        return;
      }
      await this.host.commitDaily(bubbleId, operation, result as DailyFlowResult | void, attempt);
    } catch (error) {
      this.host.holdDaily(bubbleId, attempt, error);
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
    const pending = this.host.runtime.invoke(`start:${attempt.attempt_id}`, () => this.host.kernel.startRun(request));
    try {
      const run = await this.host.runtime.wait(pending, timeoutMs);
      await this.host.commitStart(bubbleId, run, attempt);
    } catch (error) {
      this.host.settleStartError(bubbleId, request, error);
      const latest = this.host.store.attempt(attempt.attempt_id);
      if (latest && (latest.state === "submitting" || latest.state === "reconciling")) this.backoff(latest);
      void pending.then((run) => this.host.commit(() => this.host.commitStart(bubbleId, run, attempt))).catch(() => undefined);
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
