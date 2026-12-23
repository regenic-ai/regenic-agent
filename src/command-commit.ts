import { nextCheckAt, type AttemptRecord } from "./command-attempt";
import type { RunSnapshot } from "./kernel-port";
import type { AgentStore, CommandRecord } from "./store";

const NEXT_TURN_NOTE = "这一轮结束后接着处理";
const CHECKING_NOTE = "正在核对";

/**
 * The only execution-state writer. Callers submit a receipt; this module
 * applies the legal attempt, command, and bubble transition in one place.
 */
export class CommandCommitter {
  constructor(
    private readonly store: AgentStore,
    private readonly now: () => Date,
  ) {}

  backoff(attempt: AttemptRecord, bubbleTurn: "held" | "reconciling" = "held"): AttemptRecord | null {
    return commitCheckingBackoff(this.store, this.now(), attempt, bubbleTurn);
  }

  acceptStart(bubbleId: string, run: RunSnapshot, attempt?: AttemptRecord | null): boolean {
    let accepted = false;
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const bubble = this.store.bubble(bubbleId);
      if (command?.state === "cancelled" || bubble?.turn_state === "cancelled") return;
      this.store.setTurn(bubbleId, "running");
      const current = attempt
        ? this.store.attempt(attempt.attempt_id) ?? attempt
        : command ? this.store.unresolvedAttempt(command.command_id) : null;
      if (current) {
        this.store.commitAttempt(current.attempt_id, current.version, {
          state: "accepted",
          returned_run_id: run.run_id,
          waiting_reason: null,
          next_check_at: null,
        });
      }
      if (command) {
        this.store.updateCommand(command.command_id, {
          state: "accepted",
          operation: current?.operation ?? (command.operation === "continue" ? "continue" : "start"),
          run_id: run.run_id,
          waiting_reason: null,
        });
      }
      accepted = true;
    });
    return accepted;
  }

  acceptSteer(bubbleId: string, attempt?: AttemptRecord | null): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const current = this.currentAttempt(command, attempt);
      if (current && current.state !== "submitting" && current.state !== "reconciling") return;
      if (current) {
        this.store.commitAttempt(current.attempt_id, current.version, {
          state: "accepted",
          returned_run_id: current.target_run_id,
          waiting_reason: null,
          next_check_at: null,
        });
      }
      this.store.updateBubble(bubbleId, { turn_state: "done", note: null, waiting_reason: null });
      if (command) this.store.updateCommand(command.command_id, { state: "accepted", waiting_reason: null });
    });
  }

  rejectSteer(bubbleId: string, attempt?: AttemptRecord | null): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const current = this.currentAttempt(command, attempt);
      if (current && current.state !== "submitting" && current.state !== "reconciling") return;
      if (current) {
        this.store.commitAttempt(current.attempt_id, current.version, {
          state: "rejected",
          waiting_reason: "next_turn",
          next_check_at: null,
        });
      }
      this.store.updateBubble(bubbleId, { turn_state: "pending", note: NEXT_TURN_NOTE, waiting_reason: "next_turn" });
      if (command) {
        this.store.updateCommand(command.command_id, {
          state: "queued",
          operation: "start",
          run_id: null,
          waiting_reason: "next_turn",
        });
      }
    });
  }

  markSteerChecking(bubbleId: string, attempt?: AttemptRecord | null): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const current = this.currentAttempt(command, attempt);
      if (current && current.state !== "submitting" && current.state !== "reconciling") return;
      if (current) {
        this.store.commitAttempt(current.attempt_id, current.version, {
          state: "reconciling",
          waiting_reason: "checking",
        });
      }
      this.store.updateBubble(bubbleId, { turn_state: "held", note: CHECKING_NOTE, waiting_reason: "checking" });
      if (command) this.store.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "checking" });
    });
  }

  acceptDaily(bubbleId: string, attempt: AttemptRecord, keepOpen: boolean, flowId?: string): boolean {
    let accepted = false;
    this.store.transaction(() => {
      const current = this.store.commandByBubble(bubbleId);
      const unresolved = this.store.attempt(attempt.attempt_id);
      if (!current || current.state === "cancelled" || !unresolved) return;
      if (unresolved.state !== "submitting" && unresolved.state !== "reconciling") return;
      const committed = this.store.commitAttempt(unresolved.attempt_id, unresolved.version, {
        state: "accepted",
        waiting_reason: null,
        next_check_at: null,
      });
      if (!committed) return;
      let payload = current.payload;
      if (flowId) {
        try {
          payload = JSON.stringify({ ...(current.payload ? JSON.parse(current.payload) as Record<string, unknown> : {}), flowId });
        } catch {
          payload = JSON.stringify({ flowId });
        }
      }
      this.store.updateCommand(current.command_id, { state: "accepted", waiting_reason: null, payload });
      if (keepOpen) {
        this.store.updateBubble(bubbleId, { turn_state: "reconciling", note: "配置已保存", waiting_reason: "reconciling" });
      } else {
        this.store.setTurn(bubbleId, "done");
      }
      accepted = true;
    });
    return accepted;
  }

  acceptDailyTry(bubbleId: string, attempt: AttemptRecord): boolean {
    let accepted = false;
    this.store.transaction(() => {
      const current = this.store.command(attempt.command_id);
      const unresolved = this.store.attempt(attempt.attempt_id);
      const bubble = this.store.bubble(bubbleId);
      if (!current || current.state === "cancelled" || !unresolved) return;
      if (unresolved.state !== "submitting" && unresolved.state !== "reconciling") return;
      const committed = this.store.commitAttempt(unresolved.attempt_id, unresolved.version, {
        state: "accepted",
        waiting_reason: null,
        next_check_at: null,
      });
      if (!committed) return;
      this.store.updateCommand(current.command_id, { state: "accepted", waiting_reason: null });
      if (bubble && bubble.turn_state !== "cancelled") this.store.setTurn(bubbleId, "done");
      accepted = true;
    });
    return accepted;
  }

  markStartReconciling(bubbleId: string, note?: string): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const attempt = command ? this.store.unresolvedAttempt(command.command_id) : null;
      if (attempt) {
        this.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "reconciling",
          waiting_reason: "reconciling",
        });
      }
      if (command) this.store.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "reconciling" });
      this.store.updateBubble(bubbleId, {
        turn_state: "reconciling",
        ...(note ? { note } : {}),
        waiting_reason: "reconciling",
      });
    });
  }

  reconcilingStart(bubbleId: string, note: string, bumpAttemptCount = false): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const attempt = command ? this.store.unresolvedAttempt(command.command_id) : null;
      if (attempt) {
        this.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "reconciling",
          waiting_reason: "reconciling",
        });
      }
      if (command) {
        this.store.updateCommand(command.command_id, {
          state: "reconciling",
          waiting_reason: "reconciling",
          ...(bumpAttemptCount ? { next_check_at: this.now().toISOString(), attempt_count: (command.attempt_count ?? 0) + 1 } : {}),
        });
      }
      this.store.updateBubble(bubbleId, {
        turn_state: "reconciling",
        note,
        waiting_reason: "reconciling",
      });
    });
  }

  rejectStart(bubbleId: string): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const attempt = command ? this.store.unresolvedAttempt(command.command_id) : null;
      if (attempt) {
        this.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "rejected",
          waiting_reason: null,
          next_check_at: null,
        });
      }
      if (command) this.store.updateCommand(command.command_id, { state: "rejected", waiting_reason: null });
      this.store.setTurn(bubbleId, "done");
    });
  }

  acceptTaskStart(commandId: string, runId: string): void {
    this.store.transaction(() => {
      const command = this.store.command(commandId);
      if (!command) return;
      const attempt = this.store.unresolvedAttempt(command.command_id);
      if (attempt) {
        this.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "accepted",
          returned_run_id: runId,
          waiting_reason: null,
          next_check_at: null,
        });
      }
      this.store.updateCommand(command.command_id, { state: "accepted", run_id: runId, waiting_reason: null });
    });
  }

  rejectTaskStart(commandId: string): void {
    this.store.transaction(() => {
      const command = this.store.command(commandId);
      if (!command) return;
      const attempt = this.store.unresolvedAttempt(command.command_id);
      if (attempt) {
        this.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "rejected",
          waiting_reason: null,
          next_check_at: null,
        });
      }
      this.store.updateCommand(command.command_id, { state: "rejected", waiting_reason: null });
    });
  }

  reconcilingTaskStart(commandId: string): void {
    this.store.transaction(() => {
      const command = this.store.command(commandId);
      if (!command) return;
      const attempt = this.store.unresolvedAttempt(command.command_id);
      if (attempt) {
        this.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "reconciling",
          waiting_reason: "reconciling",
        });
      }
      this.store.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "reconciling" });
    });
  }

  finishTurn(bubbleId: string): void {
    this.store.setTurn(bubbleId, "done");
  }

  acceptLocal(bubbleId: string): void {
    const command = this.store.commandByBubble(bubbleId);
    if (command && command.state !== "cancelled") {
      this.store.updateCommand(command.command_id, { state: "accepted", waiting_reason: null });
    }
  }

  freezeQueued(commandId: string, patch: { payload?: string | null; executor_id?: string | null; chain_id?: string | null; waiting_reason?: string | null }): void {
    this.store.updateCommand(commandId, patch);
  }

  reopenContinue(commandId: string, patch: { payload: string; executor_id: string; chain_id: string }): void {
    this.store.updateCommand(commandId, {
      state: "queued",
      payload: patch.payload,
      executor_id: patch.executor_id,
      chain_id: patch.chain_id,
    });
  }

  rejectDaily(bubbleId: string, attempt: AttemptRecord): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const current = this.store.attempt(attempt.attempt_id) ?? attempt;
      if (current.state === "submitting" || current.state === "reconciling") {
        this.store.commitAttempt(current.attempt_id, current.version, {
          state: "rejected",
          waiting_reason: null,
          next_check_at: null,
        });
      }
      if (command && command.state !== "cancelled") {
        this.store.updateCommand(command.command_id, { state: "rejected", waiting_reason: null });
      }
      this.store.setTurn(bubbleId, "done");
    });
  }

  /** A conflicted retarget did not save config. The next step is the new card, not a retry of the stale address. */
  closeDailyConflict(bubbleId: string, attempt: AttemptRecord): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const current = this.store.attempt(attempt.attempt_id) ?? attempt;
      if (current.state === "submitting" || current.state === "reconciling") {
        this.store.commitAttempt(current.attempt_id, current.version, {
          state: "rejected",
          waiting_reason: null,
          next_check_at: null,
        });
      }
      this.store.setTurn(bubbleId, "done");
      if (command && command.state !== "cancelled") {
        this.store.updateCommand(command.command_id, { state: "rejected", waiting_reason: "conflict" });
      }
    });
  }

  requeueDaily(bubbleId: string, phrase: string): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      if (!command || command.state !== "rejected") return;
      this.store.updateBubble(bubbleId, {
        body: phrase,
        turn_state: "pending",
        note: null,
        waiting_reason: null,
      });
      this.store.updateCommand(command.command_id, { state: "queued", waiting_reason: null });
    });
  }

  holdDaily(bubbleId: string, attempt: AttemptRecord, note: string): void {
    this.store.transaction(() => {
      const latest = this.store.attempt(attempt.attempt_id) ?? attempt;
      commitCheckingBackoff(this.store, this.now(), latest, "reconciling");
      this.store.updateBubble(bubbleId, {
        turn_state: "reconciling",
        note,
        waiting_reason: "checking",
      });
    });
  }

  releaseSteerUnsupported(bubbleId: string): void {
    this.store.transaction(() => {
      const command = this.store.commandByBubble(bubbleId);
      const attempt = command ? this.store.unresolvedAttempt(command.command_id) : null;
      if (attempt) {
        this.store.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "rejected",
          waiting_reason: null,
        });
      }
      if (command && (command.state === "submitting" || command.state === "reconciling")) {
        this.store.updateCommand(command.command_id, {
          state: "queued",
          operation: "start",
          run_id: null,
          waiting_reason: null,
        });
      }
      this.store.updateBubble(bubbleId, {
        turn_state: "pending",
        note: NEXT_TURN_NOTE,
        waiting_reason: "next_turn",
      });
    });
  }

  private currentAttempt(command: CommandRecord | null, attempt?: AttemptRecord | null): AttemptRecord | null {
    if (attempt) return this.store.attempt(attempt.attempt_id);
    if (!command) return null;
    return this.store.unresolvedAttempt(command.command_id) ?? this.store.latestAttempt(command.command_id);
  }
}

/** One checking observation advances backoff once. Display updates stay separate. */
export function commitCheckingBackoff(
  store: AgentStore,
  now: Date,
  attempt: AttemptRecord,
  bubbleTurn: "held" | "reconciling" = "held",
): AttemptRecord | null {
  const latest = store.attempt(attempt.attempt_id) ?? attempt;
  if (latest.state !== "submitting" && latest.state !== "reconciling") return latest;
  const checkCount = latest.check_count + 1;
  const next = nextCheckAt(now, checkCount);
  store.commitAttempt(latest.attempt_id, latest.version, {
    state: "reconciling",
    waiting_reason: "checking",
    check_count: checkCount,
    next_check_at: next,
  });
  const command = store.command(latest.command_id);
  if (command) {
    store.updateCommand(command.command_id, {
      state: "reconciling",
      waiting_reason: "checking",
      next_check_at: next,
      attempt_count: checkCount,
    });
    const bubble = store.bubble(command.source_message_id);
    if (bubble && bubble.turn_state !== "cancelled" && bubble.turn_state !== "done") {
      store.updateBubble(bubble.id, {
        turn_state: bubbleTurn,
        waiting_reason: "checking",
      });
    }
  }
  return store.attempt(latest.attempt_id);
}
