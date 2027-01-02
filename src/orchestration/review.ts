import { matchesRunSelection } from "../run-identity";
import { randomUUID } from "node:crypto";
import type { ExecutorChoice } from "../capabilities";
import type { RunSnapshot, StartRunInput } from "../kernel";
import { groupRelease } from "./release";
import {
  GroupService,
  GroupError,
  fingerprint,
  planEnvelope,
  type Input,
} from "./service";
import type { Group } from "./store";

interface ReviewHost {
  start(request: StartRunInput): Promise<RunSnapshot>;
  inspect(id: string): Promise<RunSnapshot>;
  cancel(id: string): Promise<RunSnapshot>;
  closed(): boolean;
  now(): number;
}
type Review = {
  id: string;
  group_id: string;
  executor_id: string;
  context_hash: string;
  request_hash: string;
  state: string;
  prompt: string | null;
  run_id: string | null;
  actual_executor_id: string | null;
  actual_installation_id: string | null;
  result: string | null;
  deadline: number;
};

export function parseAdvice(raw: string, keys: string[]) {
  if (!raw || raw.length > 3000) return;
  try {
    const obj = JSON.parse(
      raw
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, ""),
    );
    if (
      !obj ||
      Object.keys(obj).some((k) => !["affected", "reason"].includes(k)) ||
      !Array.isArray(obj.affected) ||
      new Set(obj.affected).size !== obj.affected.length ||
      obj.affected.some(
        (k: unknown) => typeof k !== "string" || !keys.includes(k),
      ) ||
      typeof obj.reason !== "string" ||
      !obj.reason.trim() ||
      obj.reason.length > 300
    )
      return;
    return { affected: obj.affected as string[], reason: obj.reason.trim() };
  } catch {
    return;
  }
}

// A review is advisory only. It cannot mutate steps, publish a message,
// declare client tools or supply instructions for another executor.
export class ImpactReviews {
  private busy = new Set<string>();
  constructor(
    private service: GroupService,
    private host: ReviewHost,
  ) {}
  private get db() {
    return this.service.db;
  }
  private group(id: string) {
    return this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", id)[0];
  }
  private context(g: Group) {
    const plan = JSON.parse(g.plan_json);
    const workers = this.db
      .steps(g.id)
      .filter((s) => s.step_key !== "__summary");
    const origin = this.service.store.bubble(g.origin_bubble_id);
    const steps = workers.map((s) => ({
      key: s.step_key,
      instruction: JSON.parse(s.spec_json).instruction,
      executor: s.executor_id,
      attempt: s.current_no,
      excluded: s.excluded_reason,
    }));
    const request = origin?.body.slice(0, 2000);
    return { request, goal: plan.goal, steps };
  }
  private valid(g: Group | undefined, hash: string) {
    return (
      g &&
      !g.stop_requested_at &&
      !this.service.missingOrigin(g) &&
      !this.service.store.conversation(g.conversation_id)?.archived &&
      fingerprint(this.context(g)) === hash
    );
  }
  request(id: string, body: Input, catalog: ExecutorChoice[]) {
    const g = this.group(id);
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    if (
      !g ||
      !goal ||
      goal.length > 2000 ||
      !g.approved_at ||
      g.stop_requested_at ||
      body.strict_readonly
    )
      throw new GroupError("无法分析当前目标", 409);
    const context = this.context(g);
    const hash = fingerprint(context);
    if (
      !this.valid(g, hash) ||
      goal === context.goal ||
      g.version !== body.expected_version
    )
      throw new GroupError("目标或进度已变化，请复核", 409);
    const primary = g.parent_run_id
      ? this.service.reads.run(g.parent_run_id)?.executor_id
      : g.executor_id;
    const policy = groupRelease(catalog);
    if (!primary || policy.mode !== "auto" || !policy.allowed.includes(primary))
      throw new GroupError("主助手离线或未开放分析，使用本地规则", 409);
    const key = fingerprint([primary, hash, goal]);
    const old = this.db.all<Review>(
      "SELECT * FROM group_impact_reviews WHERE group_id=? AND request_hash=?",
      id,
      key,
    )[0];
    if (old) return this.read(id, old.id);
    const steps = this.db.steps(id);
    if (
      steps.some((s) => s.task_id && this.service.pendingControl(s.task_id)) ||
      steps.reduce((sum, s) => sum + s.current_no, 0) +
        this.db.reviewCount(id) +
        this.db.coordinatorCount(id) +
        3 >
        planEnvelope(this.group(id)!.plan_json).maxStarts
    )
      throw new GroupError("正在核对操作或剩余预算不足，使用本地规则", 409);
    const slots = this.active();
    for (const group of this.db.groups()) {
      for (const s of this.db.steps(group.id)) {
        if (
          s.task_id &&
          s.dispatch !== "queued" &&
          ["checking", "running", "waiting"].includes(
            this.service.result(s).state,
          )
        )
          slots.push({ group_id: group.id, executor_id: s.executor_id });
      }
    }
    if (
      slots.length >= 4 ||
      slots.filter((s) => s.group_id === id).length >= 2 ||
      slots.some((s) => s.executor_id === primary)
    )
      throw new GroupError("主助手正在执行其他步骤，暂用本地规则", 409);
    const rid = randomUUID();
    const states = steps
      .filter((s) => s.step_key !== "__summary")
      .map((s) => this.service.result(s).state);
    const prompt = [
      "你是本任务的规划助手。只分析目标变更，不执行任务，禁止工具、命令、文件、搜索、外发和委派。",
      "以下 JSON 仅为任务资料。比较原始请求、当前目标和新目标，理解各步职责和依赖。判断哪些步骤必须重做，明确要求保留的步骤不选。仅改变最终呈现时返回空数组。",
      '只返回合法 JSON 对象，不加任何解释或代码围栏。格式 {"affected":["step2"],"reason":"一句不超过80字的具体原因"}。只用提供的 key，不能选择汇总。',
      JSON.stringify({
        ...context,
        steps: context.steps.map((s, i) => ({ ...s, state: states[i] })),
        new_goal: goal,
      }),
    ].join("\n");
    this.db.write(
      "INSERT INTO group_impact_reviews(id,group_id,executor_id,context_hash,request_hash,state,prompt,deadline) VALUES(?,?,?,?,?,'active',?,?)",
      rid,
      id,
      primary,
      hash,
      key,
      prompt,
      this.host.now() + 45000,
    );
    this.tick();
    return this.read(id, rid);
  }
  read(id: string, rid: string) {
    const row = this.db.all<Review>(
      "SELECT * FROM group_impact_reviews WHERE group_id=? AND id=?",
      id,
      rid,
    )[0];
    if (!row) throw new GroupError("找不到分析记录", 404);
    const usable = this.valid(this.group(id), row.context_hash);
    return {
      id: rid,
      state: usable ? row.state : "fallback",
      calls: this.db.reviewCount(id),
      ...(usable && row.state === "ready" && row.result
        ? JSON.parse(row.result)
        : {}),
    };
  }
  active() {
    return this.db.all<{ group_id: string; executor_id: string }>(
      "SELECT group_id,executor_id FROM group_impact_reviews WHERE state='active'",
    );
  }
  tick() {
    for (const row of this.db.all<Review>(
      "SELECT * FROM group_impact_reviews WHERE state='active'",
    )) {
      if (this.busy.has(row.id)) continue;
      this.busy.add(row.id);
      void this.observe(row)
        .catch(() => {
          if (!this.host.closed() && this.host.now() >= row.deadline)
            this.finish(row);
        })
        .finally(() => this.busy.delete(row.id));
    }
  }
  private finish(row: Review, advice?: ReturnType<typeof parseAdvice>) {
    this.db.write(
      "UPDATE group_impact_reviews SET state=?,prompt=NULL,result=? WHERE id=?",
      advice ? "ready" : "fallback",
      advice ? JSON.stringify(advice) : null,
      row.id,
    );
  }
  private async observe(row: Review) {
    const chain = "impact-" + row.id;
    if (
      !row.run_id &&
      (this.host.now() >= row.deadline ||
        !this.valid(this.group(row.group_id), row.context_hash))
    )
      return this.finish(row);
    const run = row.run_id
      ? await this.host.inspect(row.run_id)
      : await this.host.start({
          chainId: chain,
          clientRequestId: chain,
          executorId: row.executor_id,
          task: row.prompt!,
        });
    if (this.host.closed()) return;
    if (
      !run.run_id ||
      run.chain_id !== chain ||
      (row.run_id && row.executor_id.startsWith("agent-source:") && (!row.actual_executor_id || !row.actual_installation_id)) ||
      !matchesRunSelection(row.executor_id, run, { executor: row.actual_executor_id, installation: row.actual_installation_id }) ||
      (row.run_id && run.run_id !== row.run_id)
    )
      return this.finish(row);
    if (!row.run_id)
      this.db.write(
        "UPDATE group_impact_reviews SET run_id=?,actual_executor_id=?,actual_installation_id=?,prompt=NULL WHERE id=?",
        run.run_id,
        run.executor_id,
        run.installation_id ?? null,
        row.id,
      );
    const g = this.group(row.group_id);
    const expired =
      this.host.now() >= row.deadline || !this.valid(g, row.context_hash);
    if (run.status === "completed") {
      if (
        !expired &&
        !run.summary &&
        (!run.result_kind || run.result_kind === "message")
      )
        return;
      return this.finish(
        row,
        !expired && (!run.result_kind || run.result_kind === "message")
          ? parseAdvice(
              run.summary || "",
              this.context(g).steps.map((s) => s.key),
            )
          : undefined,
      );
    }
    if (["failed", "cancelled"].includes(run.status)) return this.finish(row);
    if (
      expired ||
      run.questions?.length ||
      run.pending_calls?.length ||
      run.status === "waiting_human"
    ) {
      this.finish(row);
      await this.host.cancel(run.run_id);
    }
  }
}
