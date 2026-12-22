/** Structured run outcome. Display, actions, and reminders all use this classification. */

export type RunOutcome = "open" | "message" | "quiet" | "empty" | "error" | "truncated";

const KINDS = new Set(["message", "quiet", "empty", "error", "truncated"]);

/**
 * Classify one run snapshot.
 * A structured kind wins. Older kernels without a kind keep the previous reading:
 * a failed or cancelled run is an error, literal QUIET is quiet, and any other
 * finished text is a message.
 */
export function resolveOutcome(input: {
  status: string;
  summary?: string | null;
  result_kind?: string | null;
}): RunOutcome {
  const kind = input.result_kind?.trim() ?? "";
  if (KINDS.has(kind)) return kind as RunOutcome;
  if (input.status !== "completed" && input.status !== "failed" && input.status !== "cancelled") return "open";
  if (input.status === "failed" || input.status === "cancelled") return "error";
  const summary = input.summary?.trim() ?? "";
  if (summary === "QUIET") return "quiet";
  if (!summary) return "empty";
  return "message";
}

/** Only a complete message may enter the action parser. */
export function mayExecute(outcome: RunOutcome): boolean {
  return outcome === "message";
}

/** Quiet, empty, failure, and truncation are status. Their text is not an instruction. */
export function statusOnly(outcome: RunOutcome): boolean {
  return outcome === "quiet" || outcome === "empty" || outcome === "error" || outcome === "truncated";
}

/**
 * A later verified answer may replace an empty or close notice.
 * Status text on an empty, quiet, failed, or truncated run is not that answer.
 */
export function arrivedAnswer(input: {
  outcome: RunOutcome;
  usesResultList: boolean;
  face: "visible" | "silent" | "missing";
}): boolean {
  if (input.outcome === "quiet" || input.outcome === "error" || input.outcome === "truncated" || input.outcome === "open") {
    return false;
  }
  if (input.usesResultList) return input.face === "visible";
  if (input.outcome === "empty") return false;
  return input.face === "visible";
}
