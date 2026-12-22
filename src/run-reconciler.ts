/** An unknown start is still the original request until a local run exists. */
export function startReconciling(input: {
  alreadySubmitted: boolean;
  hasLocalRun: boolean;
}): boolean {
  return input.alreadySubmitted && !input.hasLocalRun;
}

/** Offline during reconcile is not a first-start rejection. */
export function keepUnknownStart(input: {
  alreadySubmitted: boolean;
  hasLocalRun: boolean;
  rejected: boolean;
  unavailable: boolean;
}): boolean {
  return input.rejected && input.unavailable && startReconciling(input);
}

/** Only a message that has never been submitted may be cancelled outright. */
export function canCancelQueued(input: {
  turnState: string;
  startRequest: string | null;
}): boolean {
  return input.turnState === "pending" && !input.startRequest;
}
