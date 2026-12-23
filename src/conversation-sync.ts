import type { RunRecord } from "./store";

/**
 * Whether a quiet pull of a sealed run still owes another status check.
 * Message catch-up does not use this as a second pass. A later item stays
 * on the item cursor, and an empty poll does not mean the answer is finished.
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
 * Completed runs whose item cursor stays open.
 * Front runs stay open. A background task stays open when it already has a
 * delivery target, so a result appended after an empty completion is still read.
 * The caller asks which of these cursors moved, instead of reading every run.
 */
export function openItemCursors(runs: RunRecord[], deliverableTaskIds: ReadonlySet<string> = new Set()): ItemCursor[] {
  return runs.flatMap((run) => {
    if (run.status !== "completed" || run.applied !== 1) return [];
    if (run.role === "front") return [{ runId: run.run_id, after: run.items_cursor }];
    if (run.role === "task" && !!run.task_id && deliverableTaskIds.has(run.task_id)) {
      return [{ runId: run.run_id, after: run.items_cursor }];
    }
    return [];
  });
}

/**
 * Live runs whose item cursor is still being observed.
 * Status still comes from the run snapshot. Item pages follow the same
 * wake, unfinished-page, and quiet-budget selection as sealed cursors.
 * The caller passes the snapshot status so a run that just finished is
 * still selected for the apply read.
 */
export function liveItemCursors(runs: RunRecord[]): ItemCursor[] {
  return runs.flatMap((run) => {
    if (run.applied === 1 && (run.status === "completed" || run.status === "failed" || run.status === "cancelled")) {
      return [];
    }
    return [{ runId: run.run_id, after: run.items_cursor }];
  });
}

/** How many quiet cursors one poll reconciles besides wakes and unfinished pages. */
export const RECONCILE_BUDGET = 4;

/**
 * The only item-read plan for one poll.
 * Empty-result recovery, event wakes, unfinished pages, failed reads, and the
 * quiet rotation are selected here. The stream's ids are a wake, not a
 * completion boundary. A run that stopped mid-page stays in `follow`.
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
