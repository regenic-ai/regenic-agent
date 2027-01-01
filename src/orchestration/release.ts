import type { ExecutorChoice } from "../capabilities";
import { attemptStatus } from "./policy";
import type { RunReadModel } from "./ports";
import type { GroupStore } from "./store";

/** A switch governs new admissions only. Recovery, approvals of existing
 * plans, and intervention on existing attempts remain available. */
export function groupRelease(catalog: ExecutorChoice[], env: NodeJS.ProcessEnv = process.env) {
  const mode = env.REGENIC_GROUP_MODE?.trim() ?? "auto";
  const configured = env.REGENIC_GROUP_EXECUTORS;
  const ids = new Set(configured?.split(",").map(x => x.trim()).filter(Boolean));
  const allowed = catalog.filter(e => !e.id.startsWith("agent-source:") && e.interactive && (configured === undefined || ids.has(e.id)));
  return {
    mode: mode === "auto" || mode === "manual" ? mode : "off",
    allowed: allowed.map(e => e.id),
  };
}

export function groupDiagnostics(db: GroupStore, reads: RunReadModel) {
  // Read only identifiers and timings. Never include input, evidence or output.
  const groups = db.all<{id:string; phase:string; generation:number; approved_at:string; updated_at:string}>(
    "SELECT id,phase,generation,approved_at,updated_at FROM task_groups WHERE approved_at IS NOT NULL");
  const events = db.all<{group_id:string;step_key:string;attempt_no:number;task_id:string;dispatch:string;created_at:string}>(
    "SELECT group_id,step_key,attempt_no,task_id,dispatch,created_at FROM group_attempts ORDER BY created_at",
  ).map((attempt) => {
    const task = reads.task(attempt.task_id);
    const run = task?.run_id ? reads.run(task.run_id) : null;
    return {
      group_id: attempt.group_id,
      step_key: attempt.step_key,
      attempt_no: attempt.attempt_no,
      run_id: task?.run_id ?? null,
      created_at: attempt.created_at,
      status: attemptStatus(attempt.dispatch, task?.status, run?.status),
    };
  });
  const elapsed = groups.filter(g => ["partial","delivered"].includes(g.phase)).map(g =>
    Date.parse(g.updated_at.split("#")[0]) - Date.parse(g.approved_at.split("#")[0])
  ).filter(ms => ms >= 0).sort((a,b) => a-b);
  const count = (phase:string) => groups.filter(g => g.phase === phase).length;
  const duplicate = db.all<{task_id:string}>("SELECT task_id FROM group_attempts")
    .filter((row) => reads.runsForTask(row.task_id).length > 1).length;
  return {
    approved: groups.length, delivered: count("delivered"), partial: count("partial"),
    stopped: count("stopped"), p95_ms: elapsed[Math.ceil(elapsed.length * .95)-1] ?? null,
    interventions: db.all<{n:number}>("SELECT count(*) n FROM group_controls")[0].n,
    duplicate_runs: duplicate,
    wrong_conversation: db.all<{n:number}>(`SELECT count(*) n FROM task_groups g
      JOIN bubbles b ON b.id='group-answer-'||g.id WHERE b.conversation_id IS NOT g.conversation_id`)[0].n,
    impact_calls: db.all<{n:number}>("SELECT count(*) n FROM group_impact_reviews")[0].n,
    extra_runs: events.filter(e => e.attempt_no > 1 && e.run_id).length,
    groups: groups.map(({id,phase,generation}) => ({id,phase,generation})), events,
  };
}
