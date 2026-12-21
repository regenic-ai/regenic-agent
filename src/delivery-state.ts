export type DeliveryReadStatus = "page" | "caught_up" | "unavailable" | "unsupported" | "invalid";

/**
 * Whether this read may advance the cursor or show a saved report.
 * A valid empty page is the only caught-up signal. Availability of the
 * endpoint is separate: a failure keeps the cursor whenever progress exists.
 */
export function deliveryFeedAction(input: {
  status: DeliveryReadStatus;
  hasCursor: boolean;
  hasPending: boolean;
}): { show: boolean; advance: boolean; retry: boolean } {
  if (input.status === "page") return { show: false, advance: true, retry: false };
  if (input.status === "caught_up") return { show: true, advance: false, retry: false };
  if (input.status === "unsupported" && !input.hasCursor && !input.hasPending) {
    return { show: false, advance: false, retry: false };
  }
  return { show: false, advance: false, retry: true };
}

/** Delay before the next feed read. The first failure retries on the next poll. */
export function nextDeliveryDelay(failures: number): number {
  if (failures <= 1) return 0;
  const shift = Math.min(failures - 2, 16);
  return Math.min(250 * 2 ** shift, 30_000);
}
