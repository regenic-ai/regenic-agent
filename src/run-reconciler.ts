/** An unknown continue start is still the original request until a local run exists. */
export function continueReconciling(input: {
  continueRequest: boolean;
  alreadySubmitted: boolean;
  hasLocalRun: boolean;
}): boolean {
  return input.continueRequest && input.alreadySubmitted && !input.hasLocalRun;
}

/** Offline during reconcile is not a first-start rejection. */
export function keepUnknownContinue(input: {
  continueRequest: boolean;
  alreadySubmitted: boolean;
  hasLocalRun: boolean;
  rejected: boolean;
  unavailable: boolean;
}): boolean {
  return input.rejected && input.unavailable && continueReconciling(input);
}
