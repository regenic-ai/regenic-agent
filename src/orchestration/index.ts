import type { ExecutorChoice } from "../capabilities";
import type { ClientToolDefinition } from "../client-tools";
import type { AgentStore, BubbleRecord, RunRecord } from "../store";
import type { RunSnapshot } from "../kernel";
import { matchesRunSelection } from "../run-identity";
import { GroupLoop } from "./loop";
import { PLAN_TOOL, plannerCatalog, plannerGuide, routePlan } from "./planner";
import type { AnswerPort, OrchestrationHost, OutboxPort, RunOwner, RunReadModel, ToolOwner, ToolTurn } from "./ports";
import { groupDiagnostics, groupRelease } from "./release";
import { GroupError, GroupService, fingerprint, type Input } from "./service";
import { GroupStore } from "./store";
import { parseNote, parseProposal, parseQuestion, parseReport, WORKER_TOOL_NAMES } from "./worker-tools";
import { COORDINATOR_TOOL_NAMES } from "./coordinator-tools";

/** A worker tool call, bound by the core to the run and task that made it. */
export interface WorkerCall {
  runId: string;
  taskId: string | null;
  callId: string;
}

export { GroupError } from "./service";
export { groupDialog, groupScript } from "./page";
export type { AnswerPort, OrchestrationHost, OutboxPort, RunOwner, ToolOwner, ToolTurn } from "./ports";

/** The only entry point the core uses. Group tables and rules stay behind it. */
export class Orchestration implements ToolOwner, RunOwner {
  readonly denied = "只有已授权的前台对话可提交协作计划";
  private readonly db: GroupStore;
  private readonly service: GroupService;
  private readonly loop: GroupLoop;

  constructor(
    private readonly store: AgentStore,
    host: OrchestrationHost,
    answers: AnswerPort,
    stamp: () => string,
    clock: () => Date,
    reads: RunReadModel,
    outbox: OutboxPort | null = null,
  ) {
    this.db = store.extend((db) => new GroupStore(db));
    this.service = new GroupService(store, this.db, answers, stamp, clock, reads, outbox);
    this.loop = new GroupLoop(this.service, host);
  }

  owns(taskId: string | null | undefined): boolean {
    return this.db.owns(taskId);
  }

  acceptsSnapshot(run: RunRecord, snapshot: RunSnapshot): boolean {
    if (!run.task_id) return true;
    const row = this.db.all<{ executor_id: string; actual_executor_id: string | null; actual_installation_id: string | null }>(
      "SELECT executor_id,actual_executor_id,actual_installation_id FROM group_attempts WHERE task_id=?", run.task_id,
    )[0];
    if (!row || !row.executor_id.startsWith("agent-source:")) return true;
    return !!row.actual_executor_id && !!row.actual_installation_id && snapshot.run_id === run.run_id &&
      snapshot.chain_id === run.chain_id && matchesRunSelection(row.executor_id, snapshot,
        { executor: row.actual_executor_id, installation: row.actual_installation_id });
  }

  tick(executors: ExecutorChoice[] = []): void {
    this.loop.tick(executors);
  }

  async refreshAddresses(force = false): Promise<void> {
    await this.service.refreshAddresses(force);
  }

  hasActiveWork(conversationId: string): boolean {
    return this.db.all(
      "SELECT 1 FROM task_groups WHERE conversation_id=? AND phase NOT IN ('delivered','partial','stopped')",
      conversationId,
    ).length > 0;
  }

  /** A front run that already proposed a plan may not also start a detached task. */
  plannedIn(runId: string): boolean {
    return this.db.all("SELECT 1 FROM task_groups WHERE parent_run_id=?", runId).length > 0;
  }

  /** Rollout mode and executor allow-list from the process environment. */
  policy(executors: ExecutorChoice[]) {
    return groupRelease(executors);
  }

  /** Planner choices for a front turn. Empty when this executor may not propose plans. */
  planners(executors: ExecutorChoice[], primary: string) {
    const policy = groupRelease(executors);
    return policy.mode === "auto" && policy.allowed.includes(primary)
      ? plannerCatalog(executors.filter((e) => policy.allowed.includes(e.id)), primary)
      : [];
  }

  planningGuide(choices: ReturnType<Orchestration["planners"]>): string {
    return plannerGuide(choices);
  }

  frontTools(choices: ReturnType<Orchestration["planners"]>): ClientToolDefinition[] {
    return choices.length ? [PLAN_TOOL] : [];
  }

  /** Freeze the planner choices offered to this message so a replayed call is judged against them. */
  recordPlanners(bubbleId: string, choices: ReturnType<Orchestration["planners"]>): void {
    this.store.setMeta(`planning:${bubbleId}`, JSON.stringify(choices.map((c) => c.id)));
  }

  handles(name: string): boolean {
    return name === PLAN_TOOL.name;
  }

  handlesWorker(name: string): boolean {
    return WORKER_TOOL_NAMES.has(name);
  }

  handlesCoordinator(name: string): boolean {
    return COORDINATOR_TOOL_NAMES.has(name);
  }

  ownsCoordinator(taskId: string | null | undefined): boolean {
    return this.loop.coordinator.owns(taskId);
  }

  applyCoordinator(call: WorkerCall, name: string, args: Record<string, unknown>, executors: ExecutorChoice[]): unknown {
    if (!call.taskId) throw new GroupError("本轮协调已经结束");
    return this.loop.coordinator.apply(call.taskId, call.runId, call.callId, name, args, executors);
  }

  /**
   * Applies a worker tool to the current attempt of its step. Returns
   * undefined while a question waits for an answer. Throws GroupError for
   * calls from a superseded attempt or with invalid arguments.
   */
  applyWorker(call: WorkerCall, name: string, args: Record<string, unknown>): unknown {
    const attempt = call.taskId
      ? this.db.all<{ group_id: string; step_key: string; attempt_no: number }>(
        "SELECT group_id,step_key,attempt_no FROM group_attempts WHERE task_id=?", call.taskId)[0]
      : undefined;
    const task = call.taskId ? this.service.reads.task(call.taskId) : undefined;
    const step = attempt
      ? this.db.all<{ current_no: number }>("SELECT current_no FROM group_steps WHERE group_id=? AND step_key=?", attempt.group_id, attempt.step_key)[0]
      : undefined;
    if (!attempt || !task || task.run_id !== call.runId || step?.current_no !== attempt.attempt_no)
      throw new GroupError("这次尝试已经结束，结果不再采用");
    const group = this.db.all<{ phase: string; stop_requested_at: string | null }>(
      "SELECT phase,stop_requested_at FROM task_groups WHERE id=?", attempt.group_id)[0];
    if (!group || group.stop_requested_at || ["stopping", "stopped"].includes(group.phase))
      throw new GroupError("协作任务已停止");
    const where = { groupId: attempt.group_id, taskId: call.taskId, stepKey: attempt.step_key, callId: call.callId };
    if (name === "report_result") {
      const report = parseReport(args);
      const saved = this.service.report(call.taskId!);
      if (saved) {
        if (saved.outcome === report.outcome && saved.summary === report.summary && JSON.stringify(saved.artifacts ?? null) === JSON.stringify(report.artifacts ?? null))
          return { status: "recorded" };
        throw new GroupError("本步已经提交过结果，只能提交一次");
      }
      this.store.setMeta("group_report:" + call.taskId, JSON.stringify(report));
      this.service.mailbox.post({ ...where, kind: report.outcome === "failed" ? "failure" : "result", body: report.summary.slice(0, 5000), dedupe: "report:" + call.taskId });
      return { status: "recorded" };
    }
    if (name === "propose_message") {
      const proposal = parseProposal(args);
      const saved = this.service.publisher.propose({
        flowId: attempt.group_id,
        from: "step:" + attempt.step_key,
        address: proposal.address,
        body: proposal.body,
        payload: proposal.payload,
        dedupe: "propose:" + call.callId,
        taskId: call.taskId,
        callId: call.callId,
      });
      return { status: "proposed", id: saved.id, state: saved.state };
    }
    if (name === "note_progress") {
      const note = parseNote(args);
      this.store.updateTask(call.taskId!, { status_line: note.slice(0, 120) });
      this.service.mailbox.post({ ...where, kind: "progress", body: note, dedupe: "progress:" + call.callId });
      return { status: "noted" };
    }
    const asked = parseQuestion(args);
    if (this.service.report(call.taskId!)) throw new GroupError("本步已经提交结果");
    const open = this.service.mailbox.openQuestion(call.taskId!);
    // The same pending call is observed again until it is answered.
    if (open?.call_id === call.callId) return undefined;
    if (open) throw new GroupError("上一个问题还没有回答");
    this.service.mailbox.post({
      ...where,
      kind: "question",
      body: asked.question,
      options: asked.options,
      dedupe: "question:" + call.callId,
      state: "open",
    });
    this.store.updateTask(call.taskId!, { status_line: "等你回答" });
    return undefined;
  }

  /** Saved answers for questions whose worker call is still pending. */
  answeredCalls(): { callId: string; runId: string }[] {
    return this.service.mailbox.answered()
      .filter((row) => !!row.call_id && !!this.store.meta("call:" + row.call_id))
      .flatMap((row) => {
        const runId = row.task_id ? this.service.reads.task(row.task_id)?.run_id : null;
        return runId && row.call_id ? [{ callId: row.call_id, runId }] : [];
      });
  }

  /** The worker call was settled, so its question can no longer be answered. */
  settleCall(callId: string): void {
    this.service.mailbox.settleCall(callId);
  }

  apply(turn: ToolTurn, _name: string, args: Record<string, unknown>): unknown {
    const ids: string[] = JSON.parse(this.store.meta("planning:" + turn.origin.id) || "[]");
    const plan = routePlan(args, ids, turn.run.executor_id);
    const groupId = this.service.create(
      {
        ...plan,
        conversation_id: turn.origin.conversation_id,
        client_request_id: "plan-" + fingerprint([turn.run.run_id, turn.callId]),
      },
      turn.executors,
      turn.origin,
      turn.run.run_id,
    );
    return { group_id: groupId, state: "awaiting_approval", step_count: plan.steps.length };
  }

  rejection(error: unknown): string | undefined {
    return error instanceof GroupError ? error.message : undefined;
  }

  views(executors: ExecutorChoice[]) {
    return this.service.views(executors);
  }

  async create(body: Input, executors: ExecutorChoice[], origin: BubbleRecord): Promise<string> {
    await this.service.refreshAddresses(true);
    const id = this.service.create(body, executors, origin);
    this.loop.tick(executors);
    return id;
  }

  detail(id: string, executors: ExecutorChoice[], request?: unknown) {
    const group = this.service.views(executors).find((g) => g.id === id);
    if (!group) throw new GroupError("找不到任务", 404);
    const op = typeof request === "string"
      ? this.db.all<{ operation_id: string }>(
        "SELECT operation_id FROM group_actions WHERE group_id=? AND client_request_id=?", id, request)[0]
      : undefined;
    const steps = group.steps.filter((s) => s.key !== "__summary");
    return { group, ready: steps.filter((s) => s.state === "ready").length, total: steps.length, ...op };
  }

  action(id: string, body: Input, executors: ExecutorChoice[]): void {
    this.loop.action(id, body, executors);
  }

  async flush(): Promise<void> {
    await this.service.refreshAddresses();
    await this.service.publisher.flush();
  }

  /** Check membership again at consent. An acknowledged request replays even if an executor went offline. */
  async submit(id: string, body: Input, executors: ExecutorChoice[], catalog: () => Promise<ExecutorChoice[]>) {
    if (typeof body.client_request_id === "string" && this.db.all(
      "SELECT 1 FROM group_actions WHERE group_id=? AND client_request_id=?", id, body.client_request_id,
    ).length) {
      this.action(id, body, executors);
      if (body.action === "resolve_gate") await this.loop.settleWorktrees(id);
      if (body.action === "approve" || body.action === "redeliver" || String(body.action).includes("outbound")) await this.flush();
      return;
    }
    await this.service.refreshAddresses(true);
    if (["exclude", "stop_step", "revise_goal", "steer", "reroute", "follow_up", "resolve_gate", "review_worktree"].includes(body.action as string) ||
      (body.action === "approve" && this.db.all(
        "SELECT 1 FROM task_groups WHERE id=? AND phase='awaiting_approval'", id,
      ).length)) {
      this.action(id, body, await catalog());
    } else {
      this.action(id, body, executors);
    }
    if (body.action === "resolve_gate") await this.loop.settleWorktrees(id);
    if (body.action === "approve" || body.action === "redeliver" || String(body.action).includes("outbound")) await this.flush();
  }

  diff(id: string, step: string, cursor?: number) {
    return this.loop.diff(id, step, cursor);
  }

  async reviewImpact(id: string, body: Input, catalog: () => Promise<ExecutorChoice[]>) {
    return this.loop.reviews.request(id, body, await catalog());
  }

  readImpact(id: string, reviewId: string) {
    return this.loop.reviews.read(id, reviewId);
  }

  diagnostics() {
    return groupDiagnostics(this.db, this.service.reads);
  }
}
