/**
 * Item cursor for a sealed run.
 * Status polling and message consumption stay separate: a caught-up pull that
 * adds nothing settles the run, so completed runs are not read on every later poll.
 * A pull that advances the cursor stays open. The next result can still arrive.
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
