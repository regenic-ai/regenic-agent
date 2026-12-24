import { selectExecutor, type ExecutorChoice } from "./capabilities";
import { dailyRequest, type DailyOperation } from "./daily";
import { claimDaily, claimStart, claimSteer, dispatchDaily, startDispatch, steerDispatch, type DailyAttemptPayload } from "./command-dispatcher";
import { DISPATCH_TIMEOUT_MS, ISOLATED_NOTE, type AttemptRecord } from "./command-attempt";
import { CommandCommitter } from "./command-commit";
import type { ExecutionRuntime } from "./execution-runtime";
import { isDailyAddressConflict, isDefiniteDailyFailure, KernelRequestError, type DailyFlowResult, type DailyTryResult, type InputReceipt, type KernelPort, type RunSnapshot, type StartRunInput } from "./kernel";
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

function commandFlowId(payload: string | null): string | undefined {
  if (!payload) return undefined;
  try {
    const parsed = JSON.parse(payload) as { flowId?: string; similarId?: string };
    return parsed.flowId ?? parsed.similarId;
  } catch {
    return undefined;
  }
}

function dailyHoldNote(attempt: AttemptRecord, detail: string): string {
  try {
    const payload = attempt.payload ? JSON.parse(attempt.payload) as { kind?: string } : {};
    return (payload.kind === "retarget" ? "正在改投：" : "正在创建：") + detail;
  } catch {
    return "正在创建：" + detail;
  }
}

function unknownTryResult(error: unknown): boolean {
  if (error instanceof KernelRequestError) {
    return error.httpStatus >= 500 || error.httpStatus === 409 || error.httpStatus < 400;
  }
  if (error instanceof TypeError) return true;
  const message = error instanceof Error ? error.message : "";
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket hang up|aborted/i.test(message);
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const RELEASED = new Set(["released", "left"]);
const NEXT_TURN_NOTE = "这一轮结束后接着处理";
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
  dailyOperationFromBubble: (bubbleId: string) => DailyOperation | null;
  finishDailyOperation: (operation: DailyOperation, result: unknown) => string;
  finishDailyChoice: (bubbleId: string, operation: DailyOperation, result: unknown) => string;
  conflictDaily: (bubbleId: string, attempt: AttemptRecord) => Promise<void>;
  failDaily: (bubbleId: string, attempt: AttemptRecord, error: unknown) => Promise<void>;
  finishDailyTry: (bubbleId: string, payload: DailyAttemptPayload, result: DailyTryResult | void) => Promise<string>;
  queueDailyTry: (bubbleId: string, operation: DailyOperation, flowId: string) => void;
  releaseWait: <T>(work: () => Promise<T>) => Promise<T>;
  detach: <T>(work: () => T) => T;
  waitForFollowUp: () => Promise<void>;
  frontStart: (bubble: BubbleRecord) => StartRunInput | null;
  continueStillBound: (bubble: BubbleRecord, request: StartRunInput) => boolean;
  settleFrontStartError: (bubble: BubbleRecord, request: StartRunInput, error: unknown, alreadySubmitted: boolean) => void;
  rememberRun: (snapshot: RunSnapshot, role: "front" | "task", bubbleId: string | null, taskId: string | null) => void;
  system: (kind: "text", body: string, taskId?: string | null, id?: string) => void;
  acceptLocalCommand: (bubbleId: string) => void;
  currentRoute: () => { executorId: string; chainId: string } | null;
  scheduleTools: () => boolean;
  now: () => Date;
}

/** Dispatch ready starts and steers. Receipt checks stay in ReceiptReconciler. */
export class ConversationLoop {
  private readonly launched = new Set<Promise<void>>();
  private readonly committer: CommandCommitter;

  constructor(private readonly host: ConversationLoopHost) {
    this.committer = new CommandCommitter(host.store, host.now);
  }

  private dispatchHost() {
    return {
      store: this.host.store,
      kernel: this.host.kernel,
      runtime: this.host.runtime,
    };
  }

  async pump(): Promise<void> {
    await this.dispatchReady();
    while (this.launched.size > 0) {
      const pending = [...this.launched];
      await this.host.releaseWait(() => Promise.race([
        Promise.race(pending.map((item) => item.then(() => undefined, () => undefined))),
        this.host.waitForFollowUp(),
      ]));
      await this.dispatchReady();
    }
  }

  private async dispatchReady(): Promise<void> {
    this.noteSequenceWait();
    this.recoverAcceptedDailyTries();
    this.dispatchReadyTries();
    if (this.host.store.runnablePending().length > 0) {
      for (const run of this.host.store.openFrontRuns()) {
        if (RELEASED.has(run.output_state ?? "")) continue;
        await this.steerOrQueue(run);
      }
    }
    for (let step = 0; step < 20; step += 1) {
      const next = this.nextReadyMessage();
      if (!next) break;
      if (next.note === SEQUENCE_WAIT_NOTE || next.waiting_reason === "sequence") {
        this.host.store.updateBubble(next.id, { note: null, waiting_reason: null });
      }
      if (!this.host.scheduleTools() && !next.start_request && await this.host.consumeDailyChoice(next)) continue;
      const daily = !this.host.scheduleTools() && !next.start_request && dailyRequest(next.body);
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
  }

  private dispatchReadyTries(): void {
    for (const command of this.host.store.commandsInState("queued", "daily-try")) {
      if (command.waiting_reason === "verify") continue;
      const payload = command.payload ? JSON.parse(command.payload) as DailyAttemptPayload : null;
      if (!payload?.bubbleId || !payload.flow) continue;
      const origin = this.host.store.bubble(payload.origin_bubble_id ?? payload.bubbleId);
      if (!origin || origin.turn_state === "cancelled") continue;
      const attempt = claimDaily(this.host.store, {
        ...origin,
        id: command.source_message_id,
        client_request_id: command.client_request_id,
      }, {
        id: payload.origin_bubble_id ?? payload.bubbleId,
        time: payload.time,
        topic: payload.topic,
        executorId: payload.executorId,
        flow: payload.flow,
        status: "confirmed",
      }, payload);
      if (!attempt) continue;
      this.launchDailyTry(payload.origin_bubble_id ?? payload.bubbleId, payload, attempt);
    }
  }

  launchDaily(bubbleId: string, operation: DailyOperation, attempt: AttemptRecord): void {
    const pending = dispatchDaily(this.dispatchHost(), attempt);
    this.track(this.host.detach(() => this.finishDaily(bubbleId, operation, attempt, pending)));
  }

  private launchDailyTry(bubbleId: string, payload: DailyAttemptPayload, attempt: AttemptRecord): void {
    const pending = dispatchDaily(this.dispatchHost(), attempt);
    this.track(this.host.detach(() => this.finishDailyTry(bubbleId, payload, attempt, pending)));
  }

  private track(work: Promise<void>): void {
    const pending = work.finally(() => {
      this.launched.delete(pending);
    });
    this.launched.add(pending);
  }

  private async finishDaily(
    bubbleId: string,
    operation: DailyOperation,
    attempt: AttemptRecord,
    pending: Promise<unknown>,
  ): Promise<void> {
    try {
      const result = await this.host.runtime.wait(pending, DISPATCH_TIMEOUT_MS);
      await this.host.commit(() => this.commitDaily(bubbleId, operation, result as DailyFlowResult | void, attempt));
    } catch (error) {
      if (isDailyAddressConflict(error)) {
        await this.host.conflictDaily(bubbleId, attempt);
        return;
      }
      if (isDefiniteDailyFailure(error)) {
        await this.host.failDaily(bubbleId, attempt, error);
        return;
      }
      this.holdDaily(bubbleId, attempt, error);
      void pending.then((result) => this.host.commit(async () => {
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        await this.commitDaily(bubbleId, operation, result as DailyFlowResult | void, latest);
      })).catch((late) => {
        if (isDailyAddressConflict(late)) {
          void this.host.conflictDaily(bubbleId, attempt);
          return;
        }
        if (isDefiniteDailyFailure(late)) void this.host.failDaily(bubbleId, attempt, late);
      });
    }
  }

  private launchStart(bubble: BubbleRecord, request: StartRunInput, attempt: AttemptRecord): void {
    const pending = startDispatch(this.dispatchHost(), attempt);
    this.track(this.host.detach(() => this.finishStart(bubble, request, attempt, pending)));
  }

  private async finishStart(
    bubble: BubbleRecord,
    request: StartRunInput,
    attempt: AttemptRecord,
    pending: Promise<RunSnapshot>,
  ): Promise<void> {
    try {
      const run = await this.host.runtime.wait(pending, DISPATCH_TIMEOUT_MS);
      await this.host.commit(async () => {
        this.commitFrontRun(bubble.id, run, attempt);
        await this.host.observe(run);
      });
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
    result: DailyFlowResult | { schedule?: string; enabled?: boolean } | void,
    attempt: AttemptRecord,
  ): Promise<void> {
    const command = this.host.store.commandByBubble(bubbleId);
    const bubble = this.host.store.bubble(bubbleId);
    if (!command || command.state === "cancelled" || bubble?.turn_state === "cancelled") return;
    const latest = this.host.store.attempt(attempt.attempt_id) ?? attempt;
    if (latest.state !== "submitting" && latest.state !== "reconciling") return;
    const phrase = bubble?.body.trim();
    const saved = result as DailyFlowResult | { id?: string; schedule?: string; enabled?: boolean } | undefined;
    const latestAttempt = this.host.store.latestAttempt(command.command_id) ?? attempt;
    const payload = latestAttempt?.payload ? JSON.parse(latestAttempt.payload) as DailyAttemptPayload : null;
    const flowId = phrase === "改投到这里"
      ? payload?.similarId
      : saved && "id" in saved ? saved.id : operation.flowId;
    const pausedRetarget = phrase === "改投到这里" && saved && "enabled" in saved && saved.enabled === false;
    const needsTry = (phrase === "另建一条" || phrase === "改投到这里") && Boolean(flowId) && Boolean(this.host.kernel.tryDailyFlow) && !pausedRetarget;
    let accepted = false;
    this.host.store.transaction(() => {
      const reply = phrase === "另建一条" || phrase === "改投到这里"
        ? this.host.finishDailyChoice(bubbleId, operation, result)
        : this.host.finishDailyOperation(operation, result);
      accepted = this.committer.acceptDaily(bubbleId, attempt, Boolean(needsTry && flowId), flowId);
      if (!accepted) return;
      if (needsTry && flowId) this.host.queueDailyTry(bubbleId, operation, flowId);
      if (reply) this.host.system("text", reply, null, "daily-" + bubbleId);
    });
    if (!accepted) return;
    if (needsTry) this.dispatchReadyTries();
  }

  private recoverAcceptedDailyTries(): void {
    if (!this.host.kernel.tryDailyFlow) return;
    for (const command of this.host.store.commandsInState("accepted", "daily")) {
      const bubble = this.host.store.bubble(command.source_message_id);
      if (!bubble || bubble.turn_state === "cancelled" || bubble.turn_state === "done") continue;
      if (bubble.note !== "配置已保存" && bubble.turn_state !== "reconciling") continue;
      if (this.host.store.commandByBubble(`try:${bubble.id}`)) continue;
      const operation = this.host.dailyOperationFromBubble(bubble.id);
      const flowId = operation?.flowId ?? commandFlowId(command.payload);
      if (!operation || !flowId) continue;
      this.host.queueDailyTry(bubble.id, operation, flowId);
    }
  }

  private async finishDailyTry(
    bubbleId: string,
    payload: DailyAttemptPayload,
    attempt: AttemptRecord,
    pending: Promise<unknown>,
  ): Promise<void> {
    try {
      const result = await this.host.runtime.wait(pending, DISPATCH_TIMEOUT_MS);
      await this.host.commit(() => this.commitDailyTry(bubbleId, payload, result as DailyTryResult | void, attempt));
    } catch (error) {
      const timeout = error instanceof Error && error.message === "receipt timeout";
      if (!timeout) {
        await this.host.commit(() => this.commitDailyTry(bubbleId, payload, undefined, attempt, error));
        return;
      }
      this.holdDaily(bubbleId, attempt, error);
      void pending.then((result) => this.host.commit(async () => {
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        await this.commitDailyTry(bubbleId, payload, result as DailyTryResult | void, latest);
      })).catch(() => undefined);
    }
  }

  async commitDailyTry(
    bubbleId: string,
    payload: DailyAttemptPayload,
    result: DailyTryResult | void,
    attempt: AttemptRecord,
    error?: unknown,
  ): Promise<void> {
    const command = this.host.store.command(attempt.command_id);
    const bubble = this.host.store.bubble(bubbleId);
    if (!command || command.state === "cancelled" || bubble?.turn_state === "cancelled") return;
    const latest = this.host.store.attempt(attempt.attempt_id) ?? attempt;
    if (latest.state !== "submitting" && latest.state !== "reconciling") return;
    if (error && unknownTryResult(error)) {
      this.holdDaily(bubbleId, attempt, error);
      return;
    }
    const note = error
      ? "这次没有触发成功。" + (error instanceof Error ? error.message : "")
      : await this.host.finishDailyTry(bubbleId, payload, result);
    if (!this.committer.acceptDailyTry(bubbleId, attempt)) return;
    if (note) {
      const shown = this.host.store.bubble("daily-" + bubbleId);
      if (shown) this.host.store.updateBubble(shown.id, { body: shown.body + (note.startsWith(" ") ? note : " " + note) });
      else this.host.system("text", note, null, "daily-try-" + bubbleId);
    }
  }

  holdDaily(bubbleId: string, attempt: AttemptRecord, error: unknown): void {
    const command = this.host.store.command(attempt.command_id) ?? this.host.store.commandByBubble(bubbleId);
    if (!command || command.state === "cancelled") return;
    const latest = this.host.store.attempt(attempt.attempt_id) ?? attempt;
    if (latest.state !== "submitting" && latest.state !== "reconciling") return;
    const detail = error instanceof Error && error.message ? error.message : "连接中断";
    this.committer.holdDaily(bubbleId, latest, dailyHoldNote(latest, detail));
  }

  commitFrontRun(bubbleId: string, run: RunSnapshot, attempt?: AttemptRecord | null): void {
    if (!this.committer.acceptStart(bubbleId, run, attempt)) return;
    if (!this.host.store.runs().some((item) => item.run_id === run.run_id)) {
      this.host.rememberRun(run, "front", bubbleId, null);
    }
  }

  applySteer(bubbleId: string, receipt: InputReceipt, attempt?: AttemptRecord | null): void {
    if (receipt.status === "delivered") {
      this.committer.acceptSteer(bubbleId, attempt);
      return;
    }
    if (receipt.status === "rejected") {
      this.committer.rejectSteer(bubbleId, attempt);
      return;
    }
    this.committer.markSteerChecking(bubbleId, attempt);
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
    return this.host.store.openFrontRuns().some((run) =>
      run.chain_id === chainId
      && !RELEASED.has(run.output_state ?? ""));
  }

  private chainPending(chainId: string | null): boolean {
    if (!chainId) return false;
    return this.host.store.openRuns().some((run) =>
      run.chain_id === chainId && TERMINAL.has(run.status) && !run.applied && !RELEASED.has(run.output_state ?? ""));
  }

  private async steerOrQueue(active: RunRecord): Promise<void> {
    const bound = this.host.executors.find((item) => item.id === active.executor_id);
    if (!bound?.steer) {
      this.markWaiting(active.run_id, "next_turn");
      return;
    }
    for (;;) {
      const current = this.host.store.run(active.run_id);
      if (!current || TERMINAL.has(current.status)) return;
      if (priorUnresolvedOnChain({
        commands: this.host.store.commands(),
        attempts: this.host.store.attempts(),
        chainId: current.chain_id,
        seq: null,
        currentChain: this.host.store.meta("front_chain"),
      })) {
        this.markWaiting(current.run_id, "unconfirmed");
        return;
      }
      const next = planSteerMessage(
        this.host.store.runnablePending(),
        (bubble) => this.canSteerInto(bubble, current) && !(bubble.steer_run_id === current.run_id && bubble.note === NEXT_TURN_NOTE),
        current.chain_id,
      );
      if (!next) {
        this.markWaiting(current.run_id, "next_turn");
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
      this.track(this.host.detach(() => this.finishSteer(next.id, current.run_id, attempt, pending)));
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
      await this.host.commit(() => {
        this.applySteer(bubbleId, receipt, attempt);
      });
      const latest = this.host.store.attempt(attempt.attempt_id);
      if (latest && (latest.state === "submitting" || latest.state === "reconciling")) {
        this.committer.backoff(latest, "held");
      }
    } catch (error) {
      void pending.then((receipt) => this.host.commit(() => {
        const latest = this.host.store.attempt(attempt.attempt_id);
        if (!latest || (latest.state !== "submitting" && latest.state !== "reconciling")) return;
        this.applySteer(bubbleId, receipt, latest);
      })).catch(() => undefined);
      if (error instanceof KernelRequestError && error.code === "steer_unsupported") {
        this.releaseSteerClaim(bubbleId);
        this.markWaiting(runId, "next_turn");
        return;
      }
      this.committer.markSteerChecking(bubbleId, attempt);
      const latest = this.host.store.attempt(attempt.attempt_id);
      if (latest) this.committer.backoff(latest, "held");
    }
  }

  private markWaiting(runId: string, hold: "next_turn" | "unconfirmed"): void {
    const blocked = new Set(this.host.store.blockedPending().map((item) => item.id));
    const active = this.host.store.run(runId);
    for (const bubble of this.host.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "pending" || blocked.has(bubble.id)) continue;
      if (bubble.waiting_reason === "executor_offline") continue;
      if (hold === "unconfirmed") {
        if (bubble.note !== SCHEDULE_APPLY_WAIT_NOTE || bubble.waiting_reason !== "apply_wait") {
          this.host.store.updateBubble(bubble.id, { note: SCHEDULE_APPLY_WAIT_NOTE, waiting_reason: "apply_wait" });
        }
        continue;
      }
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
    if ((!this.host.scheduleTools() && dailyRequest(bubble.body)) || bubble.start_request) return false;
    const route = bubbleRoute(bubble) ?? this.host.currentRoute();
    return routeMatchesRun(route, run);
  }

  private releaseSteerClaim(bubbleId: string): void {
    this.committer.releaseSteerUnsupported(bubbleId);
  }
}
