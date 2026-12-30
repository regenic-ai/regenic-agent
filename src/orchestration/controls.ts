import { randomUUID } from "node:crypto";
import type { ExecutorChoice } from "../capabilities";
import type { Group, Step } from "./store";
import type { GroupService, Input } from "./service";
import { GroupError } from "./service";
import type { InputReceipt, RunSnapshot } from "../kernel";

export interface ControlHost {
  steer(run: string, request: string, text: string): Promise<InputReceipt>;
  receipt(run: string, request: string): Promise<InputReceipt | null>;
  cancel(run: string): Promise<RunSnapshot>;
  closed(): boolean;
  now(): number;
}
type Control = {
  id: string;
  group_id: string;
  step_key: string;
  task_id: string;
  run_id: string | null;
  kind: "steer" | "reroute" | "revision" | "exclude" | "replan";
  state: string;
  instruction: string;
  executor_id: string;
  retry_at: number;
};
type Prepare = (
  group: Group,
  step: Step,
  prompt?: string,
  follow?: { chainId?: string; resume?: boolean; prior?: string; result?: string },
) => string;

// One durable control per current attempt at a time. No steering or cancellation
// may target a later attempt, even when the response arrives after a restart.
export class GroupControls {
  private busy = new Set<string>();
  constructor(
    private service: GroupService,
    private host: ControlHost,
    private prepare: Prepare,
  ) {}
  private get db() {
    return this.service.db;
  }
  private get store() {
    return this.service.store;
  }

  create(g: Group, steps: Step[], body: Input, catalog: ExecutorChoice[]) {
    const s = steps.find((s) => s.step_key === body.step_key);
    if (
      !s?.task_id ||
      s.task_id !== body.expected_task_id ||
      s.step_key === "__summary" ||
      !["running", "needs_decision"].includes(g.phase) ||
      (g.generation > 0 && this.store.meta("replan:"+g.id)!==String(g.generation))
    )
      throw new GroupError("当前步骤已变化或进入汇总", 409);
    const task = this.service.reads.task(s.task_id)!;
    if (
      (task.run_id ?? null) !== (body.expected_run_id ?? null) ||
      s.dispatch === "checking" ||
      this.service.pendingControl(s.task_id)
    )
      throw new GroupError("执行回执尚未确认或目标已变化", 409);
    const state = this.service.result(s).state;
    const current = catalog.find((e) => e.id === s.executor_id);
    if (body.action === "exclude" || body.action === "stop_step") {
      if (s.excluded_reason || !["queued","ready","running","syncing","waiting"].includes(state))
        throw new GroupError("步骤状态已变化",409);
      const active = !!task.run_id && (state==="running" || state==="waiting");
      const reason = body.action==="stop_step" ? "用户停止" : "用户排除";
      const id="gc-"+randomUUID();
      this.db.write(`INSERT INTO group_controls(id,group_id,step_key,task_id,run_id,kind,state,instruction,executor_id,created_at)
        VALUES(?,?,?,?,?,'exclude',?,?,?,?)`,id,g.id,s.step_key,s.task_id,task.run_id,
        active ? (current?.cancel ? "pending" : "draining") : "delivered",reason,s.executor_id,this.service.stamp());
      if (!active) this.exclude(this.control(id));
      return;
    }
    const steer = body.action === "steer";
    // DSH can accept a new prompt after the first turn has already closed.
    // Never use the earlier answer as proof that this extra instruction ran.
    const revision = steer && (s.executor_id === "dsh" || current?.label === "DSH");
    const target = steer ? s.executor_id : body.executor_id;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length > 2000 || (steer && !text)) throw new GroupError("请输入 1–2000 字的要求");
    if (!catalog.some((e) => e.id === target && e.interactive)) throw new GroupError("目标执行器不可用");
    if (steer) {
      if (!current?.steer || state !== "running" || !task.run_id || task.status !== "running")
        throw new GroupError("当前步骤不支持运行中追加", 409);
    } else {
      if (!["queued", "failed", "running", "ready", "syncing"].includes(state) || (target === s.executor_id && !text))
        throw new GroupError("请选择新的执行器或填写返工要求", 409);
    }
    if (!steer || revision) {
      if (
        this.db.reviewCount(g.id)+steps.reduce((n, t) => n + t.current_no, 0) +
          this.db.all(
            "SELECT id FROM group_controls WHERE group_id=? AND kind IN ('reroute','revision') AND state IN ('pending','checking','draining')",
            g.id,
          ).length >=
        7
      )
        throw new GroupError("已达到重试预算");
    }
    const id = "gc-" + randomUUID();
    const running = state === "running" && !!task.run_id;
    const stage = revision
      ? "draining"
      : steer
        ? "pending"
        : running
          ? current?.cancel
            ? "pending"
            : "draining"
          : "ready";
    const at = this.service.stamp();
    this.db.write(
      `INSERT INTO group_controls(id,group_id,step_key,task_id,run_id,kind,state,instruction,executor_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id,
      g.id,
      s.step_key,
      s.task_id,
      task.run_id,
      revision ? "revision" : steer ? "steer" : "reroute",
      stage,
      text,
      target as string,
      at,
    );
    if (stage === "ready") this.replace(g, s, this.control(id));
  }

  // The new spec is already durable. Keep the old attempt attached until
  // Core reports a terminal state, including after a restart or lost receipt.
  retire(g: Group, s: Step, cancel: boolean) {
    const task = this.service.reads.task(s.task_id!)!;
    if (s.dispatch === "queued") {
      this.db.write("UPDATE group_attempts SET dispatch='cancelled' WHERE task_id=?", s.task_id);
      this.store.updateTask(s.task_id!, { status:"stopped", status_line:"目标已调整" });
      return false;
    }
    if (!task.run_id || !["running","waiting"].includes(this.service.result(s).state)) return false;
    this.db.write(`INSERT INTO group_controls(id,group_id,step_key,task_id,run_id,kind,state,instruction,executor_id,created_at)
      VALUES(?,?,?,?,?,'replan',?,'目标已调整',?,?)`, "gc-"+randomUUID(),g.id,s.step_key,s.task_id,task.run_id,
      cancel ? "pending" : "draining",s.executor_id,this.service.stamp());
    return true;
  }

  private control(id: string) {
    return this.db.all<Control>("SELECT * FROM group_controls WHERE id=?", id)[0];
  }
  private settle(c: Control, state: string) {
    this.db.write("UPDATE group_controls SET state=? WHERE id=?", state, c.id);
    this.db.write(
      "UPDATE task_groups SET version=version+1,updated_at=? WHERE id=?",
      this.service.stamp(),
      c.group_id,
    );
  }
  private exclude(c: Control) {
    this.db.write("UPDATE group_steps SET excluded_reason=? WHERE group_id=? AND step_key=?",c.instruction,c.group_id,c.step_key);
    this.db.write("UPDATE group_attempts SET dispatch='cancelled' WHERE task_id=? AND dispatch='queued'",c.task_id);
    if (!c.run_id) this.store.updateTask(c.task_id,{status:"stopped",status_line:c.instruction});
    this.settle(c,"delivered");
  }

  private replace(g: Group, s: Step, c: Control) {
    const spec = JSON.parse(s.spec_json);
    const priorInstruction = typeof spec.instruction === "string" ? spec.instruction : "";
    const rework = c.kind === "reroute" && s.step_key !== "__summary";
    const priorResult = rework ? this.service.result(s).text?.slice(0, 1500) : undefined;
    const chainId = rework && c.executor_id === s.executor_id ? this.service.reads.task(s.task_id!)?.chain_id : undefined;
    spec.executor_id = c.executor_id;
    if (c.kind === "revision") {
      spec.instruction += "\n用户追加要求（以此为准）：" + c.instruction;
      const draft = this.service.result(s).text;
      spec.draft = draft?.slice(0, 5000);
    } else {
      delete spec.draft;
      if (c.instruction) spec.instruction = c.instruction;
    }
    const json = JSON.stringify(spec);
    if (s.dispatch === "queued") {
      this.db.write("UPDATE group_attempts SET dispatch='cancelled' WHERE task_id=?", c.task_id);
    }
    this.store.updateTask(c.task_id, {
      status: "stopped",
      status_line: c.kind === "revision" ? "已转入修订" : "已改投",
    });
    this.db.write(
      "UPDATE group_steps SET executor_id=?,spec_json=? WHERE group_id=? AND step_key=?",
      c.executor_id,
      json,
      g.id,
      s.step_key,
    );
    const plan = JSON.parse(g.plan_json);
    plan.steps = plan.steps.map((p: { key: string }) => (p.key === s.step_key ? spec : p));
    this.db.write("UPDATE task_groups SET plan_json=? WHERE id=?", JSON.stringify(plan), g.id);
    const carried =
      rework && (priorInstruction !== spec.instruction || priorResult)
        ? {
            ...(chainId ? { chainId } : {}),
            ...(priorInstruction !== spec.instruction ? { prior: priorInstruction } : {}),
            ...(priorResult ? { result: priorResult } : {}),
          }
        : undefined;
    this.prepare(g, { ...s, executor_id: c.executor_id, spec_json: json }, undefined, carried);
    this.settle(c, c.kind === "revision" ? "revised" : "delivered");
  }

  tick() {
    for (const c of this.db.all<Control>(
      "SELECT * FROM group_controls WHERE state IN ('pending','checking','draining')",
    )) {
      const g = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", c.group_id)[0];
      const s = this.db.steps(g.id).find((s) => s.step_key === c.step_key);
      const task = this.service.reads.task(c.task_id);
      if (g.stop_requested_at || !s || s.task_id !== c.task_id || !task || task.run_id !== c.run_id || !c.run_id) {
        this.settle(c, "discarded");
        continue;
      }
      if (this.busy.has(c.id)) continue;
      const run = this.service.reads.run(c.run_id);
      const ended = run && ["completed", "failed", "cancelled"].includes(run.status);
      if (c.kind === "replan" && ended) {
        this.store.transaction(() => {
          if (s.step_key !== "__summary") this.prepare(g,s);
          this.settle(c,"delivered");
        });
        continue;
      }
      if(c.kind==="exclude" && ended){
        this.store.transaction(()=>this.exclude(c));
        continue;
      }
      if (c.kind === "revision" && ended && ["ready", "failed"].includes(this.service.result(s).state)) {
        this.store.transaction(() => this.replace(g, s, c));
        continue;
      }
      if (c.kind === "reroute" && ended) {
        this.store.transaction(() => this.replace(g, s, c));
        continue;
      }
      if (c.state === "draining" || c.retry_at > this.host.now()) continue;
      if (c.kind === "steer" && ended && c.state === "pending") {
        this.settle(c, "rejected");
        continue;
      }
      this.busy.add(c.id);
      this.db.write("UPDATE group_controls SET state='checking' WHERE id=?", c.id);
      void this.issue(c)
        .catch((err) => console.error("control receipt failed", err))
        .finally(() => this.busy.delete(c.id));
    }
  }

  private async issue(c: Control) {
    let state = "checking";
    try {
      if (c.kind === "steer") {
        const receipt =
          c.state === "pending"
            ? await this.host.steer(c.run_id!, c.id, c.instruction)
            : await this.host.receipt(c.run_id!, c.id);
        if (receipt) state = receipt.status;
        else if (c.state === "checking") state = "pending"; // same run + same idempotency key
      } else {
        const receipt = await this.host.cancel(c.run_id!);
        if (receipt.run_id !== c.run_id) throw new Error("wrong run");
        if(!this.host.closed() && receipt.remote_stop==="unsupported")
          this.store.setMeta("group_remote_stop:"+c.run_id,"unsupported");
        state = receipt.remote_stop === "unsupported" && c.kind!=="exclude" && c.kind!=="replan" ? "rejected" : "draining";
      }
    } catch (error) {
      const status = (error as { httpStatus?: number }).httpStatus;
      if (status && [400, 403, 422].includes(status)) state = "rejected";
    }
    if (this.host.closed()) return;
    this.store.transaction(() => {
      const latest = this.control(c.id);
      if (latest.state !== "checking") return;
      const task = this.service.reads.task(c.task_id);
      const g = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", c.group_id)[0];
      if (!task || task.run_id !== c.run_id || g.stop_requested_at) {
        this.settle(c, "discarded");
        return;
      }
      if (c.kind === "replan" && state === "rejected") state = "draining";
      if (state === "checking" || state === "pending") {
        this.db.write("UPDATE group_controls SET state=?,retry_at=? WHERE id=?", state, this.host.now() + 2500, c.id);
        return;
      }
      this.settle(c, state);
    });
  }
}
