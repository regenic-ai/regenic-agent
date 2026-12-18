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

/**
 * Open cursors to read on this poll.
 * `moved === null` means the kernel has no item notification. Read each of
 * these cursors with the items endpoint. That set is the assistant's own
 * front runs, not every historical run. An empty `moved` list means the
 * notification saw nothing; it is not a message completion boundary.
 */
export function catchUpRunIds(cursors: readonly ItemCursor[], moved: readonly string[] | null): string[] {
  if (moved === null) return cursors.map((cursor) => cursor.runId);
  const open = new Set(cursors.map((cursor) => cursor.runId));
  return moved.filter((runId) => open.has(runId));
}
