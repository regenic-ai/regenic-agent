import { isUnresolvedAttempt, type AttemptRecord } from "./command-attempt";
import { bubbleRoute } from "./message-route";
import type { BubbleRecord, CommandRecord } from "./store";

export const EXECUTOR_WAIT_NOTE = "原来的执行器暂时不在，这条会等它回来";
export const QUEUED_CANCEL_NOTE = "已取消";
export const NEXT_TURN_NOTE = "这一轮结束后接着处理";
export const APPLY_WAIT_NOTE = "等上一轮结果写完";

export type ChainWait = "active" | "apply" | "unconfirmed";

export interface ScheduleInput {
  available: (executorId: string | null) => boolean;
  chainBusy: (chainId: string | null) => boolean;
  chainWait?: (chainId: string | null) => ChainWait | null;
  currentChain: string | null;
  /** Continue cards reopen when their executor is gone, so they still reach the pump. */
  holdWhenUnavailable?: (bubble: BubbleRecord) => boolean;
}

export type WaitingReason = NonNullable<BubbleRecord["waiting_reason"]>;

export interface SchedulePlan {
  next: BubbleRecord | null;
  waiting: Array<{ bubble: BubbleRecord; note: string; reason: WaitingReason }>;
}

function sessionKey(bubble: BubbleRecord, currentChain: string | null): string {
  const route = bubbleRoute(bubble);
  if (route) return `${route.executorId}\0${route.chainId}`;
  return `\0${currentChain ?? ""}`;
}

/**
 * Keep send order when the head can run.
 * A message whose executor is offline waits with its own session, and later sessions may proceed.
 */
export function planReadyMessage(pending: readonly BubbleRecord[], input: ScheduleInput): SchedulePlan {
  const blocked = new Map<string, { note: string; reason: WaitingReason }>();
  const waiting: Array<{ bubble: BubbleRecord; note: string; reason: WaitingReason }> = [];
  for (const bubble of pending) {
    const route = bubbleRoute(bubble);
    const session = sessionKey(bubble, input.currentChain);
    const held = blocked.get(session);
    if (held) {
      waiting.push({ bubble, note: held.note, reason: held.reason });
      continue;
    }
    const executorId = route?.executorId ?? null;
    const hold = input.holdWhenUnavailable?.(bubble) ?? true;
    if (hold && executorId && !input.available(executorId)) {
      const item = { note: EXECUTOR_WAIT_NOTE, reason: "executor_offline" as const };
      blocked.set(session, item);
      waiting.push({ bubble, ...item });
      continue;
    }
    const chainId = route?.chainId ?? input.currentChain;
    const wait = input.chainWait?.(chainId) ?? (input.chainBusy(chainId) ? "apply" : null);
    if (wait) {
      const item = wait === "active"
        ? { note: NEXT_TURN_NOTE, reason: "next_turn" as const }
        : { note: APPLY_WAIT_NOTE, reason: "apply_wait" as const };
      blocked.set(session, item);
      waiting.push({ bubble, ...item });
      continue;
    }
    return { next: bubble, waiting };
  }
  return { next: null, waiting };
}

/**
 * The next message that may enter this running turn.
 * Messages for another session stay queued and do not block this turn.
 */
export function planSteerMessage(
  pending: readonly BubbleRecord[],
  canEnter: (bubble: BubbleRecord) => boolean,
  currentChain: string | null,
): BubbleRecord | null {
  const blocked = new Set<string>();
  for (const bubble of pending) {
    const route = bubbleRoute(bubble);
    const session = route ? `${route.executorId}\0${route.chainId}` : `\0${currentChain ?? ""}`;
    if (blocked.has(session) || !canEnter(bubble)) {
      blocked.add(session);
      continue;
    }
    return bubble;
  }
  return null;
}

export interface ConversationDecision {
  kind: "start" | "steer" | "wait";
  bubble: BubbleRecord | null;
  reason: WaitingReason | null;
}

function commandChain(command: CommandRecord, currentChain: string | null): string | null {
  return command.chain_id ?? currentChain;
}

function earlierSeq(left: number | null, right: number | null): boolean {
  if (left == null || right == null) return false;
  return left < right;
}

/** An unresolved earlier input on this chain blocks later start or steer. */
export function priorUnresolvedOnChain(input: {
  commands: readonly CommandRecord[];
  attempts: readonly AttemptRecord[];
  chainId: string | null;
  seq: number | null;
  currentChain: string | null;
  sourceMessageId?: string;
}): boolean {
  const unresolved = new Set(
    input.attempts.filter((attempt) => isUnresolvedAttempt(attempt.state) || attempt.state === "isolated")
      .map((attempt) => attempt.command_id),
  );
  for (const command of input.commands) {
    if (command.source_message_id === input.sourceMessageId) continue;
    if (commandChain(command, input.currentChain) !== input.chainId) continue;
    const held = unresolved.has(command.command_id)
      || command.state === "submitting"
      || command.state === "reconciling";
    if (!held) continue;
    if (input.seq == null || command.seq == null || earlierSeq(command.seq, input.seq) || command.seq === input.seq) {
      return true;
    }
  }
  return false;
}

/**
 * One decision per chain: wait for an earlier unresolved input, steer into a live run, or start.
 */
export function planConversationTurn(input: {
  pending: readonly BubbleRecord[];
  commands: readonly CommandRecord[];
  attempts: readonly AttemptRecord[];
  currentChain: string | null;
  liveChainIds: ReadonlySet<string>;
  canSteer: (bubble: BubbleRecord) => boolean;
  available: (executorId: string | null) => boolean;
}): ConversationDecision {
  for (const bubble of input.pending) {
    const route = bubbleRoute(bubble);
    const chainId = route?.chainId ?? input.currentChain;
    const command = input.commands.find((item) => item.source_message_id === bubble.id);
    if (priorUnresolvedOnChain({
      commands: input.commands,
      attempts: input.attempts,
      chainId,
      seq: bubble.seq ?? command?.seq ?? null,
      currentChain: input.currentChain,
      sourceMessageId: bubble.id,
    })) {
      return { kind: "wait", bubble, reason: "checking" };
    }
    const executorId = route?.executorId ?? null;
    if (executorId && !input.available(executorId)) {
      return { kind: "wait", bubble, reason: "executor_offline" };
    }
    if (chainId && input.liveChainIds.has(chainId) && input.canSteer(bubble) && !bubble.start_request) {
      return { kind: "steer", bubble, reason: null };
    }
    if (chainId && input.liveChainIds.has(chainId)) {
      return { kind: "wait", bubble, reason: "next_turn" };
    }
    return { kind: "start", bubble, reason: null };
  }
  return { kind: "wait", bubble: null, reason: null };
}
