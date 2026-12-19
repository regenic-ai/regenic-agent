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

/** How many quiet cursors one poll reconciles besides wakes and unfinished pages. */
export const RECONCILE_BUDGET = 4;

/**
 * Runs to read on this poll.
 * The stream's ids are a wake, not a completion boundary. A quiet or missing
 * notice still reconciles a bounded slice of open cursors, and a run that
 * stopped mid-page stays in `follow` until its cursor catches up.
 */
export function runsToRead(input: {
  cursors: readonly ItemCursor[];
  moved: readonly string[] | null;
  follow: readonly string[];
  scan: number;
  budget?: number;
}): { runIds: string[]; nextScan: number } {
  const budget = input.budget ?? RECONCILE_BUDGET;
  const open = input.cursors.map((cursor) => cursor.runId);
  const openSet = new Set(open);
  const selected = new Set<string>([
    ...(input.moved ?? []).filter((runId) => openSet.has(runId)),
    ...input.follow.filter((runId) => openSet.has(runId)),
  ]);
  const rest = open.filter((runId) => !selected.has(runId));
  const count = rest.length === 0 ? 0 : Math.min(Math.max(0, budget), rest.length);
  const start = rest.length === 0 ? 0 : ((input.scan % rest.length) + rest.length) % rest.length;
  for (let index = 0; index < count; index += 1) selected.add(rest[(start + index) % rest.length]!);
  return {
    runIds: [...selected],
    nextScan: rest.length === 0 ? 0 : start + count,
  };
}
