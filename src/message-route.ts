import { parseStartRequest } from "./start-request";

/** Executor and chain a message was bound to when it entered the queue. */
export interface MessageRoute {
  executorId: string;
  chainId: string;
}

export function bubbleRoute(bubble: {
  target_executor_id?: string | null;
  target_chain_id?: string | null;
  start_request?: string | null;
}): MessageRoute | null {
  const executorId = bubble.target_executor_id?.trim() ?? "";
  const chainId = bubble.target_chain_id?.trim() ?? "";
  if (executorId && chainId) return { executorId, chainId };
  const saved = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
  if (!saved) return null;
  return { executorId: saved.executorId, chainId: saved.chainId };
}

/** Steer only when the queued message belongs to this run's executor and chain. */
export function routeMatchesRun(
  route: MessageRoute | null,
  run: { executor_id: string; chain_id: string },
): boolean {
  return route != null && route.executorId === run.executor_id && route.chainId === run.chain_id;
}

/** Daily research and ordinary turns share the executor saved at enqueue. */
export function routeExecutorId(bubble: {
  target_executor_id?: string | null;
  target_chain_id?: string | null;
  start_request?: string | null;
}): string | null {
  return bubbleRoute(bubble)?.executorId ?? bubble.target_executor_id?.trim() ?? null;
}

export function messageOperation(bubble: {
  body: string;
  client_id?: string | null;
  start_request?: string | null;
}): "daily" | "continue" | "start" {
  if (bubble.client_id?.startsWith("continue-") || bubble.start_request?.includes("\"continue\":true")) {
    return "continue";
  }
  return "start";
}

/** A queued continue or saved start stays on its original chain. */
export function canEnterRunningTurn(
  bubble: {
    body: string;
    start_request?: string | null;
    target_executor_id?: string | null;
    target_chain_id?: string | null;
  },
  run: { executor_id: string; chain_id: string },
  daily: boolean,
): boolean {
  if (daily || bubble.start_request) return false;
  return routeMatchesRun(bubbleRoute(bubble), run);
}
