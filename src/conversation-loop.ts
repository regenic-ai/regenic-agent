import { selectExecutor, type ExecutorChoice } from "./capabilities";
import { claimStart, claimSteer, startDispatch, steerDispatch } from "./command-dispatcher";
import { DISPATCH_TIMEOUT_MS, ISOLATED_NOTE, type AttemptRecord } from "./command-attempt";
import { CommandCommitter } from "./command-commit";
import type { ExecutionRuntime } from "./execution-runtime";
import { KernelRequestError, type InputReceipt, type KernelPort, type RunSnapshot, type StartRunInput } from "./kernel";
import { bubbleRoute, canEnterRunningTurn, routeMatchesRun } from "./message-route";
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
const SEQUENCE_WAIT_NOTE = "等更早发出的消息";

export interface ConversationLoopHost {
  store: AgentStore;
  kernel: KernelPort;
  executors: ExecutorChoice[];
  preferredExecutor: string | null;
  runtime: ExecutionRuntime;
  commit: (work: () => void | Promise<void>) => Promise<void>;
  observe: (run: RunSnapshot) => Promise<void>;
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
      const request = this.host.frontStart(next);
      if (!request) break;
      if (!this.host.continueStillBound(next, request)) break;
      const attempt = claimStart(this.host.store, next.id, request);
      if (!attempt) break;
      // A queued prompt can predate the previous turn's tools and questions.
      this.host.store.setMeta("dispatched_at:" + next.id, this.host.now().toISOString());
      this.launchStart(next, request, attempt);
    }
  }

  private track(work: Promise<void>): void {
    const pending = work.finally(() => {
      this.launched.delete(pending);
    });
    this.launched.add(pending);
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
      // A client-tool answer owns the continuation. Free text submitted while
      // that interaction is open belongs to the next turn, even on steerable runs.
      const waitingForAnswer = this.host.store.cardsForRun(current.run_id).some(card =>
        card.type === "question" && ["open", "submitting", "checking", "continuing"].includes(card.status));
      if (waitingForAnswer || current.status === "waiting_human") {
        this.markWaiting(current.run_id, "next_turn");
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
    if (!active) return;
    for (const bubble of this.host.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "pending" || blocked.has(bubble.id)) continue;
      if (bubble.waiting_reason === "executor_offline") continue;
      // Waiting is local to the command route, even when another chat is active.
      if (!routeMatchesRun(bubbleRoute(bubble) ?? this.host.currentRoute(), active)) continue;
      if (hold === "unconfirmed") {
        if (bubble.note !== SCHEDULE_APPLY_WAIT_NOTE || bubble.waiting_reason !== "apply_wait") {
          this.host.store.updateBubble(bubble.id, { note: SCHEDULE_APPLY_WAIT_NOTE, waiting_reason: "apply_wait" });
        }
        continue;
      }
      if (!this.canSteerInto(bubble, active) && bubbleRoute(bubble)) {
        if (bubble.note !== NEXT_TURN_NOTE || bubble.waiting_reason !== "next_turn") {
          this.host.store.updateBubble(bubble.id, { note: NEXT_TURN_NOTE, waiting_reason: "next_turn" });
        }
        continue;
      }
      this.host.store.updateBubble(bubble.id, { note: NEXT_TURN_NOTE, waiting_reason: "next_turn", steer_run_id: runId });
    }
  }

  private canSteerInto(bubble: BubbleRecord, run: RunRecord): boolean {
    if (!canEnterRunningTurn(bubble, run) && bubbleRoute(bubble)) {
      return false;
    }
    if (bubble.start_request) return false;
    const route = bubbleRoute(bubble) ?? this.host.currentRoute();
    return routeMatchesRun(route, run);
  }

  private releaseSteerClaim(bubbleId: string): void {
    this.committer.releaseSteerUnsupported(bubbleId);
  }
}
