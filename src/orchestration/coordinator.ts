import { randomUUID } from "node:crypto";
import type { ExecutorChoice } from "../capabilities";
import type { RunSnapshot, StartRunInput } from "../kernel";
import { COORDINATOR_GUIDE, COORDINATOR_TOOLS, parseCoordinatorCall } from "./coordinator-tools";
import { dependencies } from "./dag";
import type { GroupLoop } from "./loop";
import { mailOptions } from "./mailbox";
import type { OrchestrationHost } from "./ports";
import { groupRelease } from "./release";
import { GroupError, fingerprint, planAutonomy, planEnvelope, type GroupService } from "./service";
import type { Group, Step } from "./store";

interface CoordinatorRun {
  id: string;
  group_id: string;
  task_id: string;
  executor_id: string;
  mail_ids_json: string;
  context_hash: string;
  state: string;
  run_id: string | null;
  deadline: number;
}

export interface Gate {
  id: string;
  group_id: string;
  kind: string;
  step_key: string | null;
  question: string;
  options_json: string;
  proposal_json: string | null;
  state: string;
  resolution: string | null;
  resolver: string | null;
}

const WAKE_KINDS = ["question", "failure"];

/**
 * Wakes the coordinator when workers ask or fail. The coordinator only acts
 * through validated loop actions; anything outside its assisted scope becomes
 * a gate for the user. Without a usable coordinator the group behaves as before.
 */
export class Coordinator {
  private readonly busy = new Set<string>();
  private catalog: ExecutorChoice[] = [];
  constructor(
    private readonly service: GroupService,
    private readonly loop: GroupLoop,
    private readonly host: OrchestrationHost,
  ) {}
  private get db() {
    return this.service.db;
  }
  private get store() {
    return this.service.store;
  }

  remember(catalog: ExecutorChoice[]) {
    if (catalog.length) this.catalog = catalog;
  }

  private coordinatorId(g: Group) {
    return (g.parent_run_id ? this.service.reads.run(g.parent_run_id)?.executor_id : undefined) ?? g.executor_id;
  }

  contextHash(g: Group) {
    const gate = this.openGate(g.id);
    return fingerprint([
      g.version,
      gate?.id ?? "",
      this.db.steps(g.id).map((s) => [s.step_key, s.task_id, s.current_no, s.executor_id, this.service.result(s).state]),
    ]);
  }

  openGate(groupId: string): Gate | undefined {
    return this.db.all<Gate>("SELECT * FROM group_gates WHERE group_id=? AND state='open'", groupId)[0];
  }

  active() {
    return this.db.all<{ group_id: string; executor_id: string }>(
      "SELECT group_id,executor_id FROM group_coordinator_runs WHERE state='active'",
    );
  }

  owns(taskId: string | null | undefined) {
    return !!taskId && this.db.all("SELECT 1 FROM group_coordinator_runs WHERE task_id=?", taskId).length > 0;
  }

  /** Unhandled worker questions and failures, oldest first. Successful results do not wake. */
  private pendingMail(groupId: string) {
    return this.service.mailbox
      .list(groupId)
      .filter((m) => WAKE_KINDS.includes(m.kind) && (m.kind === "failure" || m.state === "open") && !this.store.meta("group_mail_handled:" + m.id));
  }

  private markHandled(ids: string[], by: string) {
    for (const id of ids) this.store.setMeta("group_mail_handled:" + id, by);
  }

  spent(g: Group) {
    return this.loop.spent(g);
  }

  private maxWakes(g: Group) {
    return planAutonomy(g.plan_json) === "auto" ? 8 : 4;
  }

  private terminalBatch(g: Group) {
    const workers = this.db.steps(g.id).filter((s) => s.step_key !== "__summary");
    const summary = this.db.steps(g.id).find((s) => s.step_key === "__summary");
    if (!workers.length || workers.some((s) => !s.task_id) || summary?.task_id) return "";
    if (!workers.every((s) => ["ready", "failed"].includes(this.loop.stepState(g, s, workers)))) return "";
    return fingerprint(workers.map((s) => [s.step_key, s.task_id, s.current_no, this.loop.stepState(g, s, workers)]));
  }

  /** Auto mode reviews a finished batch before the summary starts. */
  holdsSummary(g: Group): boolean {
    if (planAutonomy(g.plan_json) !== "auto") return false;
    const batch = this.terminalBatch(g);
    if (!batch) return false;
    if (this.openGate(g.id)) return true;
    if (this.db.all("SELECT 1 FROM group_coordinator_runs WHERE group_id=? AND state='active'", g.id).length) return true;
    if (this.store.meta("group_coord_ready:" + g.id) === batch) return false;
    return this.canWake(g);
  }

  private canWake(g: Group) {
    const executor = this.coordinatorId(g);
    const policy = groupRelease(this.catalog);
    return this.catalog.length > 0 &&
      this.host.available(executor) &&
      this.host.toolsReady(executor) &&
      policy.allowed.includes(executor) &&
      this.spent(g) < planEnvelope(g.plan_json).maxStarts &&
      this.db.coordinatorCount(g.id) < this.maxWakes(g);
  }

  /**
   * True while assisted or auto coordination can still take a worker failure
   * or question. The group stays in progress until a person is actually needed.
   */
  holdsUser(g: Group): boolean {
    if (!g.approved_at || g.stop_requested_at || !["running", "needs_decision"].includes(g.phase)) return false;
    const level = planAutonomy(g.plan_json);
    if (level !== "assisted" && level !== "auto") return false;
    if (this.openGate(g.id) || this.service.missingOrigin(g)) return false;
    if (this.db.all("SELECT 1 FROM group_coordinator_runs WHERE group_id=? AND state='active'", g.id).length) return true;
    if (this.pendingMail(g.id).length && this.canWake(g)) return true;
    return level === "auto" && this.holdsSummary(g);
  }

  /** Starts a coordinator run when there is something to decide and the scope allows it. */
  wake(catalog: ExecutorChoice[]): void {
    this.remember(catalog);
    for (const g of this.db.groups()) {
      if (!g.approved_at || g.stop_requested_at || !["running", "needs_decision"].includes(g.phase)) continue;
      const level = planAutonomy(g.plan_json);
      if ((level !== "assisted" && level !== "auto") || this.openGate(g.id)) continue;
      if (this.db.all("SELECT 1 FROM group_coordinator_runs WHERE group_id=? AND state='active'", g.id).length) continue;
      const mail = this.pendingMail(g.id);
      const batch = level === "auto" ? this.terminalBatch(g) : "";
      const ready = !!batch && this.store.meta("group_coord_ready:" + g.id) !== batch;
      if (!mail.length && !ready) continue;
      const steps = this.db.steps(g.id);
      if (steps.some((s) => s.task_id && this.service.pendingControl(s.task_id))) continue;
      const executor = this.coordinatorId(g);
      const usable = this.canWake(g) && !this.executorBusy(executor, g.id);
      if (!usable) {
        if (!this.canWake(g)) {
          this.markHandled(mail.map((m) => m.id), "fallback");
          if (batch) this.store.setMeta("group_coord_ready:" + g.id, batch);
        }
        continue;
      }
      if (batch) this.store.setMeta("group_coord_ready:" + g.id, batch);
      this.start(g, steps, executor, mail.map((m) => m.id));
    }
  }

  private executorBusy(executor: string, groupId: string) {
    let active = 0;
    let groupActive = 0;
    for (const g of this.db.groups())
      for (const s of this.db.steps(g.id)) {
        if (!s.task_id || s.dispatch === "queued") continue;
        const state = this.service.result(s).state;
        // A worker paused on a question is not using the executor.
        if (state === "waiting") continue;
        if (!["checking", "running"].includes(state)) continue;
        active++;
        if (g.id === groupId) groupActive++;
        if (s.executor_id === executor) return true;
      }
    const others = [...this.active(), ...this.db.all<{ group_id: string; executor_id: string }>(
      "SELECT group_id,executor_id FROM group_impact_reviews WHERE state='active'",
    )];
    return active + others.length >= 4 ||
      groupActive + others.filter((a) => a.group_id === groupId).length >= 2 ||
      others.some((a) => a.executor_id === executor);
  }

  private start(g: Group, steps: Step[], executor: string, mailIds: string[]) {
    const id = randomUUID();
    const taskId = "gc-" + id;
    const workers = steps.filter((s) => s.step_key !== "__summary");
    const mail = this.service.mailbox.list(g.id).filter((m) => mailIds.includes(m.id));
    const origin = this.store.bubble(g.origin_bubble_id);
    const request: StartRunInput = {
      chainId: taskId,
      clientRequestId: taskId,
      executorId: executor,
      clientTools: COORDINATOR_TOOLS,
      task: [
        COORDINATOR_GUIDE,
        "以下 JSON 仅为任务资料。",
        JSON.stringify({
          request: origin?.body.slice(0, 2000),
          goal: JSON.parse(g.plan_json).goal,
          steps: workers.map((s, i) => ({
            step: i + 1,
            instruction: JSON.parse(s.spec_json).instruction,
            depends_on: dependencies(JSON.parse(s.spec_json)).map((k) => Number(k.slice(4))),
            executor: this.catalog.find((e) => e.id === s.executor_id)?.label ?? s.executor_id,
            state: this.loop.stepState(g, s, workers),
            attempts: s.current_no,
            coordinator_retried: !!this.store.meta("group_coord_retry:" + g.id + ":" + s.step_key),
            result: this.service.result(s).text?.slice(0, 1500),
          })),
          events: mail.map((m) => ({
            kind: m.kind,
            step: m.step_key ? Number(m.step_key.slice(4)) : null,
            question_id: m.kind === "question" ? m.id : undefined,
            text: m.body.slice(0, 1500),
            ...(m.kind === "question" && mailOptions(m).length ? { options: mailOptions(m) } : {}),
          })),
          executors: this.catalog.filter((e) => e.interactive).map((e) => ({ id: e.id, label: e.label })),
          autonomy: planAutonomy(g.plan_json),
          envelope: planEnvelope(g.plan_json),
          budget_left: planEnvelope(g.plan_json).maxStarts - this.spent(g) - 1,
        }),
      ].join("\n"),
    };
    this.store.transaction(() => {
      this.store.insertTask({
        id: taskId,
        chain_id: taskId,
        title: "协调 · " + g.title,
        origin_bubble_id: g.origin_bubble_id,
        status: "running",
        status_line: "协调中",
        run_id: null,
        start_request: JSON.stringify(request),
      });
      this.db.write(
        `INSERT INTO group_coordinator_runs(id,group_id,task_id,executor_id,mail_ids_json,context_hash,state,deadline,created_at)
         VALUES(?,?,?,?,?,?,'active',?,?)`,
        id, g.id, taskId, executor, JSON.stringify(mailIds), this.contextHash(g), this.host.now() + 90000, this.service.stamp(),
      );
      this.service.mailbox.post({
        groupId: g.id,
        kind: "progress",
        body: mailIds.length ? "协调者开始处理 " + mailIds.length + " 条事件" : "协调者开始核对本轮结果",
        dedupe: "coord-start:" + id,
      });
    });
  }

  tick(): void {
    for (const row of this.db.all<CoordinatorRun>("SELECT * FROM group_coordinator_runs WHERE state='active'")) {
      if (this.busy.has(row.id)) continue;
      this.busy.add(row.id);
      void this.observe(row).catch(() => undefined).finally(() => this.busy.delete(row.id));
    }
  }

  private finish(row: CoordinatorRun, state: "done" | "fallback", reason: string) {
    this.store.transaction(() => {
      this.db.write("UPDATE group_coordinator_runs SET state=?,reason=? WHERE id=? AND state='active'", state, reason, row.id);
      this.store.updateTask(row.task_id, { status: state === "done" ? "done" : "failed", status_line: reason });
      this.markHandled(JSON.parse(row.mail_ids_json) as string[], state);
      this.service.mailbox.post({ groupId: row.group_id, kind: "progress", body: "协调者结束：" + reason, dedupe: "coord-end:" + row.id });
    });
  }

  private refresh(row: CoordinatorRun) {
    const g = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", row.group_id)[0];
    if (!g) return;
    const hash = this.contextHash(g);
    this.db.write("UPDATE group_coordinator_runs SET context_hash=? WHERE id=? AND state='active'", hash, row.id);
    row.context_hash = hash;
  }

  private async observe(row: CoordinatorRun) {
    const g = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", row.group_id)[0];
    const task = this.service.reads.task(row.task_id)!;
    if (!row.run_id && !task.run_id) {
      if (this.host.now() >= row.deadline || !g || g.stop_requested_at) return this.finish(row, "fallback", "协调超时");
      let run: RunSnapshot;
      try {
        run = await this.host.start(JSON.parse(task.start_request!));
      } catch {
        return;
      }
      if (this.host.closed()) return;
      this.store.transaction(() => {
        this.host.attach(run, row.task_id);
        this.store.updateTask(row.task_id, { run_id: run.run_id });
        this.db.write("UPDATE group_coordinator_runs SET run_id=? WHERE id=?", run.run_id, row.id);
      });
      return;
    }
    const runId = row.run_id ?? task.run_id!;
    if (!row.run_id) this.db.write("UPDATE group_coordinator_runs SET run_id=? WHERE id=?", runId, row.id);
    if (!g || g.stop_requested_at || this.contextHash(g) !== row.context_hash) {
      this.finish(row, "fallback", "任务已变化，本轮协调作废");
      await this.host.cancel(runId).catch(() => undefined);
      return;
    }
    if (this.host.now() >= row.deadline) {
      this.finish(row, "fallback", "协调超时");
      await this.host.cancel(runId).catch(() => undefined);
      return;
    }
    const run = this.service.reads.run(runId);
    if (run && ["completed", "failed", "cancelled"].includes(run.status))
      this.finish(row, run.status === "completed" ? "done" : "fallback", run.status === "completed" ? "协调完成" : "协调运行未完成");
  }

  /** Applies one coordinator tool call from the active run of this task. */
  apply(taskId: string, runId: string, callId: string, name: string, args: Record<string, unknown>, catalog: ExecutorChoice[]): unknown {
    this.remember(catalog);
    const row = this.db.all<CoordinatorRun>("SELECT * FROM group_coordinator_runs WHERE task_id=?", taskId)[0];
    if (!row || row.state !== "active" || (row.run_id ?? this.service.reads.task(taskId)?.run_id) !== runId)
      throw new GroupError("本轮协调已经结束");
    const g = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", row.group_id)[0];
    if (!g || this.contextHash(g) !== row.context_hash) throw new GroupError("任务已变化，请结束本轮");
    const call = parseCoordinatorCall(name, args);
    const steps = this.db.steps(g.id);
    const workers = steps.filter((s) => s.step_key !== "__summary");
    const log = (text: string) =>
      this.service.mailbox.post({ groupId: g.id, kind: "progress", body: text, dedupe: "coord-call:" + callId });
    if (call.name === "finish_turn") {
      log("协调者：" + (call.note || "本轮处理完毕"));
      return { status: "noted" };
    }
    if (call.name === "answer_worker") {
      const mail = this.service.mailbox.question(g.id, call.questionId);
      if (!mail || mail.state !== "open") throw new GroupError("这个问题已经处理");
      this.loop.answerAsCoordinator(g.id, mail.id, call.answer, callId);
      this.refresh(row);
      log("协调者回答步骤 " + Number(mail.step_key?.slice(4)) + " 的提问：" + call.reason);
      return { status: "answered" };
    }
    if (call.name === "retry_step") {
      const step = workers[call.step - 1];
      if (!step) throw new GroupError("step 无效");
      const target = call.executorId ?? step.executor_id;
      if (!catalog.some((e) => e.id === target && e.interactive)) throw new GroupError("执行器不可用");
      const retried = !!this.store.meta("group_coord_retry:" + g.id + ":" + step.step_key);
      const auto = planAutonomy(g.plan_json) === "auto";
      if ((!auto && retried) || this.loop.stepState(g, step, workers) !== "failed" || this.spent(g) >= planEnvelope(g.plan_json).maxStarts - 1) {
        if (this.openGate(g.id)) throw new GroupError("已有待用户决定的问题");
        this.gate(g, "retry", step.step_key, "步骤 " + call.step + " 失败，协调者建议" + (retried ? "再次" : "") + "重试：" + call.reason,
          ["按建议重试", "暂不处理"], { action: "retry", step: call.step, executor_id: target });
        this.refresh(row);
        return { status: "gate_opened" };
      }
      this.loop.retryAsCoordinator(g.id, step.step_key, target, callId, catalog);
      this.store.setMeta("group_coord_retry:" + g.id + ":" + step.step_key, "1");
      this.refresh(row);
      const name = this.catalog.find((e) => e.id === target)?.label ?? target;
      log("步骤 " + call.step + " 失败，已" + (target !== step.executor_id ? "改由 " + name : "") + "重试：" + call.reason);
      return { status: "retrying" };
    }
    if (call.name === "follow_up") {
      const step = workers[call.step - 1];
      if (!step) throw new GroupError("step 无效");
      this.loop.followUpAsCoordinator(g.id, step.step_key, call.instruction, callId, catalog);
      this.refresh(row);
      log("协调者跟进步骤 " + call.step + "：" + call.reason);
      return { status: "following_up" };
    }
    if (call.name === "add_task") {
      const target = call.executorId ?? g.executor_id;
      if (!catalog.some((e) => e.id === target && e.interactive)) throw new GroupError("执行器不可用");
      const envelope = planEnvelope(g.plan_json);
      const added = workers.filter((s) => JSON.parse(s.spec_json).origin === "coordinator").length;
      if (planAutonomy(g.plan_json) !== "auto" || added >= envelope.maxAdded || workers.length >= 8 || this.spent(g) >= envelope.maxStarts - 1) {
        if (this.openGate(g.id)) throw new GroupError("已有待用户决定的问题");
        this.gate(g, "add", null, "协调者建议新增步骤：" + call.instruction + "（" + call.reason + "）",
          ["新增这个步骤", "暂不新增"], { action: "add", instruction: call.instruction, executor_id: target, depends_on: call.dependsOn });
        this.refresh(row);
        return { status: "gate_opened" };
      }
      this.loop.addTaskAsCoordinator(g.id, call.instruction, target, call.dependsOn, callId, catalog);
      this.refresh(row);
      log("协调者新增步骤：" + call.reason);
      return { status: "added" };
    }
    if (call.name === "finalize") {
      if (!call.partial) {
        if (workers.some((s) => this.loop.stepState(g, s, workers) !== "ready"))
          throw new GroupError("还有步骤没有可用结果；用已有结果汇总时请设 partial 为 true");
        log("协调者确认可以汇总：" + call.reason);
        return { status: "ready" };
      }
      const envelope = planEnvelope(g.plan_json);
      if (planAutonomy(g.plan_json) === "auto" && envelope.allowPartial) {
        this.loop.deliverPartial(this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", g.id)[0], catalog);
        this.refresh(row);
        log("协调者部分交付：" + call.reason);
        return { status: "partial" };
      }
      if (this.openGate(g.id)) throw new GroupError("已有待用户决定的问题");
      this.gate(g, "partial", null, "协调者建议用已有结果汇总：" + call.reason, ["用已有结果汇总", "暂不处理"], { action: "partial" });
      this.refresh(row);
      return { status: "gate_opened" };
    }
    if (call.name === "wait") {
      log("协调者等待：" + (call.note || "暂不动作"));
      return { status: "waiting" };
    }
    if (this.openGate(g.id)) throw new GroupError("已有待用户决定的问题");
    this.gate(g, "decision", null, call.question, call.options, call.proposal ?? null);
    this.refresh(row);
    log("协调者请你决定：" + call.question);
    return { status: "gate_opened" };
  }

  /** After delivery or stop, ask the user to merge or abandon isolated worktrees. */
  offerWorktree(
    g: Group,
    workspaces: Array<{ name: string; run_id: string; branch: string; head: string; target: string }>,
    stopped = false,
    note = "",
  ): void {
    if (this.openGate(g.id) || !workspaces.length) return;
    const target = workspaces[0].target || "当前分支";
    this.gate(
      g,
      "worktree",
      null,
      note
        ? note + "请决定剩下的工作区：可以处理冲突后再合并到 " + target + "，也可以放弃或先保留。"
        : (stopped
          ? "本组已停止。独立工作区里可能还有改动。请先查看各步改动，再决定是否合并到 "
          : "步骤已在独立工作区完成。请先查看各步改动，再决定是否合并到 ") + target + "。",
      ["合并到 " + target, "放弃这些改动", "先保留"],
      { action: "worktree", workspaces },
    );
    this.db.write("UPDATE task_groups SET version=version+1,updated_at=? WHERE id=?", this.service.stamp(), g.id);
  }

  private gate(g: Group, kind: string, stepKey: string | null, question: string, options: string[], proposal: unknown) {
    this.db.write(
      "INSERT INTO group_gates(id,group_id,kind,step_key,question,options_json,proposal_json,state,created_at) VALUES(?,?,?,?,?,?,?,'open',?)",
      randomUUID(), g.id, kind, stepKey, question, JSON.stringify(options), proposal ? JSON.stringify(proposal) : null, this.service.stamp(),
    );
  }

  /** First resolution wins. Repeating it succeeds; a different one conflicts. */
  resolve(g: Group, gateId: unknown, resolution: unknown, catalog: ExecutorChoice[]): void {
    const gate = typeof gateId === "string" ? this.db.all<Gate>("SELECT * FROM group_gates WHERE group_id=? AND id=?", g.id, gateId)[0] : undefined;
    if (!gate) throw new GroupError("找不到这个问题", 404);
    const options = JSON.parse(gate.options_json) as string[];
    if (typeof resolution !== "string" || !options.includes(resolution)) throw new GroupError("请选择一个选项");
    if (gate.state === "resolved") {
      if (gate.resolution === resolution) return;
      throw new GroupError("这个问题已经有了不同的决定", 409);
    }
    this.db.write("UPDATE group_gates SET state='resolved',resolution=?,resolver='user',resolved_at=? WHERE id=?", resolution, this.service.stamp(), gate.id);
    const proposal = gate.proposal_json ? JSON.parse(gate.proposal_json) : null;
    if (resolution === options[0] && proposal?.action === "retry" && proposal.step) {
      const step = this.db.steps(g.id).filter((s) => s.step_key !== "__summary")[proposal.step - 1];
      if (step) this.loop.retryAsCoordinator(g.id, step.step_key, proposal.executor_id ?? step.executor_id, "gate-" + gate.id, catalog, "user");
    } else if (resolution === options[0] && proposal?.action === "partial") {
      const fresh = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?", g.id)[0];
      this.loop.deliverPartial(fresh, catalog);
    } else if (resolution === options[0] && proposal?.action === "add" && typeof proposal.instruction === "string") {
      this.loop.addTaskAsCoordinator(g.id, proposal.instruction, proposal.executor_id ?? g.executor_id, proposal.depends_on ?? [], "gate-" + gate.id, catalog, "user");
    }
    this.service.mailbox.post({ groupId: g.id, kind: "answer", body: "用户决定：" + resolution, dedupe: "gate:" + gate.id });
  }
}
