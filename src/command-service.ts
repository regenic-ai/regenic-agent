import { dailyFlow, dailyOperationKey, dailyRequest, type DailyOperation } from "./daily";
import {
  dailyChoiceCardKey,
  dailyChoiceChainKey,
  dailyChoiceKey,
  dailyChoiceLegacyKey,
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
      const payload = JSON.parse(attempt.payload) as { time?: string; topic?: string; executorId?: string; flow?: DailyOperation["flow"]; flowId?: string };
      if (!payload.time || !payload.topic || !payload.executorId || !payload.flow) return null;
      const chainId = bubble.target_chain_id ?? command?.chain_id ?? null;
      const saved = this.savedDaily(payload.time, payload.topic, chainId);
      return {
        id: bubble.id,
        time: payload.time,
        topic: payload.topic,
        executorId: payload.executorId,
        chainId,
        flow: payload.flow,
        status: saved?.status ?? "pending",
        ...(saved?.flowId || payload.flowId ? { flowId: saved?.flowId ?? payload.flowId } : {}),
      };
    } catch {
      return null;
    }
  }

  savedDaily(time: string, topic: string, chainId: string | null): DailyOperation | null {
    const raw = this.store.meta(dailyOperationKey({ time, topic, chainId })) ?? this.store.meta(dailyOperationKey({ time, topic }));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as DailyOperation;
    } catch {
      return null;
    }
  }

  saveChoice(choice: DailyChoice): void {
    this.store.setMeta(dailyChoiceKey(choice.choice_id), JSON.stringify(choice));
    this.store.setMeta(dailyChoiceCardKey(choice.choice_id), choice.choice_id);
    const ids = this.choiceIds(choice.chain_id).filter((id) => id !== choice.choice_id);
    ids.push(choice.choice_id);
    this.store.setMeta(dailyChoiceChainKey(choice.chain_id), JSON.stringify(ids));
    this.store.setMeta("daily-choice", "");
  }

  clearChoice(choiceId: string | null): DailyChoice | null {
    if (!choiceId) return null;
    const choice = parseDailyChoice(this.store.meta(dailyChoiceKey(choiceId)))
      ?? this.legacyChoice(choiceId);
    if (!choice) return null;
    this.store.setMeta(dailyChoiceKey(choice.choice_id), "");
    this.store.setMeta(dailyChoiceLegacyKey(choice.chain_id), "");
    const ids = this.choiceIds(choice.chain_id).filter((id) => id !== choice.choice_id);
    this.store.setMeta(dailyChoiceChainKey(choice.chain_id), ids.length ? JSON.stringify(ids) : "");
    return choice;
  }

  clearChainChoices(chainId: string | null): DailyChoice[] {
    if (!chainId) return [];
    const cleared: DailyChoice[] = [];
    for (const id of this.choiceIds(chainId)) {
      const choice = this.clearChoice(id);
      if (choice) cleared.push(choice);
    }
    const legacy = parseDailyChoice(this.store.meta(dailyChoiceLegacyKey(chainId)));
    if (legacy) {
      this.store.setMeta(dailyChoiceLegacyKey(chainId), "");
      cleared.push(legacy);
    }
    this.store.setMeta(dailyChoiceChainKey(chainId), "");
    return cleared;
  }

  choiceForBubble(bubble: BubbleRecord): DailyChoice | null {
    const clientId = bubble.client_id ?? "";
    if (clientId.startsWith("daily-choice-")) {
      const card = this.store.card(clientId.slice("daily-choice-".length));
      if (!card) return null;
      try {
        const payload = JSON.parse(card.payload) as { choice_id?: string; chain_id?: string };
        return this.choiceForCard(payload.choice_id, payload.chain_id);
      } catch {
        return null;
      }
    }
    const chainId = bubble.target_chain_id ?? this.store.commandByBubble(bubble.id)?.chain_id ?? null;
    if (chainId) {
      const open = this.choicesOnChain(chainId);
      if (open.length === 1) return open[0]!;
      if (open.length > 1) return null;
    }
    const executorId = bubble.target_executor_id ?? this.store.commandByBubble(bubble.id)?.executor_id ?? null;
    const pending = this.choicesForExecutor(executorId);
    return pending.length === 1 ? pending[0]! : null;
  }

  choiceCount(chainId: string | null | undefined, executorId?: string | null): number {
    const onChain = chainId ? this.choicesOnChain(chainId).length : 0;
    if (onChain > 0) return onChain;
    return this.choicesForExecutor(executorId).length;
  }

  choiceForCard(choiceId: string | null | undefined, chainId: string | null | undefined): DailyChoice | null {
    if (choiceId) {
      const current = parseDailyChoice(this.store.meta(dailyChoiceKey(choiceId)));
      if (current) return current;
    }
    const boundChoice = choiceId ? this.store.meta(dailyChoiceCardKey(choiceId)) : null;
    if (boundChoice && boundChoice !== choiceId) {
      const current = parseDailyChoice(this.store.meta(dailyChoiceKey(boundChoice)));
      if (current) return current;
    }
    if (!chainId) return null;
    const legacy = parseDailyChoice(this.store.meta(dailyChoiceLegacyKey(chainId)));
    if (legacy && (!choiceId || legacy.choice_id === choiceId)) return legacy;
    return choiceId ? null : this.latestChoice(chainId);
  }

  dailyCommandId(flowId: string, bubbleId: string): string {
    return `daily-try:${flowId}:${bubbleId}`.replace(/[^\x21-\x7e]/g, "").slice(0, 128);
  }

  queueDailyTry(bubbleId: string, operation: DailyOperation, flowId: string, commandId = this.dailyCommandId(flowId, bubbleId)): void {
    if (this.store.commandByRequest(commandId) || this.store.commandByBubble(`try:${bubbleId}`)) return;
    const bubble = this.store.bubble(bubbleId);
    const payload: DailyAttemptPayload = {
      kind: "try",
      flow: operation.flow,
      executorId: operation.executorId,
      bubbleId,
      origin_bubble_id: bubbleId,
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

  private latestChoice(chainId: string): DailyChoice | null {
    const ids = this.choiceIds(chainId);
    for (let index = ids.length - 1; index >= 0; index -= 1) {
      const choice = parseDailyChoice(this.store.meta(dailyChoiceKey(ids[index]!)));
      if (choice) return choice;
    }
    return parseDailyChoice(this.store.meta(dailyChoiceLegacyKey(chainId)));
  }

  private choicesForExecutor(executorId: string | null | undefined): DailyChoice[] {
    if (!executorId) return [];
    return this.store.metaWithPrefix("daily-choice-id:")
      .map((row) => parseDailyChoice(row.value))
      .filter((choice): choice is DailyChoice => Boolean(choice && choice.executor_id === executorId));
  }

  private choicesOnChain(chainId: string): DailyChoice[] {
    const open = this.choiceIds(chainId).flatMap((id) => {
      const choice = parseDailyChoice(this.store.meta(dailyChoiceKey(id)));
      return choice ? [choice] : [];
    });
    if (open.length > 0) return open;
    const legacy = parseDailyChoice(this.store.meta(dailyChoiceLegacyKey(chainId)));
    return legacy ? [legacy] : [];
  }

  private choiceIds(chainId: string): string[] {
    const raw = this.store.meta(dailyChoiceChainKey(chainId));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
    } catch {
      return [];
    }
  }

  private legacyChoice(choiceId: string): DailyChoice | null {
    for (const row of this.store.metaWithPrefix("daily-choice:")) {
      const choice = parseDailyChoice(row.value);
      if (choice?.choice_id === choiceId) return choice;
    }
    return null;
  }
}
