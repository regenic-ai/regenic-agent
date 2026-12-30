import type { ExecutorChoice } from "./capabilities";
import { attemptStatusSql } from "./group-store";
import type { GroupStore } from "./group-store";

/** A switch governs new admissions only. Recovery, approvals of existing
 * plans, and intervention on existing attempts remain available. */
export function groupRelease(catalog: ExecutorChoice[], env: NodeJS.ProcessEnv = process.env) {
  const mode = env.REGENIC_GROUP_MODE?.trim() ?? "auto";
  const configured = env.REGENIC_GROUP_EXECUTORS;
  const ids = new Set(configured?.split(",").map(x => x.trim()).filter(Boolean));
  const allowed = catalog.filter(e => e.interactive && (configured === undefined || ids.has(e.id)));
  return {
    mode: mode === "auto" || mode === "manual" ? mode : "off",
    allowed: allowed.map(e => e.id),
  };
}

export function groupDiagnostics(db: GroupStore) {
  // Read only identifiers and timings. Never include input, evidence or output.
  const groups = db.all<{id:string; phase:string; generation:number; approved_at:string; updated_at:string}>(
    "SELECT id,phase,generation,approved_at,updated_at FROM task_groups WHERE approved_at IS NOT NULL");
  const events = db.all<{group_id:string;step_key:string;attempt_no:number;run_id:string|null;created_at:string;status:string}>(
    `SELECT a.group_id,a.step_key,a.attempt_no,t.run_id,a.created_at,${attemptStatusSql} AS status
     FROM group_attempts a JOIN tasks t ON t.id=a.task_id LEFT JOIN runs r ON r.run_id=t.run_id ORDER BY a.created_at`);
  const elapsed = groups.filter(g => ["partial","delivered"].includes(g.phase)).map(g =>
    Date.parse(g.updated_at.split("#")[0]) - Date.parse(g.approved_at.split("#")[0])
  ).filter(ms => ms >= 0).sort((a,b) => a-b);
  const count = (phase:string) => groups.filter(g => g.phase === phase).length;
  return {
    approved: groups.length, delivered: count("delivered"), partial: count("partial"),
    stopped: count("stopped"), p95_ms: elapsed[Math.ceil(elapsed.length * .95)-1] ?? null,
    interventions: db.all<{n:number}>("SELECT count(*) n FROM group_controls")[0].n,
    duplicate_runs: db.all<{n:number}>(`SELECT count(*) n FROM (
      SELECT t.id FROM group_attempts a JOIN tasks t ON t.id=a.task_id
      JOIN runs r ON r.task_id=t.id GROUP BY t.id HAVING count(DISTINCT r.run_id)>1)`)[0].n,
    wrong_conversation: db.all<{n:number}>(`SELECT count(*) n FROM task_groups g
      JOIN bubbles b ON b.id='group-answer-'||g.id WHERE b.conversation_id IS NOT g.conversation_id`)[0].n,
    impact_calls: db.all<{n:number}>("SELECT count(*) n FROM group_impact_reviews")[0].n,
    extra_runs: events.filter(e => e.attempt_no > 1 && e.run_id).length,
    groups: groups.map(({id,phase,generation}) => ({id,phase,generation})), events,
  };
}
