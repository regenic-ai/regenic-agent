import { selectExecutor, type ExecutorChoice } from "./capabilities";
import { dailyRequest, type DailyOperation } from "./daily";
import { claimDaily, claimStart, claimSteer, dispatchDaily, startDispatch, steerDispatch } from "./command-dispatcher";
import { DISPATCH_TIMEOUT_MS, ISOLATED_NOTE, nextCheckAt, type AttemptRecord } from "./command-attempt";
import type { ExecutionRuntime } from "./execution-runtime";
import { KernelRequestError, type DailyFlowResult, type InputReceipt, type KernelPort, type RunSnapshot, type StartRunInput } from "./kernel";
import { bubbleRoute, canEnterRunningTurn, routeExecutorId, routeMatchesRun } from "./message-route";
import {
  APPLY_WAIT_NOTE as SCHEDULE_APPLY_WAIT_NOTE,
  EXECUTOR_WAIT_NOTE,
  NEXT_TURN_NOTE as SCHEDULE_NEXT_TURN_NOTE,
  planReadyMessage,
  planSteerMessage,
  priorUnresolvedOnChain,
} from "./message-scheduler";
import type { AgentStore, BubbleRecord, RunRecord } from "./store";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const RELEASED = new Set(["released", "left"]);
const NEXT_TURN_NOTE = "这一轮结束后接着处理";
const CHECKING_NOTE = "正在核对";
const SEQUENCE_WAIT_NOTE = "等更早发出的消息";

export interface ConversationLoopHost {
  store: AgentStore;
  kernel: KernelPort;
  executors: ExecutorChoice[];
  preferredExecutor: string | null;
  runtime: ExecutionRuntime;
  commit: (work: () => void | Promise<void>) => Promise<void>;
  observe: (run: RunSnapshot) => Promise<void>;
  consumeDailyChoice: (bubble: BubbleRecord) => Promise<boolean>;
  dailyOperationFor: (daily: NonNullable<ReturnType<typeof dailyRequest>>, bubbleId: string, executorId: string) => DailyOperation;
  finishDailyOperation: (operation: DailyOperation, result: unknown) => Promise<string>;
  finishDailyChoice: (bubbleId: string, operation: DailyOperation, result: unknown) => Promise<string>;
  frontStart: (bubble: BubbleRecord) => StartRunInput | null;
  continueStillBound: (bubble: BubbleRecord, request: StartRunInput) => boolean;
  settleFrontStartError: (bubble: BubbleRecord, request: StartRunInput, error: unknown, alreadySubmitted: boolean) => void;
  rememberRun: (snapshot: RunSnapshot, role: "front" | "task", bubbleId: string | null, taskId: string | null) => void;
  system: (kind: "text", body: string, taskId?: string | null, id?: string) => void;
  acceptLocalCommand: (bubbleId: string) => void;
  currentRoute: () => { executorId: string; chainId: string } | null;
  now: () => Date;
}

/** Dispatch ready starts and steers. Receipt checks stay in ReceiptReconciler. */
export class ConversationLoop {
  private readonly launched: Array<Promise<void>> = [];

  constructor(private readonly host: ConversationLoopHost) {}

  private dispatchHost() {
    return {
      store: this.host.store,
      kernel: this.host.kernel,
      runtime: this.host.runtime,
    };
  }

  async pump(): Promise<void> {
    this.noteSequenceWait();
    for (const run of this.host.store.runs()) {
      if (run.role !== "front" || TERMINAL.has(run.status) || RELEASED.has(run.output_state ?? "")) continue;
      await this.steerOrQueue(run);
    }
    for (let step = 0; step < 20; step += 1) {
      const next = this.nextReadyMessage();
      if (!next) break;
      if (next.note === SEQUENCE_WAIT_NOTE || next.waiting_reason === "sequence") {
        this.host.store.updateBubble(next.id, { note: null, waiting_reason: null });
      }
      if (!next.start_request && await this.host.consumeDailyChoice(next)) continue;
      const daily = !next.start_request && dailyRequest(next.body);
      if (daily) {
        const executor = selectExecutor(
          this.host.executors,
          routeExecutorId(next) ?? this.host.store.meta("executor_id") ?? undefined,
        );
        if (!executor || this.host.preferredExecutor) break;
        const operation = this.host.dailyOperationFor(daily, next.id, executor.id);
        const attempt = claimDaily(this.host.store, next, operation);
        if (!attempt) continue;
        this.launchDaily(next.id, operation, attempt);
        continue;
      }
      const request = this.host.frontStart(next);
      if (!request) break;
      if (!this.host.continueStillBound(next, request)) break;
      const attempt = claimStart(this.host.store, next.id, request);
      if (!attempt) break;
      this.launchStart(next, request, attempt);
    }
    const batch = this.launched.splice(0, this.launched.length);
    await Promise.all(batch);
  }

  launchDaily(bubbleId: string, operation: DailyOperation, attempt: AttemptRecord): void {
    const pending = dispatchDaily(this.dispatchHost(), attempt);
    this.launched.push(this.finishDaily(bubbleId, operation, attempt, pending));
  }

  private async finishDaily(
    bubbleId: string,
    operation: DailyOperation,
    attempt: AttemptRecord,
    pending: Promise<unknown>,
  ): Promise<void> {
    try {
      const result = await this.host.runtime.wait(pending, DISPATCH_TIMEOUT_MS);
      await this.commitDaily(bubbleId, operation, result as DailyFlowResult | void, attempt);
    } catch (error) {
      this.holdDaily(bubbleId, attempt, error);
      void pending.then((result) => this.host.commit(async () => {
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        await this.commitDaily(bubbleId, operation, result as DailyFlowResult | void, latest);
      })).catch(() => undefined);
    }
  }

  private launchStart(bubble: BubbleRecord, request: StartRunInput, attempt: AttemptRecord): void {
    const pending = startDispatch(this.dispatchHost(), attempt);
    this.launched.push(this.finishStart(bubble, request, attempt, pending));
  }

  private async finishStart(
    bubble: BubbleRecord,
    request: StartRunInput,
    attempt: AttemptRecord,
    pending: Promise<RunSnapshot>,
  ): Promise<void> {
    try {
      const run = await this.host.runtime.wait(pending, DISPATCH_TIMEOUT_MS);
      this.commitFrontRun(bubble.id, run, attempt);
      await this.host.observe(run);
    } catch (error) {
      this.host.settleFrontStartError(bubble, { ...request, clientRequestId: attempt.client_request_id }, error, false);
      void pending.then((run) => this.host.commit(async () => {
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        this.commitFrontRun(bubble.id, run, latest);
        await this.host.observe(run);
      })).catch(() => undefined);
    }
  }

  async commitDaily(
    bubbleId: string,
    operation: DailyOperation,
    result: DailyFlowResult | void,
    attempt: AttemptRecord,
  ): Promise<void> {
    const command = this.host.store.commandByBubble(bubbleId);
    const bubble = this.host.store.bubble(bubbleId);
    if (!command || command.state === "cancelled" || bubble?.turn_state === "cancelled") return;
    const latest = this.host.store.attempt(attempt.attempt_id) ?? attempt;
    if (latest.state !== "submitting" && latest.state !== "reconciling") return;
    const phrase = bubble?.body.trim();
    const reply = phrase === "另建一条" || phrase === "改投到这里"
      ? await this.host.finishDailyChoice(bubbleId, operation, result)
      : await this.host.finishDailyOperation(operation, result);
    this.host.store.transaction(() => {
      const current = this.host.store.commandByBubble(bubbleId);
      const unresolved = this.host.store.attempt(attempt.attempt_id);
      if (!current || current.state === "cancelled" || !unresolved) return;
      if (unresolved.state !== "submitting" && unresolved.state !== "reconciling") return;
      const committed = this.host.store.commitAttempt(unresolved.attempt_id, unresolved.version, {
        state: "accepted",
        waiting_reason: null,
        next_check_at: null,
      });
      if (!committed) return;
      this.host.store.setTurn(bubbleId, "done");
      this.host.store.updateCommand(current.command_id, { state: "accepted", waiting_reason: null });
      this.host.system("text", reply, null, "daily-" + bubbleId);
    });
  }

  holdDaily(bubbleId: string, attempt: AttemptRecord, error: unknown): void {
    const command = this.host.store.commandByBubble(bubbleId);
    if (!command || command.state === "cancelled") return;
    const latest = this.host.store.attempt(attempt.attempt_id) ?? attempt;
    if (latest.state !== "submitting" && latest.state !== "reconciling") return;
    const detail = error instanceof Error && error.message ? error.message : "连接中断";
    this.host.store.transaction(() => {
      this.host.store.commitAttempt(latest.attempt_id, latest.version, {
        state: "reconciling",
        waiting_reason: "checking",
        next_check_at: nextCheckAt(this.host.now(), latest.check_count + 1),
        check_count: latest.check_count + 1,
      });
      this.host.store.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "checking" });
      this.host.store.updateBubble(bubbleId, {
        turn_state: "reconciling",
        note: "正在创建：" + detail,
        waiting_reason: "checking",
      });
    });
  }

  commitFrontRun(bubbleId: string, run: RunSnapshot, attempt?: AttemptRecord | null): void {
    this.host.store.transaction(() => {
      const command = this.host.store.commandByBubble(bubbleId);
      const bubble = this.host.store.bubble(bubbleId);
      if (command?.state === "cancelled" || bubble?.turn_state === "cancelled") return;
      this.host.store.setTurn(bubbleId, "running");
      const current = attempt
        ? this.host.store.attempt(attempt.attempt_id) ?? attempt
        : command ? this.host.store.unresolvedAttempt(command.command_id) : null;
      if (current) {
        this.host.store.commitAttempt(current.attempt_id, current.version, {
          state: "accepted",
          returned_run_id: run.run_id,
          waiting_reason: null,
          next_check_at: null,
        });
      }
      if (command) {
        this.host.store.updateCommand(command.command_id, {
          state: "accepted",
          operation: current?.operation ?? (command.operation === "continue" ? "continue" : "start"),
          run_id: run.run_id,
          waiting_reason: null,
        });
      }
      if (!this.host.store.runs().some((item) => item.run_id === run.run_id)) {
        this.host.rememberRun(run, "front", bubbleId, null);
      }
    });
  }

  applySteer(bubbleId: string, receipt: InputReceipt, attempt?: AttemptRecord | null): void {
    this.host.store.transaction(() => {
      const command = this.host.store.commandByBubble(bubbleId);
      const current = attempt
        ? this.host.store.attempt(attempt.attempt_id)
        : command ? this.host.store.unresolvedAttempt(command.command_id) ?? this.host.store.latestAttempt(command.command_id) : null;
      if (current && current.state !== "submitting" && current.state !== "reconciling") return;
      if (receipt.status === "delivered") {
        if (current) {
          this.host.store.commitAttempt(current.attempt_id, current.version, {
            state: "accepted",
            returned_run_id: current.target_run_id,
            waiting_reason: null,
            next_check_at: null,
          });
        }
        this.host.store.updateBubble(bubbleId, { turn_state: "done", note: null, waiting_reason: null });
        if (command) this.host.store.updateCommand(command.command_id, { state: "accepted", waiting_reason: null });
        return;
      }
      if (receipt.status === "rejected") {
        if (current) {
          this.host.store.commitAttempt(current.attempt_id, current.version, {
            state: "rejected",
            waiting_reason: "next_turn",
            next_check_at: null,
          });
        }
        this.host.store.updateBubble(bubbleId, { turn_state: "pending", note: NEXT_TURN_NOTE, waiting_reason: "next_turn" });
        if (command) {
          this.host.store.updateCommand(command.command_id, {
            state: "queued",
            operation: "start",
            run_id: null,
            waiting_reason: "next_turn",
          });
        }
        return;
      }
      if (current) {
        const checkCount = current.check_count + 1;
        this.host.store.commitAttempt(current.attempt_id, current.version, {
          state: "reconciling",
          waiting_reason: "checking",
          check_count: checkCount,
          next_check_at: nextCheckAt(this.host.now(), checkCount),
        });
      }
      this.host.store.updateBubble(bubbleId, { turn_state: "held", note: CHECKING_NOTE, waiting_reason: "checking" });
      if (command) this.host.store.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "checking" });
    });
  }

  noteIsolatedAttempts(): void {
    for (const attempt of this.host.store.attempts()) {
      if (attempt.state !== "isolated") continue;
      const command = this.host.store.command(attempt.command_id);
      const bubble = command ? this.host.store.bubble(command.source_message_id) : null;
      if (!bubble || bubble.note === ISOLATED_NOTE) continue;
      this.host.store.updateBubble(bubble.id, {
        turn_state: "held",
        note: ISOLATED_NOTE,
        waiting_reason: "checking",
      });
    }
  }

  private noteSequenceWait(): void {
    for (const bubble of this.host.store.blockedPending()) {
      if (bubble.note === SEQUENCE_WAIT_NOTE && bubble.waiting_reason === "sequence") continue;
      this.host.store.updateBubble(bubble.id, { note: SEQUENCE_WAIT_NOTE, waiting_reason: "sequence" });
    }
  }

  private nextReadyMessage(): BubbleRecord | null {
    const plan = planReadyMessage(this.host.store.runnablePending(), {
      available: (executorId) => !executorId || Boolean(selectExecutor(this.host.executors, executorId)),
      chainBusy: (chainId) => this.chainWait(chainId) != null,
      chainWait: (chainId) => this.chainWait(chainId),
      currentChain: this.host.store.meta("front_chain"),
      holdWhenUnavailable: (bubble) => !bubble.client_id?.startsWith("continue-"),
    });
    for (const item of plan.waiting) {
      if (item.bubble.note !== item.note || item.bubble.waiting_reason !== item.reason) {
        this.host.store.updateBubble(item.bubble.id, { note: item.note, waiting_reason: item.reason });
      }
    }
    if (plan.next && (plan.next.note === EXECUTOR_WAIT_NOTE || plan.next.note === SCHEDULE_APPLY_WAIT_NOTE || plan.next.note === SCHEDULE_NEXT_TURN_NOTE || plan.next.waiting_reason)) {
      this.host.store.updateBubble(plan.next.id, { note: null, waiting_reason: null });
      plan.next.note = null;
      plan.next.waiting_reason = null;
    }
    if (!plan.next && plan.waiting.length === 0 && this.host.store.nextPending() && !selectExecutor(this.host.executors)) {
      if (this.host.store.meta("executor_notice") !== "missing") {
        this.host.system("text", "还没有能对话的执行器");
        this.host.store.setMeta("executor_notice", "missing");
      }
    }
    return plan.next;
  }

  private unconfirmedOnChain(chainId: string | null): boolean {
    if (!chainId) return false;
    if (priorUnresolvedOnChain({
      commands: this.host.store.commands(),
      attempts: this.host.store.attempts(),
      chainId,
      seq: null,
      currentChain: this.host.store.meta("front_chain"),
    })) {
      return true;
    }
    if (this.host.store.commands().some((command) =>
      command.chain_id === chainId
      && (command.state === "submitting" || command.state === "reconciling")
      && (command.operation === "steer" || !command.run_id || !this.host.store.run(command.run_id)))) {
      return true;
    }
    return this.host.store.bubbles().some((bubble) => {
      if (bubble.role !== "user") return false;
      if (bubble.turn_state !== "running" && bubble.turn_state !== "reconciling" && bubble.turn_state !== "held") return false;
      if (this.host.store.runByBubble(bubble.id) && bubble.turn_state !== "held") return false;
      if (!bubble.start_request && bubble.turn_state !== "held") return false;
      const route = bubbleRoute(bubble);
      return (route?.chainId ?? this.host.store.meta("front_chain")) === chainId;
    });
  }

  private chainWait(chainId: string | null): "active" | "apply" | "unconfirmed" | null {
    if (this.unconfirmedOnChain(chainId)) return "unconfirmed";
    if (this.chainPending(chainId)) return "apply";
    if (this.chainActive(chainId)) return "active";
    return null;
  }

  private chainActive(chainId: string | null): boolean {
    if (!chainId) return false;
    return this.host.store.runs().some((run) =>
      run.role === "front"
      && run.chain_id === chainId
      && !TERMINAL.has(run.status)
      && !RELEASED.has(run.output_state ?? ""));
  }

  private chainPending(chainId: string | null): boolean {
    if (!chainId) return false;
    return this.host.store.runs().some((run) =>
      run.chain_id === chainId && TERMINAL.has(run.status) && !run.applied && !RELEASED.has(run.output_state ?? ""));
  }

  private async steerOrQueue(active: RunRecord): Promise<void> {
    const bound = this.host.executors.find((item) => item.id === active.executor_id);
    if (!bound?.steer) {
      this.markWaiting(active.run_id);
      return;
    }
    for (;;) {
      const current = this.host.store.runs().find((run) => run.run_id === active.run_id);
      if (!current || TERMINAL.has(current.status)) return;
      if (priorUnresolvedOnChain({
        commands: this.host.store.commands(),
        attempts: this.host.store.attempts(),
        chainId: current.chain_id,
        seq: null,
        currentChain: this.host.store.meta("front_chain"),
      })) {
        this.markWaiting(current.run_id);
        return;
      }
      const next = planSteerMessage(
        this.host.store.runnablePending(),
        (bubble) => this.canSteerInto(bubble, current) && !(bubble.steer_run_id === current.run_id && bubble.note === NEXT_TURN_NOTE),
        current.chain_id,
      );
      if (!next) {
        this.markWaiting(current.run_id);
        return;
      }
      if (next.start_request) {
        if (next.note !== NEXT_TURN_NOTE || next.waiting_reason !== "next_turn") {
          this.host.store.updateBubble(next.id, { note: NEXT_TURN_NOTE, waiting_reason: "next_turn", steer_run_id: current.run_id });
        }
        return;
      }
      const requestId = next.client_request_id ?? `steer-${next.id}`;
      const attempt = claimSteer(this.host.store, next, current, requestId);
      if (!attempt) return;
      const pending = steerDispatch(this.dispatchHost(), attempt);
      this.launched.push(this.finishSteer(next.id, current.run_id, attempt, pending));
      return;
    }
  }

  private async finishSteer(
    bubbleId: string,
    runId: string,
    attempt: AttemptRecord,
    pending: Promise<InputReceipt>,
  ): Promise<void> {
    try {
      const receipt = await this.host.runtime.wait(pending, DISPATCH_TIMEOUT_MS);
      this.applySteer(bubbleId, receipt, attempt);
    } catch (error) {
      void pending.then((receipt) => this.host.commit(() => {
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        this.applySteer(bubbleId, receipt, latest);
      })).catch(() => undefined);
      if (error instanceof KernelRequestError && error.code === "steer_unsupported") {
        this.releaseSteerClaim(bubbleId);
        this.markWaiting(runId);
        return;
      }
      this.host.store.transaction(() => {
        this.host.store.updateBubble(bubbleId, { turn_state: "held", note: CHECKING_NOTE, waiting_reason: "checking" });
        const command = this.host.store.commandByBubble(bubbleId);
        if (command) this.host.store.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "checking" });
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (latest) {
          const checkCount = latest.check_count + 1;
          this.host.store.commitAttempt(latest.attempt_id, latest.version, {
            state: "reconciling",
            waiting_reason: "checking",
            check_count: checkCount,
            next_check_at: nextCheckAt(this.host.now(), checkCount),
          });
        }
      });
    }
  }

  private markWaiting(runId: string): void {
    const blocked = new Set(this.host.store.blockedPending().map((item) => item.id));
    const active = this.host.store.run(runId);
    for (const bubble of this.host.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "pending" || blocked.has(bubble.id)) continue;
      if (bubble.waiting_reason === "executor_offline") continue;
      if (active && !this.canSteerInto(bubble, active) && bubbleRoute(bubble)) {
        if (bubble.note !== NEXT_TURN_NOTE || bubble.waiting_reason !== "next_turn") {
          this.host.store.updateBubble(bubble.id, { note: NEXT_TURN_NOTE, waiting_reason: "next_turn" });
        }
        continue;
      }
      this.host.store.updateBubble(bubble.id, { note: NEXT_TURN_NOTE, waiting_reason: "next_turn", steer_run_id: runId });
    }
  }

  private canSteerInto(bubble: BubbleRecord, run: RunRecord): boolean {
    if (!canEnterRunningTurn(bubble, run, Boolean(dailyRequest(bubble.body))) && bubbleRoute(bubble)) {
      return false;
    }
    if (dailyRequest(bubble.body) || bubble.start_request) return false;
    const route = bubbleRoute(bubble) ?? this.host.currentRoute();
    return routeMatchesRun(route, run);
  }

  private releaseSteerClaim(bubbleId: string): void {
    this.host.store.transaction(() => {
      const command = this.host.store.commandByBubble(bubbleId);
      const attempt = command ? this.host.store.unresolvedAttempt(command.command_id) : null;
      if (attempt) {
        this.host.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "rejected",
          waiting_reason: null,
        });
      }
      if (command && (command.state === "submitting" || command.state === "reconciling")) {
        this.host.store.updateCommand(command.command_id, {
          state: "queued",
          operation: "start",
          run_id: null,
          waiting_reason: null,
        });
      }
      this.host.store.updateBubble(bubbleId, {
        turn_state: "pending",
        note: NEXT_TURN_NOTE,
        waiting_reason: "next_turn",
      });
    });
  }
}
