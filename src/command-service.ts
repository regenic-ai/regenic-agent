import { dailyFlow, dailyOperationKey, dailyRequest, type DailyOperation } from "./daily";
import {
  dailyChoiceCardKey,
  dailyChoiceKey,
  parseDailyChoice,
  type DailyChoice,
} from "./daily-choice";
import type { DailyAttemptPayload } from "./command-dispatcher";
import type { AgentStore, BubbleRecord } from "./store";

/** Freeze daily intent, confirmation ownership, and the independent try-run command. */
export class CommandService {
  constructor(
    private readonly store: AgentStore,
    private readonly stamp: () => string,
  ) {}

  dailyOperationFor(
    daily: NonNullable<ReturnType<typeof dailyRequest>>,
    bubbleId: string,
    executorId: string,
  ): DailyOperation {
    const chainId = this.store.bubble(bubbleId)?.target_chain_id ?? this.store.meta("front_chain");
    const key = dailyOperationKey({ ...daily, chainId });
    const raw = this.store.meta(key) ?? this.store.meta(dailyOperationKey(daily));
    if (raw) {
      try {
        const saved = JSON.parse(raw) as DailyOperation;
        if (saved.status === "pending" && saved.executorId === executorId && saved.flow) return saved;
      } catch {
        // Replace a record this process cannot read.
      }
    }
    const created: DailyOperation = {
      id: bubbleId,
      time: daily.time,
      topic: daily.topic,
      executorId,
      chainId,
      flow: dailyFlow(daily, bubbleId, executorId),
      status: "pending",
    };
    this.store.setMeta(key, JSON.stringify(created));
    return created;
  }

  dailyOperationFromBubble(bubbleId: string): DailyOperation | null {
    const bubble = this.store.bubble(bubbleId);
    if (!bubble) return null;
    const daily = dailyRequest(bubble.body);
    const executorId = bubble.target_executor_id ?? this.store.meta("executor_id");
    if (daily && executorId) return this.dailyOperationFor(daily, bubble.id, executorId);
    const command = this.store.commandByBubble(bubble.id);
    const attempt = command ? this.store.latestAttempt(command.command_id) : null;
    if (!attempt?.payload) return null;
    try {
      const payload = JSON.parse(attempt.payload) as { time?: string; topic?: string; executorId?: string; flow?: DailyOperation["flow"] };
      if (!payload.time || !payload.topic || !payload.executorId || !payload.flow) return null;
      return {
        id: bubble.id,
        time: payload.time,
        topic: payload.topic,
        executorId: payload.executorId,
        flow: payload.flow,
        status: "pending",
      };
    } catch {
      return null;
    }
  }

  saveChoice(choice: DailyChoice): void {
    this.store.setMeta(dailyChoiceKey(choice.chain_id), JSON.stringify(choice));
    this.store.setMeta(dailyChoiceCardKey(choice.choice_id), choice.chain_id);
    this.store.setMeta("daily-choice", "");
  }

  clearChoice(chainId: string | null): DailyChoice | null {
    if (!chainId) return null;
    const choice = parseDailyChoice(this.store.meta(dailyChoiceKey(chainId)));
    this.store.setMeta(dailyChoiceKey(chainId), "");
    return choice;
  }

  choiceForBubble(bubble: BubbleRecord): DailyChoice | null {
    const chainId = bubble.target_chain_id ?? this.store.commandByBubble(bubble.id)?.chain_id ?? null;
    if (chainId) {
      const current = parseDailyChoice(this.store.meta(dailyChoiceKey(chainId)));
      if (current) return current;
    }
    const executorId = bubble.target_executor_id ?? this.store.commandByBubble(bubble.id)?.executor_id ?? null;
    if (!executorId) return null;
    const pending = this.store.metaWithPrefix("daily-choice:")
      .map((row) => parseDailyChoice(row.value))
      .filter((choice): choice is DailyChoice => Boolean(choice && choice.executor_id === executorId));
    return pending.at(-1) ?? null;
  }

  choiceForCard(choiceId: string | null | undefined, chainId: string | null | undefined): DailyChoice | null {
    const boundChain = (choiceId ? this.store.meta(dailyChoiceCardKey(choiceId)) : null) ?? chainId ?? null;
    return boundChain ? parseDailyChoice(this.store.meta(dailyChoiceKey(boundChain))) : null;
  }

  dailyCommandId(flowId: string, bubbleId: string): string {
    return `daily-try:${flowId}:${bubbleId}`.replace(/[^\x21-\x7e]/g, "").slice(0, 128);
  }

  queueDailyTry(bubbleId: string, operation: DailyOperation, flowId: string, commandId = this.dailyCommandId(flowId, bubbleId)): void {
    if (this.store.commandByRequest(commandId)) return;
    const bubble = this.store.bubble(bubbleId);
    const payload: DailyAttemptPayload = {
      kind: "try",
      flow: operation.flow,
      executorId: operation.executorId,
      bubbleId,
      clientRequestId: commandId,
      time: operation.time,
      topic: operation.topic,
      flowId,
      commandId,
      reportTo: operation.flow.config.report_to,
    };
    this.store.insertCommand({
      command_id: `cmd-try-${bubbleId}`,
      client_request_id: commandId,
      source_message_id: `try:${bubbleId}`,
      executor_id: operation.executorId,
      chain_id: operation.chainId ?? bubble?.target_chain_id ?? null,
      operation: "daily-try",
      state: "queued",
      payload: JSON.stringify(payload),
      waiting_reason: null,
      attempt_count: 0,
      next_check_at: null,
      run_id: null,
      seq: bubble?.seq ?? null,
      created_at: this.stamp(),
    });
  }
}
