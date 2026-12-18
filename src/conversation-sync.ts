import type { RunRecord } from "./store";

/**
 * Item cursor for a sealed run.
 * A quiet pull settles status polling only. It is not a message boundary:
 * a later item can still arrive, and the assistant does not infer completion
 * by counting empty polls.
 */
export function keepFollowingSealedItems(input: {
  beforeCursor: number;
  afterCursor: number;
  caughtUp: boolean;
  hasSummary: boolean;
}): boolean {
  if (!input.caughtUp || !input.hasSummary) return true;
  return input.afterCursor !== input.beforeCursor;
}

export interface ItemCursor {
  runId: string;
  after: number;
}

/**
 * Completed front runs whose item cursor stays open.
 * The caller asks the kernel which of these cursors moved, instead of
 * reading every historical run on each poll.
 */
export function openItemCursors(runs: RunRecord[]): ItemCursor[] {
  return runs.flatMap((run) => {
    if (run.role !== "front" || run.status !== "completed" || run.applied !== 1) return [];
    return [{ runId: run.run_id, after: run.items_cursor }];
  });
}
