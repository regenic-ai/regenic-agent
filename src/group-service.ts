import { groupRelease } from "./group-release";
import { createHash, randomUUID } from "node:crypto";
import type { AgentStore, BubbleRecord } from "./store";
import type { ExecutorChoice } from "./capabilities";
import { attemptStatusSql } from "./group-store";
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

  private validate(body: Input, catalog: ExecutorChoice[]) {
    if (body.strict_readonly || (Array.isArray(body.steps) && body.steps.some(s=>s?.strict_readonly)))
      throw new GroupError("当前执行器未验证系统级只读隔离，未派发",403);
    const goal = field(body.goal, 2000);
    const executor = (value: unknown) => {
      const id = field(value, 256);
      if (!catalog.some((e) => e.interactive && e.id === id)) throw new GroupError("执行器不可用，请调整计划");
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
    return { goal, summary, steps };
  }

  approve(group: Group, edits: unknown, catalog: ExecutorChoice[]) {
    const policy = groupRelease(catalog);
    catalog = catalog.filter(e => policy.allowed.includes(e.id));
    const origin = this.store.bubble(group.origin_bubble_id);
    if (
      !group.parent_run_id ||
      !origin ||
      origin.conversation_id !== group.conversation_id ||
      this.store.conversation(group.conversation_id)?.archived ||
      this.db.steps(group.id).some((s) => s.task_id)
    )
      throw new GroupError("计划所属会话或状态已变化", 409);
    const draft = edits === undefined ? { ...JSON.parse(group.plan_json), executor_id: group.executor_id } : edits;
    if (!draft || typeof draft !== "object") throw new GroupError("计划无效");
    const { goal, summary, steps } = this.validate(draft as Input, catalog);
    this.db.write("DELETE FROM group_steps WHERE group_id=?", group.id);
    this.saveSteps(group.id, steps, summary);
    this.db.write(
      "UPDATE task_groups SET title=?, plan_json=?,executor_id=?,approved_at=? WHERE id=?",
      goal.slice(0, 80),
      JSON.stringify({ goal, steps, require_sources: (draft as Input).require_sources === true }),
      summary,
      this.stamp(),
      group.id,
    );
  }

  create(body: Input, catalog: ExecutorChoice[], origin: BubbleRecord, parentRun?: string): string {
    const key = field(body.client_request_id, 128);
    const hash = fingerprint(body);
    const existing = this.db.all<Group>("SELECT * FROM task_groups WHERE request_key=?", key)[0];
    if (existing) {
      if (existing.request_hash !== hash) throw new GroupError("提交编号已使用", 409);
      return existing.id;
    }
    const policy = groupRelease(catalog);
    if (policy.mode === "off" || (parentRun && policy.mode !== "auto"))
      throw new GroupError("当前不允许新建此类协作任务", 403);
    if (parentRun) catalog = catalog.filter(e => policy.allowed.includes(e.id));
    const conversation = field(body.conversation_id, 160);
    if (!/^c-[\w-]{1,80}$/.test(conversation)) throw new GroupError("会话编号无效");
    if (this.store.conversation(conversation)?.archived) throw new GroupError("会话已归档");
    const { goal, summary, steps } = this.validate(body, catalog);
    if (parentRun && this.db.all("SELECT 1 FROM task_groups WHERE parent_run_id=?", parentRun).length)
      throw new GroupError("本轮已有协作计划，请勿重复提交");
    const id = randomUUID(),
      at = this.stamp();
    this.store.transaction(() => {
      if (!parentRun)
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
        conversation_id,title,plan_json,scope_json,budget_json,executor_id,phase,approved_at,created_at,updated_at,parent_run_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        key,
        hash,
        JSON.stringify({ id }),
        origin.id,
        conversation,
        goal.slice(0, 80),
        JSON.stringify({ goal, steps, require_sources: body.require_sources === true }),
        JSON.stringify({ manual: !parentRun }),
        JSON.stringify({ maxStarts: 8 }),
        summary,
        parentRun ? "awaiting_approval" : "running",
        parentRun ? null : at,
        at,
        at,
        parentRun ?? null,
      );
      this.saveSteps(id, steps, summary);
    });
    return id;
  }

  private saveSteps(id: string, steps: { key: string; instruction: string; executor_id: string }[], summary: string) {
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
  }

  pendingControl(taskId: string) {
    return (
      this.db.all(
        "SELECT 1 FROM group_controls WHERE task_id=? AND state IN ('pending','checking','draining')",
        taskId,
      ).length > 0
    );
  }

  result(step: Step): Result {
    if(step.excluded_reason)return {state:"failed"};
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

  // Do not expose old text after an input has been withdrawn or replaced
  // in place. Resolve every pinned revision against the live projection.
  private editions(g: Group) {
    return this.db.all<{generation:number;task_id:string;manifest_json:string;published_at:string}>(
      "SELECT generation,task_id,manifest_json,published_at FROM group_summaries WHERE group_id=? AND published_at IS NOT NULL ORDER BY generation DESC",g.id
    ).map(entry=>{
      const valid = JSON.parse(entry.manifest_json).every((r:{state:string;taskId:string;version:number})=>{
        if(r.state!=="ready")return true;
        const task=this.store.task(r.taskId);
        const run=task?.run_id && this.store.run(task.run_id);
        const pin=this.db.all<{fingerprint:string}>("SELECT fingerprint FROM group_results WHERE task_id=? AND version=?",r.taskId,r.version)[0];
        return !!run && !!pin && fingerprint(classifyResult(run,false))===pin.fingerprint;
      });
      const task=this.store.task(entry.task_id);
      const run=task?.run_id && this.store.run(task.run_id);
      const result=valid && run ? classifyResult(run,false) : null;
      return {generation:entry.generation, at:entry.published_at,
        text: entry.generation!==g.generation && result?.state==="ready" ? result.text : undefined};
    });
  }

  missingOrigin(g:Group) {
    return !this.store.conversation(g.conversation_id) ||
      this.store.bubble(g.origin_bubble_id)?.conversation_id!==g.conversation_id;
  }

  rebind(g:Group, target:unknown) {
    const conversation=typeof target==="string" && this.store.conversation(target);
    if (!this.missingOrigin(g) || !conversation || conversation.archived ||
        this.store.bubble("group-answer-"+g.id) || g.phase!=="needs_decision")
      throw new GroupError("请核对任务和接收会话，已有交付不能转移",409);
    const origin="group-origin-"+randomUUID();
    this.store.insertBubble({
      id:origin,conversation_id:conversation.id,role:"user",kind:"text",
      body:"恢复协作任务 · "+JSON.parse(g.plan_json).goal,created_at:this.stamp(),
      client_id:null,task_id:null,turn_state:"done",note:null,client_request_id:null,
      steer_run_id:null,start_request:null,seq:null,
    });
    this.db.write("UPDATE task_groups SET origin_bubble_id=?,conversation_id=? WHERE id=?",origin,conversation.id,g.id);
    this.db.write("UPDATE tasks SET origin_bubble_id=? WHERE id IN (SELECT task_id FROM group_attempts WHERE group_id=?)",origin,g.id);
  }

  views(catalog: ExecutorChoice[] = []) {
    return this.db.groups().map((g) => ({
      id: g.id,
      origin_bubble_id: g.origin_bubble_id,
      conversation_id: g.conversation_id,
      updated_at: g.updated_at,
      impact_calls: this.db.reviewCount(g.id),
      primary: g.parent_run_id ? this.store.run(g.parent_run_id)?.executor_id : g.executor_id,
      generation: g.generation,
      editions: this.editions(g),
      require_sources: JSON.parse(g.plan_json).require_sources === true,
      stale: this.store.meta("replan:"+g.id)!==String(g.generation) && !!g.generation && this.db.all("SELECT 1 FROM group_summaries WHERE group_id=? AND generation=? AND state='invalidated'",g.id,g.generation).length>0,
      revising: this.store.meta("replan:"+g.id)===String(g.generation),
      review: !!this.store.meta("group_review:"+g.id),
      unread: !!this.store.meta("group_unread:"+g.id),
      goal: JSON.parse(g.plan_json).goal as string,
      missing_origin: g.phase==="needs_decision" && this.missingOrigin(g) && !this.store.bubble("group-answer-"+g.id),
      automatic: !!g.parent_run_id,
      phase: g.phase,
      version: g.version,
      steps: this.db.steps(g.id).map((s) => ({
        key: s.step_key,
        instruction: JSON.parse(s.spec_json).instruction as string,
        executor_id: s.executor_id,
        attempt: s.current_no,
        excluded: s.excluded_reason,
        offline: s.dispatch==="queued" && !catalog.some(e=>e.interactive && e.id===s.executor_id),
        status_line: s.task_id ? this.store.task(s.task_id)?.status_line : null,
        last_activity: s.task_id ? this.store.run(this.store.task(s.task_id)?.run_id || "")?.last_item_at : null,
        history: this.db.all<{attempt_no:number;executor_id:string;run_id:string|null;status:string;created_at:string}>(
          `SELECT a.attempt_no,a.executor_id,a.created_at,t.run_id,${attemptStatusSql} AS status
           FROM group_attempts a JOIN tasks t ON t.id=a.task_id LEFT JOIN runs r ON r.run_id=t.run_id
           WHERE a.group_id=? AND a.step_key=? ORDER BY a.attempt_no`, g.id,s.step_key).map(h=>({...h,unsupported:!!h.run_id && this.store.meta("group_remote_stop:"+h.run_id)==="unsupported"})),
        control: this.db.all<{ state: string; kind: string; executor_id: string; instruction: string }>(
          "SELECT state,kind,executor_id,instruction FROM group_controls WHERE group_id=? AND step_key=? ORDER BY rowid DESC LIMIT 1",
          g.id,
          s.step_key,
        )[0],
        pending: s.task_id ? this.pendingControl(s.task_id) : false,
        task_id: s.task_id,
        ...this.result(s),
        source_thread_id: s.task_id ? this.store.run(this.store.task(s.task_id)?.run_id || "")?.source_thread_id : null,
        run_id: s.task_id ? this.store.task(s.task_id)?.run_id : null,
      })),
    }));
  }
}
