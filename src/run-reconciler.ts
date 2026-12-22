/** A submitted continue with no local run is still reconciling the original request. */
export function continueReconciling(input: {
  continueRequest: boolean;
  turnState: string;
  note: string | null;
}): boolean {
  return input.continueRequest && input.turnState === "running" && Boolean(input.note);
}

/** Offline during reconcile is not a first-start rejection. */
export function keepUnknownContinue(input: {
  continueRequest: boolean;
  turnState: string;
  note: string | null;
  rejected: boolean;
  unavailable: boolean;
}): boolean {
  return input.rejected && input.unavailable && continueReconciling(input);
}
