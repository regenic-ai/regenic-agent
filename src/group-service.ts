import { createHash, randomUUID } from "node:crypto";
import type { AgentStore, BubbleRecord } from "./store";
import type { ExecutorChoice } from "./capabilities";
import type { Group, Step } from "./group-store";
import { classifyResult, type Result } from "./group-policy";

export class GroupError extends Error {
  constructor(
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}
export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function field(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new GroupError("请检查目标、步骤和执行器");
  return value.trim();
}
export type Input = Record<string, unknown>;

export class GroupService {
  constructor(
    readonly store: AgentStore,
    readonly stamp: () => string,
    readonly clock: () => Date,
  ) {}
  get db() {
    return this.store.groups;
  }

  create(body: Input, catalog: ExecutorChoice[], origin: BubbleRecord): string {
    const key = field(body.client_request_id, 128);
    const hash = fingerprint(body);
    const existing = this.db.all<Group>("SELECT * FROM task_groups WHERE request_key=?", key)[0];
    if (existing) {
      if (existing.request_hash !== hash) throw new GroupError("提交编号已使用", 409);
      return existing.id;
    }
    const conversation = field(body.conversation_id, 160);
    if (!/^c-[\w-]{1,80}$/.test(conversation)) throw new GroupError("会话编号无效");
    if (this.store.conversation(conversation)?.archived) throw new GroupError("会话已归档");
    const goal = field(body.goal, 2000);
    const executor = (value: unknown) => {
      const id = field(value, 256);
      if (!catalog.some((e) => e.interactive && e.id === id)) throw new GroupError("执行器不可用");
      return id;
    };
    const summary = executor(body.executor_id);
    if (!Array.isArray(body.steps) || body.steps.length < 2 || body.steps.length > 4)
      throw new GroupError("需要 2 至 4 个步骤");
    const steps = body.steps.map((s, i) => ({
      key: "step" + (i + 1),
      instruction: field(s?.instruction, 2000),
      executor_id: executor(s?.executor_id),
    }));
    const id = randomUUID(),
      at = this.stamp();
    this.store.transaction(() => {
      this.store.insertBubble({
        ...origin,
        conversation_id: conversation,
        body: goal,
        turn_state: "done",
        target_chain_id: null,
        target_executor_id: null,
        client_request_id: null,
        client_id: null,
      });
      this.db.write(
        `INSERT INTO task_groups(id,request_key,request_hash,receipt_json,origin_bubble_id,
        conversation_id,title,plan_json,scope_json,budget_json,executor_id,phase,approved_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?)`,
        id,
        key,
        hash,
        JSON.stringify({ id }),
        origin.id,
        conversation,
        goal.slice(0, 80),
        JSON.stringify({ goal, steps }),
        JSON.stringify({ manual: true }),
        JSON.stringify({ maxStarts: 8 }),
        summary,
        at,
        at,
        at,
      );
      [...steps, { key: "__summary", instruction: "综合交付", executor_id: summary }].forEach((s, i) =>
        this.db.write(
          "INSERT INTO group_steps(group_id,step_key,position,spec_json,executor_id) VALUES(?,?,?,?,?)",
          id,
          s.key,
          i,
          JSON.stringify(s),
          s.executor_id,
        ),
      );
    });
    return id;
  }

  result(step: Step): Result {
    if (!step.task_id) return { state: "queued" };
    const task = this.store.task(step.task_id);
    if (!task || task.status === "failed") return { state: "failed" };
    if (task.status === "stopped") return { state: "stopped" };
    const run = task.run_id && this.store.run(task.run_id);
    if (!run) return { state: step.dispatch === "queued" ? "queued" : "checking" };
    const waiting = this.store
      .cardsForRun(run.run_id)
      .some((c) => ["open", "continuing", "checking"].includes(c.status));
    const result = classifyResult(run, waiting);
    if (result.state === "syncing") {
      const since = this.store.meta("group_missing:" + run.run_id);
      if (since && this.clock().getTime() - Number(since) >= 90_000) return { state: "failed" };
    }
    return result;
  }

  views() {
    return this.db.groups().map((g) => ({
      id: g.id,
      origin_bubble_id: g.origin_bubble_id,
      phase: g.phase,
      version: g.version,
      steps: this.db.steps(g.id).map((s) => ({
        key: s.step_key,
        instruction: JSON.parse(s.spec_json).instruction as string,
        executor_id: s.executor_id,
        attempt: s.current_no,
        task_id: s.task_id,
        ...this.result(s),
        run_id: s.task_id ? this.store.task(s.task_id)?.run_id : null,
      })),
    }));
  }
}
