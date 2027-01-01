import { groupRelease } from "./release";
import { createHash, randomUUID } from "node:crypto";
import type { AgentStore, BubbleRecord } from "../store";
import type { ExecutorChoice } from "../capabilities";
import type { Group, GroupStore, Step } from "./store";
import { attemptStatus, classifyResult, type Result } from "./policy";
import { addressKind, needsConfirm, readWritableAddresses, usesFlow } from "./flow";
import type { AnswerPort, OutboxPort, RunReadModel, WritableAddress } from "./ports";
import { normalizeDependencies } from "./dag";
import { questionItems } from "../questions";
import { activityStream } from "./activity";
import { GateBook } from "./gates";
import { Inbox, MessageLog } from "./message-log";
import { Mailbox, mailOptions } from "./mailbox";
import { conversationDelivery, Publisher } from "./publisher";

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

export type Autonomy = "manual" | "assisted" | "auto";

export function planAutonomy(planJson: string): Autonomy {
  const value = JSON.parse(planJson).autonomy;
  return value === "assisted" || value === "auto" ? value : "manual";
}

export function chosenAutonomy(value: unknown, fallback: Autonomy): Autonomy {
  if (value === undefined) return fallback;
  if (value === "manual" || value === "assisted" || value === "auto") return value;
  throw new GroupError("自主级别无效");
}

export function planEnvelope(planJson: string) {
  const plan = JSON.parse(planJson) as { autonomy?: string; max_starts?: unknown; max_added?: unknown; allow_partial?: unknown };
  const autonomy = planAutonomy(planJson);
  const starts = Number.isInteger(plan.max_starts) ? Number(plan.max_starts) : autonomy === "auto" ? 16 : 8;
  const added = Number.isInteger(plan.max_added) ? Number(plan.max_added) : autonomy === "auto" ? 2 : 0;
  return {
    autonomy,
    maxStarts: Math.min(24, Math.max(8, starts)),
    maxAdded: Math.min(4, Math.max(0, added)),
    allowPartial: plan.allow_partial === true,
  };
}

export function chosenSerialize(value: unknown, fallback = false) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new GroupError("依次执行选项无效");
  return value;
}

export function serializeSteps<T extends { depends_on?: number[] }>(steps: T[]): T[] {
  return steps.map((step, index) => {
    if (index === 0) return step;
    const depends_on = [...new Set([...(step.depends_on ?? []), index])].sort((a, b) => a - b);
    return { ...step, depends_on };
  });
}

export function fullySerial(steps: { depends_on?: number[] }[]) {
  return steps.every((step, index) => index === 0 || (step.depends_on ?? []).includes(index));
}

export function chosenEnvelope(body: Input, autonomy: Autonomy, stored?: string) {
  const prior = stored ? planEnvelope(stored) : planEnvelope(JSON.stringify({ autonomy }));
  const starts = body.max_starts === undefined ? (autonomy === "auto" ? Math.max(prior.maxStarts, 16) : prior.maxStarts) : body.max_starts;
  const added = body.max_added === undefined ? (autonomy === "auto" ? Math.max(prior.maxAdded, 2) : prior.maxAdded) : body.max_added;
  if (!Number.isInteger(starts) || (starts as number) < 8 || (starts as number) > 24) throw new GroupError("启动上限需要在 8 到 24 之间");
  if (!Number.isInteger(added) || (added as number) < 0 || (added as number) > 4) throw new GroupError("新增步骤上限需要在 0 到 4 之间");
  const partial = body.allow_partial === undefined ? prior.allowPartial : body.allow_partial === true;
  if (body.allow_partial !== undefined && typeof body.allow_partial !== "boolean") throw new GroupError("部分交付授权无效");
  return { max_starts: starts as number, max_added: added as number, allow_partial: partial };
}

export class GroupService {
  constructor(
    readonly store: AgentStore,
    readonly db: GroupStore,
    readonly answers: AnswerPort,
    readonly stamp: () => string,
    readonly clock: () => Date,
    readonly reads: RunReadModel,
    readonly outbox: OutboxPort | null = null,
  ) {
    this.log = new MessageLog(db, stamp);
    this.inbox = new Inbox(this.log);
    const meta = (key: string) => store.meta(key);
    this.mailbox = new Mailbox(db, stamp, this.log, this.inbox, meta);
    this.gates = new GateBook(db, this.log, this.inbox, stamp, meta);
    this.publisher = new Publisher(
      this.log,
      this.inbox,
      answers,
      conversationDelivery(answers, (id) => !!store.conversation(id), (id) => store.bubble(id)),
      (id) => usesFlow(meta, id),
      (id) => db.all<{ conversation_id: string }>("SELECT conversation_id FROM task_groups WHERE id=?", id)[0]?.conversation_id ?? null,
      (id) => !!store.bubble(id),
      outbox,
      () => this.addresses,
      (flowId, address, origin) => {
        if (!needsConfirm(address, origin)) return false;
        const plan = db.all<{ plan_json: string }>("SELECT plan_json FROM task_groups WHERE id=?", flowId)[0];
        const open = plan ? JSON.parse(plan.plan_json).open_to : null;
        return !(Array.isArray(open) && open.includes(address));
      },
    );
    this.loadAddresses();
  }

  addresses: WritableAddress[] = [];
  private addressesAt = 0;

  async refreshAddresses(force = false): Promise<void> {
    if (!this.outbox) {
      this.addresses = [];
      return;
    }
    if (!force && this.addresses.length && this.clock().getTime() - this.addressesAt < 15000) return;
    try {
      const listed = readWritableAddresses(await this.outbox.list());
      if (!listed) return;
      this.addresses = listed;
      this.addressesAt = this.clock().getTime();
      this.store.setMeta("writable_addresses", JSON.stringify(this.addresses));
    } catch {
      // Keep the last directory so a brief kernel failure does not hide labels or block approval.
    }
  }

  private loadAddresses(): void {
    try {
      this.addresses = readWritableAddresses(JSON.parse(this.store.meta("writable_addresses") || "[]")) ?? [];
    } catch {
      this.addresses = [];
    }
  }

  deliverTo(group: { conversation_id: string; plan_json: string }): string {
    const chosen = JSON.parse(group.plan_json).deliver_to;
    return typeof chosen === "string" && chosen ? chosen : "conversation:" + group.conversation_id;
  }

  readonly log: MessageLog;
  readonly inbox: Inbox;
  readonly mailbox: Mailbox;
  readonly gates: GateBook;
  readonly publisher: Publisher;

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
    const deps = normalizeDependencies(body.steps.map((s) => ({ depends_on: s?.depends_on })));
    const steps = body.steps.map((s, i) => ({
      key: "step" + (i + 1),
      instruction: field(s?.instruction, 2000),
      executor_id: executor(s?.executor_id),
      ...(deps[i].length ? { depends_on: deps[i].map((k) => Number(k.slice(4))) } : {}),
    }));
    return { goal, summary, steps };
  }

  approve(group: Group, edits: unknown, catalog: ExecutorChoice[], autonomy?: unknown, scope: Input = {}) {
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
    const validated = this.validate(draft as Input, catalog);
    const serialize = chosenSerialize(scope.serialize ?? (draft as Input).serialize, JSON.parse(group.plan_json).serialize === true);
    const steps = serialize ? serializeSteps(validated.steps) : validated.steps;
    const { goal, summary } = validated;
    const stored = JSON.parse(group.plan_json).autonomy;
    const level = chosenAutonomy(autonomy ?? (draft as Input).autonomy, stored === "assisted" || stored === "auto" ? stored : "manual");
    const envelope = chosenEnvelope({
      max_starts: scope.max_starts ?? (edits === undefined ? undefined : (draft as Input).max_starts),
      max_added: scope.max_added ?? (edits === undefined ? undefined : (draft as Input).max_added),
      allow_partial: scope.allow_partial ?? (edits === undefined ? undefined : (draft as Input).allow_partial),
    }, level, group.plan_json);
    this.db.write("DELETE FROM group_steps WHERE group_id=?", group.id);
    this.saveSteps(group.id, steps, summary);
    const deliverTo = this.chosenDelivery(group.conversation_id, scope.deliver_to);
    const openTo = scope.open_delivery === true && addressKind(deliverTo) === "thread" ? [deliverTo] : [];
    this.db.write(
      "UPDATE task_groups SET title=?, plan_json=?,executor_id=?,budget_json=?,approved_at=? WHERE id=?",
      goal.slice(0, 80),
      JSON.stringify({ goal, steps, require_sources: (draft as Input).require_sources === true, autonomy: level, serialize, deliver_to: deliverTo, open_to: openTo, ...envelope }),
      summary,
      JSON.stringify({ maxStarts: envelope.max_starts }),
      this.stamp(),
      group.id,
    );
  }

  chosenDelivery(conversationId: string, value: unknown): string {
    if (value === undefined || value === null || value === "") return "conversation:" + conversationId;
    if (typeof value !== "string") throw new GroupError("交付地址无效");
    const address = value.trim();
    if (address === "conversation:" + conversationId) return address;
    if (addressKind(address) !== "thread") throw new GroupError("交付地址无效");
    const id = address.slice("thread:".length);
    if (!this.addresses.some((row) => row.id === id)) throw new GroupError("这个地址现在不能发送");
    return address;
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
    const validated = this.validate(body, catalog);
    const serialize = chosenSerialize(body.serialize);
    const steps = serialize ? serializeSteps(validated.steps) : validated.steps;
    const { goal, summary } = validated;
    const level = chosenAutonomy(body.autonomy, "assisted");
    const envelope = chosenEnvelope(body, level);
    if (parentRun && this.db.all("SELECT 1 FROM task_groups WHERE parent_run_id=?", parentRun).length)
      throw new GroupError("本轮已有协作计划，请勿重复提交");
    const id = randomUUID(),
      at = this.stamp();
    this.store.transaction(() => {
      if (!parentRun)
        this.answers.origin({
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
        JSON.stringify({ goal, steps, require_sources: body.require_sources === true, autonomy: level, serialize, ...envelope }),
        JSON.stringify({ manual: !parentRun }),
        JSON.stringify({ maxStarts: envelope.max_starts }),
        summary,
        parentRun ? "awaiting_approval" : "running",
        parentRun ? null : at,
        at,
        at,
        parentRun ?? null,
      );
      this.saveSteps(id, steps, summary);
      this.store.setMeta("flow_log:" + id, "1");
    });
    return id;
  }

  private saveSteps(
    id: string,
    steps: { key: string; instruction: string; executor_id: string; depends_on?: number[] }[],
    summary: string,
  ) {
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

  /** Latest structured report from the current attempt, if the worker used report_result. */
  report(taskId: string): { outcome: string; summary: string; artifacts?: { branch?: string; files?: string[] } } | undefined {
    const raw = this.store.meta("group_report:" + taskId);
    return raw ? JSON.parse(raw) : undefined;
  }

  result(step: Step): Result {
    if(step.excluded_reason)return {state:"failed"};
    if (!step.task_id) return { state: "queued" };
    if (this.mailbox.openQuestion(step.task_id)) return { state: "waiting" };
    const task = this.reads.task(step.task_id);
    if (!task || task.status === "failed") return { state: "failed" };
    if (task.status === "stopped") return { state: "stopped" };
    const run = task.run_id && this.reads.run(task.run_id);
    if (!run) return { state: step.dispatch === "queued" ? "queued" : "checking" };
    if (step.executor_id.startsWith("agent-source:") && (!step.actual_executor_id || run.executor_id !== step.actual_executor_id))
      return { state: "failed" };
    const waiting = this.reads.waiting(run.run_id);
    const report = this.report(step.task_id);
    if (report && run.applied && ["completed", "failed", "cancelled"].includes(run.status)) {
      if (report.outcome === "failed" || run.status !== "completed") return { state: "failed", text: report.summary };
      const inferred = classifyResult(run, false);
      return { state: "ready", text: report.summary, evidence: inferred.evidence ?? [] };
    }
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
        const task=this.reads.task(r.taskId);
        const run=task?.run_id && this.reads.run(task.run_id);
        const pin=this.db.all<{fingerprint:string}>("SELECT fingerprint FROM group_results WHERE task_id=? AND version=?",r.taskId,r.version)[0];
        return !!run && !!pin && fingerprint(classifyResult(run,false))===pin.fingerprint;
      });
      const task=this.reads.task(entry.task_id);
      const run=task?.run_id && this.reads.run(task.run_id);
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
    this.answers.origin({
      id:origin,conversation_id:conversation.id,role:"user",kind:"text",
      body:"恢复协作任务 · "+JSON.parse(g.plan_json).goal,created_at:this.stamp(),
      client_id:null,task_id:null,turn_state:"done",note:null,client_request_id:null,
      steer_run_id:null,start_request:null,seq:null,
    });
    this.db.write("UPDATE task_groups SET origin_bubble_id=?,conversation_id=? WHERE id=?",origin,conversation.id,g.id);
    this.answers.adopt(this.db.all<{task_id:string}>(
      "SELECT task_id FROM group_attempts WHERE group_id=? UNION SELECT task_id FROM group_coordinator_runs WHERE group_id=?",g.id,g.id,
    ).map(row=>row.task_id),origin);
  }

  /** Set by the loop so views show dependency waits and outdated downstream results. */
  displayState?: (g: Group, s: Step) => string;
  /** Set by the loop so views know the coordinator can still act without the user. */
  holdsUser?: (g: Group, catalog: ExecutorChoice[]) => boolean;

  views(catalog: ExecutorChoice[] = []) {
    return this.db.groups().map((g) => ({
      id: g.id,
      origin_bubble_id: g.origin_bubble_id,
      conversation_id: g.conversation_id,
      updated_at: g.updated_at,
      impact_calls: this.db.reviewCount(g.id),
      coordinator_calls: this.db.coordinatorCount(g.id),
      autonomy: (() => {
        const raw = JSON.parse(g.plan_json).autonomy;
        if (raw === "manual" || raw === "assisted" || raw === "auto") return raw;
        return g.phase === "awaiting_approval" ? "assisted" : "manual";
      })(),
      max_starts: planEnvelope(g.plan_json).maxStarts,
      max_added: planEnvelope(g.plan_json).maxAdded,
      allow_partial: planEnvelope(g.plan_json).allowPartial,
      serialize: JSON.parse(g.plan_json).serialize === true,
      worktree: catalog.some((e) => e.worktree === true),
      worktree_kept: !!this.store.meta("group_worktree_kept:" + g.id),
      worktree_open: !["merge", "abandon"].includes(this.store.meta("group_worktree_done:" + g.id) ?? ""),
      workspace_warning: !catalog.some((e) => e.worktree === true) && !fullySerial(this.db.steps(g.id).filter((s) => s.step_key !== "__summary").map((s) => JSON.parse(s.spec_json))),
      coordinating: this.db.all("SELECT 1 FROM group_coordinator_runs WHERE group_id=? AND state='active'", g.id).length > 0,
      holds_user: this.holdsUser?.(g, catalog) === true,
      gate: (() => {
        const gate = this.gates.open(g.id);
        if (!gate) return null;
        const options = JSON.parse(gate.options_json) as string[];
        const proposal = gate.proposal_json ? JSON.parse(gate.proposal_json) : null;
        return {
          id: gate.id,
          question: gate.question,
          options,
          payload: {
            source: "group" as const,
            title: "需要你决定",
            items: questionItems({ question: gate.question, options }).map((item) => ({
              ...item,
              ...(proposal && options[0] ? { emphasized: options[0] } : {}),
            })),
          },
        };
      })(),
      activity: activityStream(this.mailbox.list(g.id)).items,
      activity_omitted: activityStream(this.mailbox.list(g.id)).omitted,
      outbound: this.publisher.pending(g.id, g.conversation_id),
      delivery_addresses: this.addresses.map((row) => ({ id: row.id, label: row.label })),
      deliver_to: JSON.parse(g.plan_json).deliver_to ?? "",
      delivery_blocked: this.publisher.blocked(g.id, "group-answer-" + g.id),
      primary: g.parent_run_id ? this.reads.run(g.parent_run_id)?.executor_id : g.executor_id,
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
        depends_on: (JSON.parse(s.spec_json).depends_on ?? []) as number[],
        question: (() => {
          const mail = s.task_id ? this.mailbox.openQuestion(s.task_id) : undefined;
          if (!mail) return null;
          const asked = { question: mail.body, options: mailOptions(mail) };
          const held = this.holdsUser?.(g, catalog) === true;
          return {
            ...mail,
            question: asked.question,
            options: asked.options,
            payload: {
              source: "group" as const,
              title: held ? "协调者正在处理提问" : "步骤提问",
              ...(held ? { detail: "如需由你直接回答，可在此选择或填写" } : {}),
              items: questionItems({ question: asked.question, options: asked.options }).map((item) => ({
                ...item,
                custom: true,
              })),
            },
          };
        })(),
        executor_id: s.executor_id,
        attempt: s.current_no,
        excluded: s.excluded_reason,
        offline: s.dispatch==="queued" && !catalog.some(e=>e.interactive && e.id===s.executor_id),
        status_line: s.task_id ? this.reads.task(s.task_id)?.status_line : null,
        last_activity: s.task_id ? this.reads.run(this.reads.task(s.task_id)?.run_id || "")?.last_item_at : null,
        history: this.db.all<{attempt_no:number;executor_id:string;task_id:string;dispatch:string;created_at:string}>(
          "SELECT attempt_no,executor_id,task_id,dispatch,created_at FROM group_attempts WHERE group_id=? AND step_key=? ORDER BY attempt_no",
          g.id, s.step_key).map((attempt) => {
          const task = this.reads.task(attempt.task_id);
          const run = task?.run_id ? this.reads.run(task.run_id) : null;
          return {
            attempt_no: attempt.attempt_no,
            executor_id: attempt.executor_id,
            created_at: attempt.created_at,
            run_id: task?.run_id ?? null,
            status: attemptStatus(attempt.dispatch, task?.status, run?.status),
            unsupported: !!task?.run_id && this.store.meta("group_remote_stop:" + task.run_id) === "unsupported",
          };
        }),
        control: this.db.all<{ state: string; kind: string; executor_id: string; instruction: string }>(
          "SELECT state,kind,executor_id,instruction FROM group_controls WHERE group_id=? AND step_key=? ORDER BY rowid DESC LIMIT 1",
          g.id,
          s.step_key,
        )[0],
        pending: s.task_id ? this.pendingControl(s.task_id) : false,
        task_id: s.task_id,
        ...this.result(s),
        artifacts: s.task_id ? this.report(s.task_id)?.artifacts ?? null : null,
        workspace: (() => {
          const runId = s.task_id ? this.reads.task(s.task_id)?.run_id : null;
          const raw = runId ? this.store.meta("group_workspace:" + runId) : "";
          if (!raw) return null;
          try {
            const workspace = JSON.parse(raw) as { name?: string; path?: string; branch?: string; base?: string; head?: string; target?: string };
            return workspace.branch && !(workspace.name && this.store.meta("group_worktree_item:" + workspace.name)) ? workspace : null;
          } catch {
            return null;
          }
        })(),
        ...(this.displayState ? { state: this.displayState(g, s) } : {}),
        source_thread_id: s.task_id ? this.reads.run(this.reads.task(s.task_id)?.run_id || "")?.source_thread_id : null,
        run_id: s.task_id ? this.reads.task(s.task_id)?.run_id : null,
      })),
    }));
  }
}
