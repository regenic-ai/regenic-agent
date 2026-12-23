import type { KernelRequestError } from "./kernel";

export type CommandState =
  | "queued"
  | "submitting"
  | "accepted"
  | "rejected"
  | "reconciling"
  | "cancelled";

export type CommandOperation = "start" | "continue" | "steer" | "daily";

export type StartFailure = "reconciling" | "rejected" | "busy" | "conflict";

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

/** Only a queued command that has not been claimed may be cancelled outright. */
export function canCancelQueued(input: {
  turnState: string;
  startRequest: string | null;
  commandState?: CommandState | null;
}): boolean {
  if (input.commandState) return input.commandState === "queued";
  return input.turnState === "pending" && !input.startRequest;
}

/** Retarget only while the command is still queued and unsent. */
export function canRetargetQueued(input: {
  commandState?: CommandState | null;
  startRequest: string | null;
}): boolean {
  if (input.commandState) return input.commandState === "queued" && !input.startRequest;
  return !input.startRequest;
}

/** A crash after claim leaves the original request in reconcile, never a new id. */
export function recoverClaimedState(state: CommandState): CommandState {
  return state === "submitting" ? "reconciling" : state;
}

export function classifyStartFailure(input: {
  error: unknown;
  alreadySubmitted: boolean;
  hasLocalRun: boolean;
}): StartFailure {
  const error = input.error as Partial<KernelRequestError> | null;
  const code = typeof error?.code === "string" ? error.code : "";
  const status = typeof error?.httpStatus === "number" ? error.httpStatus : 0;
  if (code === "chain_busy") return "busy";
  if (code === "request_conflict") return "conflict";
  const rejected = status >= 400 && status < 500;
  const uncertain = code === "execution_start_uncertain";
  const unavailable = code === "executor_unavailable";
  if (keepUnknownStart({
    alreadySubmitted: input.alreadySubmitted,
    hasLocalRun: input.hasLocalRun,
    rejected,
    unavailable,
  })) {
    return "reconciling";
  }
  if (rejected && !uncertain) return "rejected";
  return "reconciling";
}

export function commandTurnState(state: CommandState): "pending" | "running" | "reconciling" | "done" | "cancelled" {
  if (state === "queued" || state === "rejected") return state === "rejected" ? "done" : "pending";
  if (state === "cancelled") return "cancelled";
  if (state === "reconciling" || state === "submitting") return state === "submitting" ? "running" : "reconciling";
  return "running";
}

export type AllowedAction = "wait" | "retarget" | "cancel" | "check" | "retry";

/** Buttons follow command state, not the note text or locale. */
export function allowedActions(input: {
  role: string;
  turnState: string;
  waitingReason?: string | null;
  startRequest?: string | null;
  commandState?: CommandState | null;
  commandWaitingReason?: string | null;
}): AllowedAction[] {
  if (input.role !== "user") return [];
  const state = input.commandState
    ?? (input.turnState === "cancelled" ? "cancelled"
      : input.turnState === "reconciling" || input.turnState === "held" ? "reconciling"
        : input.turnState === "pending" ? "queued"
          : input.turnState === "done" && input.startRequest ? "rejected"
            : null);
  if (state === "queued" && input.waitingReason === "executor_offline" && !input.startRequest) {
    return ["wait", "retarget", "cancel"];
  }
  if (state === "queued") return ["cancel"];
  if (state === "reconciling" || input.turnState === "held" || input.waitingReason === "checking") {
    return ["check"];
  }
  if (state === "rejected") {
    return input.commandWaitingReason === "conflict" ? [] : ["retry"];
  }
  return [];
}
