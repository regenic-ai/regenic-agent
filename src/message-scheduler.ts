import { bubbleRoute } from "./message-route";
import type { BubbleRecord } from "./store";

export const EXECUTOR_WAIT_NOTE = "原来的执行器暂时不在，这条会等它回来";
export const QUEUED_CANCEL_NOTE = "已取消";

export interface ScheduleInput {
  available: (executorId: string | null) => boolean;
  chainBusy: (chainId: string | null) => boolean;
  currentChain: string | null;
  /** Continue cards reopen when their executor is gone, so they still reach the pump. */
  holdWhenUnavailable?: (bubble: BubbleRecord) => boolean;
}

export interface SchedulePlan {
  next: BubbleRecord | null;
  waiting: Array<{ bubble: BubbleRecord; note: string }>;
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
  const blocked = new Map<string, string>();
  const waiting: Array<{ bubble: BubbleRecord; note: string }> = [];
  for (const bubble of pending) {
    const route = bubbleRoute(bubble);
    const session = sessionKey(bubble, input.currentChain);
    const held = blocked.get(session);
    if (held) {
      waiting.push({ bubble, note: held });
      continue;
    }
    const executorId = route?.executorId ?? null;
    const hold = input.holdWhenUnavailable?.(bubble) ?? true;
    if (hold && executorId && !input.available(executorId)) {
      blocked.set(session, EXECUTOR_WAIT_NOTE);
      waiting.push({ bubble, note: EXECUTOR_WAIT_NOTE });
      continue;
    }
    const chainId = route?.chainId ?? input.currentChain;
    if (input.chainBusy(chainId)) {
      const note = "等上一轮结果写完";
      blocked.set(session, note);
      waiting.push({ bubble, note });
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
