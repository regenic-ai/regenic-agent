import type { DatabaseSync } from "node:sqlite";

const schema = `
CREATE TABLE IF NOT EXISTS group_impact_reviews(
 id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES task_groups(id),
 executor_id TEXT NOT NULL, context_hash TEXT NOT NULL, request_hash TEXT NOT NULL,
 state TEXT NOT NULL, prompt TEXT, run_id TEXT, result TEXT, deadline INTEGER NOT NULL,
 UNIQUE(group_id,request_hash)
);
CREATE INDEX IF NOT EXISTS gi_state ON group_impact_reviews(state);

CREATE TABLE IF NOT EXISTS task_groups(
  id TEXT PRIMARY KEY NOT NULL, request_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL, receipt_json TEXT NOT NULL,
  origin_bubble_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  parent_run_id TEXT, parent_command_id TEXT, title TEXT NOT NULL,
  plan_json TEXT NOT NULL, scope_json TEXT NOT NULL, budget_json TEXT NOT NULL,
  executor_id TEXT NOT NULL, approved_at TEXT, partial_approval_hash TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('awaiting_approval','running','needs_decision','synthesizing','delivered','partial','stopping','stopped')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),
  stop_requested_at TEXT, stale INTEGER NOT NULL DEFAULT 0 CHECK(stale IN(0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tg_parent ON task_groups(parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tg_active ON task_groups(phase,updated_at);
CREATE INDEX IF NOT EXISTS tg_origin ON task_groups(conversation_id,origin_bubble_id);
CREATE TABLE IF NOT EXISTS group_steps(
  group_id TEXT NOT NULL REFERENCES task_groups(id), step_key TEXT NOT NULL,
  position INTEGER NOT NULL, spec_json TEXT NOT NULL, executor_id TEXT NOT NULL,
  current_no INTEGER NOT NULL DEFAULT 0 CHECK(current_no>=0),
  excluded_reason TEXT, stop_requested_at TEXT,
  PRIMARY KEY(group_id,step_key), UNIQUE(group_id,position)
);
CREATE TABLE IF NOT EXISTS group_attempts(
  group_id TEXT NOT NULL, step_key TEXT NOT NULL, attempt_no INTEGER NOT NULL CHECK(attempt_no>0),
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id), executor_id TEXT NOT NULL,
  spec_snapshot_json TEXT NOT NULL, dispatch TEXT NOT NULL DEFAULT 'queued', retry_at INTEGER DEFAULT 0, checks INTEGER DEFAULT 0, created_at TEXT NOT NULL,
  PRIMARY KEY(group_id,step_key,attempt_no),
  FOREIGN KEY(group_id,step_key) REFERENCES group_steps(group_id,step_key)
);
-- Even an older dispatcher opening this database cannot claim an unapproved plan.
CREATE TRIGGER IF NOT EXISTS group_require_approval BEFORE INSERT ON group_attempts
WHEN EXISTS (SELECT 1 FROM task_groups WHERE id=NEW.group_id AND
  (approved_at IS NULL OR phase IN ('awaiting_approval','stopping','stopped')))
BEGIN
  SELECT RAISE(ABORT,'task group not approved');
END;
CREATE TABLE IF NOT EXISTS group_results(
  task_id TEXT NOT NULL REFERENCES group_attempts(task_id),
  version INTEGER NOT NULL CHECK(version>0), run_id TEXT NOT NULL,
  face TEXT NOT NULL CHECK(face IN ('visible','silent','missing','withdrawn')),
  excerpt TEXT, evidence_json TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,version)
);
-- Compare the previous fingerprint before inserting. A -> B -> A is legitimate.
CREATE TABLE IF NOT EXISTS group_summaries(
  group_id TEXT NOT NULL REFERENCES task_groups(id), generation INTEGER NOT NULL CHECK(generation>0),
  manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL,
  task_id TEXT NOT NULL UNIQUE REFERENCES group_attempts(task_id), answer_bubble_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','invalidated','failed','published','stopped')),
  created_at TEXT NOT NULL, published_at TEXT, PRIMARY KEY(group_id,generation)
);
CREATE TABLE IF NOT EXISTS group_controls(
  id TEXT PRIMARY KEY NOT NULL, group_id TEXT NOT NULL, step_key TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES group_attempts(task_id), run_id TEXT, kind TEXT NOT NULL,
  state TEXT NOT NULL, instruction TEXT NOT NULL, executor_id TEXT NOT NULL, created_at TEXT NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(group_id,step_key) REFERENCES group_steps(group_id,step_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS group_pending_control ON group_controls(task_id)
  WHERE state IN ('pending','checking','draining');
CREATE INDEX IF NOT EXISTS group_control_step ON group_controls(group_id,step_key);
CREATE TABLE IF NOT EXISTS group_mail(
  id TEXT PRIMARY KEY NOT NULL, group_id TEXT NOT NULL REFERENCES task_groups(id),
  kind TEXT NOT NULL CHECK(kind IN ('result','failure','question','progress','answer')),
  task_id TEXT, step_key TEXT, call_id TEXT, body TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','answered','closed')),
  answer TEXT, dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL, options_json TEXT,
  UNIQUE(group_id,dedupe_key)
);
CREATE INDEX IF NOT EXISTS group_mail_task ON group_mail(task_id,kind,state);
CREATE TABLE IF NOT EXISTS group_gates(
  id TEXT PRIMARY KEY NOT NULL, group_id TEXT NOT NULL REFERENCES task_groups(id),
  kind TEXT NOT NULL, step_key TEXT, question TEXT NOT NULL, options_json TEXT NOT NULL,
  proposal_json TEXT, state TEXT NOT NULL CHECK(state IN ('open','resolved')),
  resolution TEXT, resolver TEXT, created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS group_gate_open ON group_gates(group_id) WHERE state='open';
CREATE TABLE IF NOT EXISTS flow_messages(
  id TEXT PRIMARY KEY NOT NULL, flow_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
  kind TEXT NOT NULL, body TEXT NOT NULL, payload_json TEXT, in_reply_to TEXT, evidence_json TEXT,
  revision INTEGER NOT NULL CHECK(revision>0), state TEXT NOT NULL, dedupe_key TEXT NOT NULL,
  task_id TEXT, call_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(flow_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS flow_messages_flow ON flow_messages(flow_id, created_at);
CREATE INDEX IF NOT EXISTS flow_messages_task ON flow_messages(task_id, kind, state);
CREATE INDEX IF NOT EXISTS flow_messages_call ON flow_messages(call_id);
CREATE TABLE IF NOT EXISTS group_coordinator_runs(
  id TEXT PRIMARY KEY NOT NULL, group_id TEXT NOT NULL REFERENCES task_groups(id),
  task_id TEXT NOT NULL UNIQUE, executor_id TEXT NOT NULL, mail_ids_json TEXT NOT NULL,
  context_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','done','fallback')),
  run_id TEXT, reason TEXT, deadline INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS group_coordinator_state ON group_coordinator_runs(state);
CREATE TABLE IF NOT EXISTS group_actions(
  group_id TEXT NOT NULL REFERENCES task_groups(id), client_request_id TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE, actor TEXT NOT NULL, action TEXT NOT NULL, payload_hash TEXT NOT NULL,
  receipt_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(group_id,client_request_id)
);
`;

export interface Group {
  approved_at: string | null;
  id: string;
  updated_at: string;
  parent_run_id: string | null;
  origin_bubble_id: string;
  conversation_id: string;
  request_hash: string;
  title: string;
  executor_id: string;
  plan_json: string;
  phase: string;
  version: number;
  generation: number;
  stop_requested_at: string | null;
  partial_approval_hash: string | null;
}
export interface Step {
  step_key: string;
  current_no: number;
  excluded_reason?: string | null;
  executor_id: string;
  spec_json: string;
  task_id: string | null;
  dispatch: string | null;
  retry_at: number;
  checks: number;
  actual_executor_id?: string | null;
  actual_installation_id?: string | null;
}
export class GroupStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(schema);
    if (!this.all<{ name: string }>("PRAGMA table_info(group_mail)").some((c) => c.name === "options_json"))
      db.exec("ALTER TABLE group_mail ADD COLUMN options_json TEXT");
    for (const table of ["group_attempts", "group_impact_reviews"]) {
      const names = this.all<{ name: string }>(`PRAGMA table_info(${table})`).map(column => column.name);
      if (!names.includes("actual_executor_id")) db.exec(`ALTER TABLE ${table} ADD COLUMN actual_executor_id TEXT`);
      if (!names.includes("actual_installation_id")) db.exec(`ALTER TABLE ${table} ADD COLUMN actual_installation_id TEXT`);
    }
    const columns = this.all<{ name: string }>("PRAGMA table_info(flow_messages)").map((column) => column.name);
    if (!columns.includes("task_id")) db.exec("ALTER TABLE flow_messages ADD COLUMN task_id TEXT");
    if (!columns.includes("call_id")) db.exec("ALTER TABLE flow_messages ADD COLUMN call_id TEXT");
  }

  write(sql: string, ...params: (string | number | null)[]): void {
    this.db.prepare(sql).run(...params);
  }

  all<T>(sql: string, ...params: (string | number)[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  groups(): Group[] {
    return this.all<Group>("SELECT * FROM task_groups ORDER BY updated_at,id");
  }

  reviewCount(id:string) {
    return this.all<{n:number}>("SELECT count(*) n FROM group_impact_reviews WHERE group_id=?",id)[0].n;
  }

  owns(taskId?: string | null): boolean {
    return !!taskId && (!!this.db.prepare("SELECT 1 FROM group_attempts WHERE task_id=?").get(taskId) ||
      !!this.db.prepare("SELECT 1 FROM group_coordinator_runs WHERE task_id=?").get(taskId));
  }

  coordinatorCount(id: string) {
    return this.all<{ n: number }>("SELECT count(*) n FROM group_coordinator_runs WHERE group_id=?", id)[0].n;
  }

  steps(id: string): Step[] {
    return this.all<Step>(
      `SELECT s.*,a.task_id,a.dispatch,a.retry_at,a.checks,a.actual_executor_id,a.actual_installation_id FROM group_steps s
      LEFT JOIN group_attempts a ON a.group_id=s.group_id AND a.step_key=s.step_key
      AND a.attempt_no=s.current_no WHERE s.group_id=? ORDER BY s.position`,
      id,
    );
  }
}
