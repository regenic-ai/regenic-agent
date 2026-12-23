import type { CommandOperation, CommandState } from "./store";

export type AttemptState =
  | "submitting"
  | "reconciling"
  | "accepted"
  | "rejected"
  | "cancelled"
  | "isolated";

export interface AttemptRecord {
  attempt_id: string;
  command_id: string;
  predecessor_attempt_id: string | null;
  operation: CommandOperation;
  executor_id: string | null;
  chain_id: string | null;
  target_run_id: string | null;
  returned_run_id: string | null;
  client_request_id: string;
  payload: string;
  state: AttemptState;
  version: number;
  check_count: number;
  next_check_at: string | null;
  waiting_reason: string | null;
  created_at: string;
}

export const UNRESOLVED_ATTEMPT = new Set<AttemptState>(["submitting", "reconciling"]);
export const RECEIPT_TIMEOUT_MS = 2_000;
export const DISPATCH_TIMEOUT_MS = 2_000;
export const RECEIPT_CONCURRENCY = 4;
export const ISOLATED_NOTE = "无法证明这次追加属于哪次运行，先停在这里";

export function isUnresolvedAttempt(state: AttemptState | null | undefined): boolean {
  return state != null && UNRESOLVED_ATTEMPT.has(state);
}

export function commandStateFromAttempt(state: AttemptState): CommandState {
  if (state === "isolated") return "reconciling";
  if (state === "submitting" || state === "reconciling" || state === "accepted" || state === "rejected" || state === "cancelled") {
    return state;
  }
  return "reconciling";
}

/** Bounded exponential backoff with a small jitter, stored as an ISO timestamp. */
export function nextCheckAt(now: Date, checkCount: number, random: () => number = Math.random): string {
  const exp = Math.min(30_000, 400 * 2 ** Math.max(0, checkCount - 1));
  const jitter = Math.floor(exp * 0.2 * random());
  return new Date(now.getTime() + exp + jitter).toISOString();
}

export function isDue(nextCheckAt: string | null, now: Date): boolean {
  if (!nextCheckAt) return true;
  const due = Date.parse(nextCheckAt);
  return Number.isNaN(due) || due <= now.getTime();
}

export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("receipt timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function successorRequestId(bubbleId: string, attemptCount: number): string {
  return `turn-${bubbleId}-${attemptCount + 1}`;
}
