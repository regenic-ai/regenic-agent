import type { RunSnapshot } from "../kernel";

/** Core attests the selected source and installation on the durable run. */
export function matchesRunSelection(target: string, run: RunSnapshot, bound?: { executor?: string | null; installation?: string | null }): boolean {
  if (!run.executor_id || !run.run_id) return false;
  if (target.startsWith("agent-source:")) {
    if (run.agent_source !== target.slice("agent-source:".length) || !run.installation_id) return false;
    if (bound?.executor && (bound.executor !== run.executor_id || bound.installation !== run.installation_id)) return false;
    return true;
  }
  return run.executor_id === target && (!bound?.executor || bound.executor === run.executor_id);
}
