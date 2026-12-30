import type { RunRecord } from "../store";
import { readPlan } from "../message-projector";
import { arrivedAnswer, resolveOutcome } from "../outcome";

export type StepState =
  | "queued" | "checking" | "running" | "waiting" | "syncing" | "failed" | "ready" | "stopped"
  /** Not started because a dependency has not produced a usable result. */
  | "blocked";
export interface Result {
  state: StepState;
  text?: string;
  evidence?: unknown;
}

export function classifyResult(run: RunRecord, waiting: boolean): Result {
  if (waiting) return { state: "waiting" };
  if (!run.applied) return { state: "running" };
  const outcome = resolveOutcome(run);
  if (run.status !== "completed" || ["error", "quiet", "truncated"].includes(outcome)) return { state: "failed" };
  const plan = readPlan(run.more_messages);
  const text = (plan.messages?.map((m) => m.text).join("\n") ?? run.summary ?? "").trim();
  if (arrivedAnswer({ outcome, usesResultList: !!plan.messages, face: text ? "visible" : "missing" })) {
    return {
      state: "ready",
      text,
      evidence: plan.messages?.map(({ entry, revision }) => ({ entry, revision })) ?? [],
    };
  }
  return { state: plan.messages ? "failed" : "syncing" };
}

export function canSummarize(states: StepState[], partial: boolean): boolean {
  return states.includes("ready") && states.every((s) => s === "ready" || (partial && s === "failed"));
}

export function attemptStatus(dispatch: string, taskStatus: string | undefined, runStatus: string | undefined) {
  if (dispatch === "cancelled" || runStatus === "cancelled") return "cancelled";
  if (runStatus === "failed") return "failed";
  if (dispatch === "queued" && taskStatus === "running") return "queued";
  return taskStatus ?? "queued";
}
