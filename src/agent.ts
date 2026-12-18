import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { selectExecutor, type ExecutorChoice } from "./capabilities";
import { activityFactLabel, KernelRequestError, resultEvidenceIds, resultItemSummary, sourceClaim, sourceOutputUnresolved, sourceRequestId, sourceThreadId, transcriptActivityState, transcriptShowsWork, type AnswerReceipt, type InputReceipt, type KernelPort, type RunItemView, type RunQuestion, type RunSnapshot, type StartRunInput, type ThreadActivityFact, type ThreadSourceMessage } from "./kernel";
import { activityFactId, linkedMessageId, projectEntry, sourceMessageId, type EntryProjection } from "./projection";
import { MemoryFiles } from "./memory";
import { dropStoredOutgoing, readOutgoing, rememberOutgoing } from "./outbox";
import { chatEnvelope, composeInstruction, parseAgentText, parseLegacyAgentText, parseRecentConversationContext, recentConversationContext, type AgentAction } from "./protocol";
import {
  protocolFollowUp,
  protocolQuestion,
  questionItems,
  validateAnswers,
  type QuestionAnswer,
  type QuestionPayload,
} from "./questions";
import {
  AgentStore,
  type BubbleRecord,
  type CardRecord,
  type RunRecord,
  type TaskRecord,
} from "./store";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const RELEASED = new Set(["released", "left"]);
const NEXT_TURN_NOTE = "这一轮结束后接着处理";
const CHECKING_NOTE = "正在核对";
const APPLY_WAIT_NOTE = "结果还没写完，正在重试";
const START_WAIT_NOTE = "还没发出去，正在重试";
const SEQUENCE_WAIT_NOTE = "等更早发出的消息";
const SEND_UNCONFIRMED_NOTE = "结果还没确认，先看原会话";
const UNCONFIRMED_SEND = new Set(["send_uncertain", "send_recovery_unavailable"]);
const FRONT_TURN_LIMIT = 200;

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export interface AgentSnapshot {
  executor_id: string | null;
  executors: ExecutorChoice[];
  bubbles: Array<BubbleRecord & { projection?: EntryProjection }>;
  activities: Array<{
    bubble_id: string;
    state: "pending" | "working" | "waiting" | "unresolved" | "ended" | "failed";
    /** Kernel time of the newest item on this run. Not proof of output. */
    updated_at?: string;
  }>;
  /** Source session the kernel attached to a front message. Not inferred from time. */
  sessions: Array<{ bubble_id: string; thread_id: string }>;
  tasks: TaskRecord[];
  cards: Array<Omit<CardRecord, "payload"> & { payload: unknown }>;
  memory: { about: string; rules: string; log: string };
}

/**
 * Chat, memory, and cards live here. The kernel only sees runs, answers, and replies.
 */
export class PersonalAgent {
  private readonly dataDir: string;
  private readonly store: AgentStore;
  private readonly memory: MemoryFiles;
  private readonly kernel: KernelPort;
  private gate: Promise<void> = Promise.resolve();
  private releaseCurrent: (() => void) | null = null;
  private scheduled: Promise<void> | null = null;
  private followUp = false;
  private readonly sending = new Set<string>();
  private readonly stopping = new Set<string>();
  private preferredExecutor: string | null = null;
  private executors: ExecutorChoice[] = [];
  private sequence = 0;

  constructor(options: {
    dataDir: string;
    kernel: KernelPort;
    now?: () => Date;
    timeZone?: string;
    createId?: () => string;
  }) {
    this.dataDir = options.dataDir;
    this.kernel = options.kernel;
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
    this.createId = options.createId ?? randomUUID;
    this.store = new AgentStore(join(options.dataDir, "agent.db"));
    this.memory = new MemoryFiles(options.dataDir);
  }

  private readonly now: () => Date;
  private readonly timeZone: string;
  private readonly createId: () => string;

  close(): void {
    this.store.close();
  }

  async start(): Promise<void> {
    this.recoverHiddenPlainReplies();
    this.recoverEmptyResultNotices();
    this.recoverUnresolved();
    this.recoverLaterMessages();
    await this.poll();
  }

  /**
   * Interim notice for a sealed run that still has no appended result.
   * A changed terminal summary is not a new fact. Recovery is a later result
   * item on this run, projected once, without startRun. An ambiguous identity
   * stays unresolved. Progress text is not a result.
   * Still open, and not implemented here: visible progress for a long run, and
   * delivery of independently scheduled runs. Those need durable delivery facts.
   * Their acceptance is offline delivery, restart, deduplication, stopping, and
   * no notice when the run has nothing new.
   */
  private recoverEmptyResultNotices(): void {
    for (const run of this.store.runs()) {
      if (!this.pendingEmptyRun(run)) continue;
      this.showEmptyResult(run);
    }
  }

  /** A source item already said output is unproven. An open turn stays "working". */
  private recoverUnresolved(): void {
    for (const run of this.store.runs()) {
      if (run.output_state !== "unresolved" && run.output_state !== "closed" && !RELEASED.has(run.output_state ?? "")) continue;
      if (run.summary?.trim() || run.activity_state === "working") continue;
      this.showUnresolved(run);
    }
  }

  /** Replies that arrived after the first verified result. Restart shows each once. */
  private recoverLaterMessages(): void {
    for (const run of this.store.runs()) this.projectLaterMessages(run);
  }

  /** Restore replies that the old parser mistook for a trailing NOTE directive. */
  private recoverHiddenPlainReplies(): void {
    const legacyDirective = /^(SAY|QUIET|ASK|SEND|TASK|REMEMBER|NOTE)(?:[ \t]+(\S(?:.*\S)?))?[ \t]*$/;
    for (const run of this.store.runs()) {
      if (run.role !== "front" || run.status !== "completed" || !run.applied || !run.summary) continue;
      const lines = run.summary.replace(/\r\n/g, "\n").split("\n");
      const first = lines.find((line) => line.trim());
      if (!first || legacyDirective.test(first.trim())) continue;
      const directives = lines.map((line) => legacyDirective.exec(line.trim())).filter((item) => item !== null);
      if (directives.length === 0 || directives.some((item) => item[1] !== "NOTE")) continue;
      const firstNote = lines.findIndex((line) => legacyDirective.test(line.trim()));
      const reply = lines.slice(0, firstNote).join("\n").trim();
      const id = `b-${run.run_id}-0`;
      if (reply && !this.store.bubble(id)) this.system("text", reply, null, id);
    }
  }

  /** Store every message, in order, and return. Turns are scheduled after the caller is released. */
  async acceptMessages(entries: Array<{ text: string; clientId: string }>): Promise<void> {
    const items = entries.flatMap((item) => {
      const text = item.text.trim();
      const clientId = item.clientId.trim();
      return text && clientId ? [{ text, clientId }] : [];
    });
    if (items.length === 0) throw new AgentError("消息是空的");
    await this.enqueue(async () => {
      rememberOutgoing(this.dataDir, items);
      this.store.transaction(() => {
        for (const item of items) {
          if (this.store.bubbleByClient(item.clientId)) continue;
          this.store.insertBubble(this.userBubble(item.text, item.clientId, this.nextUserSeq()));
          this.followUp = true;
        }
      });
      this.dropCommittedOutgoing();
    });
    this.kick();
  }

  async acceptMessage(text: string, clientId: string): Promise<void> {
    await this.acceptMessages([{ text, clientId }]);
  }

  async postMessage(text: string, clientId: string): Promise<void> {
    await this.acceptMessage(text, clientId);
    await this.poll();
  }

  async poll(): Promise<void> {
    this.kick();
    if (this.scheduled) await this.scheduled;
  }

  async answer(cardId: string, answers: QuestionAnswer[]): Promise<void> {
    await this.enqueue(async () => {
      const card = this.requireCard(cardId, "question");
      if (card.status === "done" || card.status === "expired" || card.status === "cancelled") return;
      if (card.status === "checking" || card.status === "submitting" || card.status === "continuing") return;
      if (this.onStoppedTask(card)) {
        this.store.updateCard(card.id, { status: "expired" });
        this.saveQuestion(card.id, { notice: "任务已停止，这道题不用再答" });
        return;
      }
      const payload = this.readQuestion(card);
      const group = this.orderedQuestionGroup(card);
      if (group.some((item) => item.id !== card.id && (
        item.status === "done" || item.status === "submitting" || item.status === "checking" || item.status === "continuing"
      ))) {
        if (group.some((item) => item.status === "done")) {
          this.store.updateCard(card.id, { status: "done" });
        }
        return;
      }
      const problems = validateAnswers(payload.items, answers);
      if (problems.length > 0) {
        this.saveQuestion(card.id, { notice: problems.join("；") });
        throw new AgentError(problems[0] ?? "请修改后再提交");
      }
      const clean = answers.map((item) => ({
        id: item.id,
        selected: item.selected ?? [],
        ...(item.custom?.trim() ? { custom: item.custom.trim() } : {}),
      }));
      this.saveQuestion(card.id, { notice: null, answer: clean });
      const unmet = group.filter((item) => item.id !== card.id && !this.readQuestion(item).answer);
      if (unmet.length > 0) {
        this.saveQuestion(card.id, { notice: "已记下，还差其余问题" });
        return;
      }
      const combined = group.flatMap((item) => item.id === card.id ? clean : (this.readQuestion(item).answer ?? []));
      if (payload.source === "protocol") {
        const requestId = `follow-${card.id}-${this.createId()}`;
        this.store.updateCard(card.id, { status: "continuing", client_request_id: requestId });
        await this.continueProtocolAnswers();
        return;
      }
      if (!card.run_id || !card.question_id) throw new AgentError("这张卡片没有对应的运行");
      const requestId = `ans-${card.id}-${this.createId()}`;
      const runId = card.run_id;
      const questionId = card.question_id;
      this.store.updateCard(card.id, { status: "submitting", client_request_id: requestId });
      try {
        const receipt = await this.step(() => this.kernel.answerRun(runId, {
          questionId,
          clientRequestId: requestId,
          answers: combined,
        }));
        this.applyReceipt(card.id, receipt);
      } catch (error) {
        this.settleAnswerError(card.id, error);
      }
    });
  }

  async confirmSend(cardId: string): Promise<void> {
    await this.enqueue(async () => {
      const card = this.requireCard(cardId, "send");
      if (card.status === "cancelled" || card.status === "done") return;
      if (card.status === "submitting" || card.status === "checking") {
        await this.deliverSend(card.id);
        return;
      }
      const payload = JSON.parse(card.payload) as { thread_id?: string; text?: string };
      if (!payload.thread_id || !payload.text) throw new AgentError("发送草稿不完整");
      const requestId = card.client_request_id ?? `send-${card.id}`;
      this.store.updateCard(card.id, { status: "submitting", client_request_id: requestId });
      await this.deliverSend(card.id);
    });
  }

  async dismissStarter(cardId: string): Promise<void> {
    await this.enqueue(async () => {
      const card = this.store.card(cardId);
      if (!card || card.type !== "starter" || card.status !== "open") return;
      this.store.updateCard(card.id, { status: "done" });
    });
  }

  async cancelSend(cardId: string): Promise<void> {
    await this.enqueue(async () => {
      const card = this.requireCard(cardId, "send");
      if (card.status === "done" || card.status === "cancelled") return;
      if (card.status === "submitting" || card.status === "checking" || this.sending.has(card.id)) return;
      this.store.updateCard(card.id, { status: "cancelled" });
    });
  }

  async switchExecutor(executorId: string): Promise<void> {
    await this.enqueue(async () => {
      this.preferredExecutor = executorId;
      let yielded = false;
      try {
        if (this.executors.length === 0) {
          this.executors = await this.step(() => this.kernel.listExecutors());
          yielded = true;
        }
        const chosen = selectExecutor(this.executors, executorId);
        if (!chosen) throw new AgentError("这个执行器不能用来对话");
        if (chosen.id === this.store.meta("executor_id")) {
          if (yielded) this.followUp = true;
          return;
        }
        this.store.setMeta("executor_id", chosen.id);
        this.store.setMeta("front_chain", `front-${this.createId()}`);
        this.store.setMeta("front_chain_day", chainDay(this.now()));
        this.store.setMeta("executor_notice", "");
        this.system("handover", `从这里起由 ${chosen.label} 接手`);
        this.followUp = true;
      } finally {
        this.preferredExecutor = null;
      }
    });
  }

  async stopTask(taskId: string): Promise<void> {
    await this.enqueue(async () => {
      const task = this.store.tasks().find((item) => item.id === taskId);
      if (!task || task.status === "stopped" || task.status === "done" || task.status === "failed" || task.status === "stopping") return;
      const run = task.run_id
        ? this.store.runs().find((item) => item.run_id === task.run_id)
        : undefined;
      if (!run || TERMINAL.has(run.status)) {
        this.releaseStoppedQuestions(task.id, run?.run_id ?? "");
        this.store.updateTask(task.id, { status: "stopped", status_line: "已停止" });
        return;
      }
      if (this.stopping.has(run.run_id)) return;
      this.stopping.add(run.run_id);
      this.store.updateTask(task.id, { status: "stopping", status_line: "已请求停止" });
      this.releaseStoppedQuestions(task.id, run.run_id);
      try {
        const stopped = await this.step(() => this.kernel.stopRun(run.run_id));
        this.store.updateRun(run.run_id, { status: stopped.status });
        this.releaseStoppedQuestions(task.id, run.run_id);
        if (TERMINAL.has(stopped.status)) this.finishRun(run);
        this.store.updateTask(task.id, {
          status: TERMINAL.has(stopped.status) ? "stopped" : "stopping",
          status_line: remoteStopLine(stopped.remote_stop),
        });
      } finally {
        this.stopping.delete(run.run_id);
      }
    });
  }

  /** A start that returned after the task was stopped must not put the task back into running. */
  private async keepStopped(taskId: string, started: RunSnapshot): Promise<void> {
    this.store.transaction(() => {
      if (!this.store.runs().some((item) => item.run_id === started.run_id)) {
        this.rememberRun(started, "task", null, taskId);
      }
      const task = this.store.task(taskId);
      if (!task || (task.status !== "stopped" && task.status !== "stopping")) return;
      this.store.updateTask(taskId, { run_id: started.run_id });
    });
    try {
      const stopped = await this.step(() => this.kernel.stopRun(started.run_id));
      this.store.updateRun(started.run_id, { status: stopped.status });
      const task = this.store.task(taskId);
      if (!task || (task.status !== "stopped" && task.status !== "stopping")) return;
      if (TERMINAL.has(stopped.status)) {
        this.store.updateTask(taskId, { status: "stopped", status_line: "已停止" });
        return;
      }
      this.store.updateTask(taskId, {
        status: "stopping",
        status_line: remoteStopLine(stopped.remote_stop),
      });
    } catch {
      // The run id and the stop stay stored. A later poll asks the kernel again.
    }
  }

  snapshot(): AgentSnapshot {
    const cards = this.store.cards();
    const activities: AgentSnapshot["activities"] = this.store.runs().flatMap((run) => {
      if (run.role !== "front" || !run.bubble_id || TERMINAL.has(run.status)) return [];
      const waiting = cards.some((card) =>
        card.run_id === run.run_id && card.type === "question" && card.status === "open");
      return [{
        bubble_id: run.bubble_id,
        state: frontActivity(run, waiting),
        ...(run.last_item_at ? { updated_at: run.last_item_at } : {}),
      }];
    });
    const sessions = this.store.runs().flatMap((run) => {
      const threadId = run.source_thread_id?.trim();
      if (run.role !== "front" || !run.bubble_id || !threadId) return [];
      return [{ bubble_id: run.bubble_id, thread_id: threadId }];
    });
    for (const bubble of this.store.bubbles()) {
      if (sessions.some((item) => item.bubble_id === bubble.id)) continue;
      const threadId = this.factThreadId(bubble.id);
      if (threadId) sessions.push({ bubble_id: bubble.id, thread_id: threadId });
    }
    return {
      executor_id: this.store.meta("executor_id"),
      executors: this.executors,
      bubbles: orderBubbles(this.store.bubbles()).map((bubble) => {
        const projection = this.entryProjection(bubble);
        return projection ? { ...bubble, projection } : bubble;
      }),
      activities,
      sessions,
      tasks: this.store.tasks(),
      cards: cards.map((card) => ({
        ...card,
        payload: JSON.parse(card.payload) as unknown,
      })),
      memory: this.memory.page(),
    };
  }

  private async refreshOpenRuns(): Promise<void> {
    this.importOutgoing();
    this.executors = await this.step(() => this.kernel.listExecutors());
    this.ensureExecutor();
    await this.welcome();
    for (const card of this.store.cards()) {
      if (card.type === "send") continue;
      if ((card.status !== "checking" && card.status !== "submitting") || !card.run_id || !card.client_request_id) {
        continue;
      }
      const receipt = await this.step(() => this.kernel.getAnswer(card.run_id!, card.client_request_id!));
      if (receipt) this.applyReceipt(card.id, receipt);
    }
    await this.resumeSends();
    for (const bubble of this.store.bubbles()) {
      if (bubble.turn_state !== "held" || !bubble.steer_run_id || !bubble.client_request_id) continue;
      const receipt = await this.step(() => this.kernel.getInput(bubble.steer_run_id!, bubble.client_request_id!));
      if (receipt) this.applySteer(bubble.id, receipt);
    }
    for (const task of this.store.tasks()) {
      if ((task.status !== "stopped" && task.status !== "stopping") || !task.run_id) continue;
      const run = this.store.runs().find((item) => item.run_id === task.run_id);
      if (!run || TERMINAL.has(run.status) || this.stopping.has(run.run_id)) continue;
      await this.keepStopped(task.id, {
        run_id: run.run_id,
        chain_id: run.chain_id,
        executor_id: run.executor_id,
        status: run.status,
        questions: [],
      });
    }
    for (const run of this.store.runs()) {
      // A finished run with a result stays sealed. An empty one may still receive
      // the kernel's own later result; that projection does not start a new run.
      if (TERMINAL.has(run.status) && run.applied) {
        if (this.pendingEmptyNotice(run)) {
          try {
            await this.reconcileSealedEmpty(run);
          } catch (error) {
            this.noteApplyWait(run, error);
          }
        }
        continue;
      }
      try {
        await this.observe(await this.step(() => this.kernel.getRun(run.run_id)));
      } catch (error) {
        const current = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
        if (error instanceof KernelRequestError && error.httpStatus === 404 && !current.applied) {
          if (current.summary) await this.applyText(current, current.summary);
          this.finishRun(current);
          this.store.updateRun(current.run_id, { status: "failed", applied: 1 });
        } else if (TERMINAL.has(current.status) && !current.applied) {
          this.noteApplyWait(current, error);
        }
      }
    }
    await this.recoverFrontRuns();
    await this.projectSourceActivities();
    await this.continueProtocolAnswers();
    await this.pump();
  }

  /**
   * Saved activity and message facts on a run's source session.
   * A request id copied from the event can attach a fact to that request.
   * Anything else stays a labeled source view. Text and time never decide this.
   * Neither kind starts a run or marks the turn complete.
   */
  private async projectSourceActivities(): Promise<void> {
    const threads = new Set<string>();
    for (const run of this.store.runs()) {
      const threadId = run.source_thread_id?.trim();
      if (run.role === "front" && threadId) threads.add(threadId);
    }
    this.reconcileBoundFacts();
    if (threads.size === 0) return;
    for (const threadId of threads) {
      let page;
      try {
        page = await this.step(() => this.kernel.listThreadActivities(threadId, this.activityCursor(threadId)));
      } catch {
        continue;
      }
      for (const fact of page.facts) this.showActivityFact(threadId, fact);
      for (const message of page.messages) this.showSourceMessage(threadId, message);
      if (page.cursor) this.store.setMeta(sourceCursorKey(threadId), JSON.stringify(page.cursor));
    }
    this.retireEmptyNotices();
  }

  /**
   * A verified assistant message in this session replaces the stale empty notice.
   * Ownership is the stored request on that session. One intermediate message
   * does not retire the notice while another cited message is still missing.
   * This does not start a run.
   */
  private retireEmptyNotices(): void {
    for (const run of this.store.runs()) {
      if (!this.store.bubble(`b-${run.run_id}-empty`)) continue;
      const requestId = this.store.meta(`prompt_request:${run.run_id}`);
      const threadId = run.source_thread_id?.trim();
      if (!requestId || !threadId || !this.verifiedAnswer(requestId, threadId)) continue;
      const cited = this.evidenceIds(run.run_id);
      if (cited.some((id) => !this.store.bubble(sourceMessageId(id)))) continue;
      this.clearEmptyResult(run.run_id);
    }
  }

  /** Event ids cited by this run's result items. Distinct ids stay distinct. */
  private evidenceIds(runId: string): string[] {
    const raw = this.store.meta(`result_evidence:${runId}`);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      const ids: string[] = [];
      for (const value of parsed) {
        if (typeof value !== "string") continue;
        const id = value.trim();
        if (!id || ids.includes(id)) continue;
        ids.push(id);
      }
      return ids;
    } catch {
      return [];
    }
  }

  private verifiedAnswer(requestId: string, threadId: string): boolean {
    for (const bubble of this.store.bubbles()) {
      if (bubble.kind !== "text" || this.store.meta(`fact_verified:${bubble.id}`) !== "1") continue;
      const raw = this.store.meta(`fact_bind:${bubble.id}`);
      if (!raw) continue;
      try {
        const bound = JSON.parse(raw) as { requestId?: unknown; speaker?: unknown; threadId?: unknown };
        if (bound.requestId === requestId && bound.speaker === "assistant" && bound.threadId === threadId) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  private activityCursor(threadId: string): { at: string; id: string } | undefined {
    const raw = this.store.meta(sourceCursorKey(threadId));
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as { at?: unknown; id?: unknown };
      if (typeof parsed.at === "string" && parsed.at && typeof parsed.id === "string" && parsed.id) {
        return { at: parsed.at, id: parsed.id };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /**
   * The stored request belongs to this session when exactly one run there copied it.
   * The same id on another session does not own a fact from this session.
   * Text is not a match.
   */
  private requestOwned(threadId: string, requestId: string | undefined): boolean {
    if (!requestId || !threadId) return false;
    let count = 0;
    for (const run of this.store.runs()) {
      if ((run.source_thread_id?.trim() ?? "") !== threadId) continue;
      if (this.runOwnsRequest(run, requestId)) count += 1;
    }
    return count === 1;
  }

  private runOwnsRequest(run: RunRecord, requestId: string): boolean {
    if (this.store.meta(`prompt_request:${run.run_id}`) === requestId) return true;
    const bubble = run.bubble_id ? this.store.bubble(run.bubble_id) : null;
    if (!bubble) return false;
    if (bubble.client_request_id === requestId) return true;
    const saved = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
    return saved?.clientRequestId === requestId;
  }

  private showActivityFact(threadId: string, fact: ThreadActivityFact): void {
    if (!fact.id) return;
    const label = activityFactLabel(fact);
    if (label === "activity" && !fact.payload) return;
    const owned = this.requestOwned(threadId, fact.request_id);
    const body = owned ? label : `来源会话 · ${label}`;
    const id = activityFactId(fact.id);
    if (owned) this.store.setMeta(`fact_verified:${id}`, "1");
    this.rememberFact(id, threadId, fact.request_id, fact.occurred_at);
    const existing = this.store.bubble(id);
    const at = this.factAt(threadId, owned ? fact.request_id : undefined, fact.occurred_at, fact.id)
      ?? existing?.created_at
      ?? this.stamp();
    if (existing) {
      if (existing.body !== body || existing.note !== (fact.payload ?? null) || existing.created_at !== at) {
        this.store.updateBubble(id, { body, note: fact.payload ?? null, created_at: at });
      }
      return;
    }
    this.store.insertBubble({
      id,
      role: "system",
      kind: "activity",
      body,
      client_id: null,
      task_id: null,
      turn_state: "done",
      note: fact.payload ?? null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: at,
    });
  }

  private showSourceMessage(threadId: string, message: ThreadSourceMessage): void {
    if (!message.id || !message.text.trim()) return;
    const id = sourceMessageId(message.id);
    const associated = message.speaker === "assistant" && this.requestOwned(threadId, message.request_id);
    this.rememberFact(id, threadId, message.request_id, message.occurred_at, message.speaker);
    if (this.store.meta(`fact_verified:${id}`) === "1") {
      const verified = this.store.bubble(id);
      if (verified && verified.body !== message.text) this.store.updateBubble(id, { body: message.text });
      return;
    }
    const existing = this.store.bubble(id);
    const at = this.factAt(threadId, associated ? message.request_id : undefined, message.occurred_at, message.id)
      ?? existing?.created_at
      ?? this.stamp();
    if (associated) {
      this.store.setMeta(`fact_verified:${id}`, "1");
      if (existing) {
        if (existing.body !== message.text || existing.note !== null || existing.created_at !== at || existing.kind !== "text" || existing.role !== "agent") {
          this.store.updateBubble(id, { body: message.text, note: null, created_at: at, kind: "text", role: "agent" });
        }
        return;
      }
      this.store.insertBubble({
        id,
        role: "agent",
        kind: "text",
        body: message.text,
        client_id: null,
        task_id: null,
        turn_state: "done",
        note: null,
        client_request_id: null,
        steer_run_id: null,
        start_request: null,
        seq: null,
        created_at: at,
      });
      return;
    }
    const note = "来源会话，未归属到某一轮";
    if (existing) {
      if (existing.body !== message.text || existing.note !== note || existing.created_at !== at) {
        this.store.updateBubble(id, { body: message.text, note, created_at: at });
      }
      return;
    }
    this.store.insertBubble({
      id,
      role: "system",
      kind: "source",
      body: message.text,
      client_id: null,
      task_id: null,
      turn_state: "done",
      note,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: at,
    });
  }

  /**
   * Sit a verified fact just after the message whose request id it copied.
   * An unbound fact has no anchor. A shared source session is not one:
   * that would place a late reply under an unrelated question.
   * The event time only orders facts within that message.
   * Without that message yet, keep the previous place instead of inventing a new one.
   */
  private factAt(threadId: string, requestId: string | undefined, occurredAt: string | undefined, eventId: string): string | null {
    const anchor = requestId ? this.bubbleForRequest(requestId, threadId) : null;
    const when = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : "";
    return anchor ? `${anchor.created_at}/${when}/${eventId}` : null;
  }

  /** Remember which request a saved fact copied, so a later run item can attach it. */
  private rememberFact(
    id: string,
    threadId: string,
    requestId: string | undefined,
    occurredAt: string | undefined,
    speaker?: string,
  ): void {
    const payload = JSON.stringify({
      threadId,
      requestId: requestId ?? "",
      occurredAt: occurredAt ?? "",
      speaker: speaker ?? "",
    });
    if (this.store.meta(`fact_bind:${id}`) !== payload) this.store.setMeta(`fact_bind:${id}`, payload);
  }

  /**
   * A fact may arrive before the run item that copies its request id.
   * Attach it once that id is one this assistant stored. Do not use the text to decide.
   */
  private reconcileBoundFacts(): void {
    for (const bubble of this.store.bubbles()) {
      const eventId = bubble.id.startsWith("b-src-")
        ? bubble.id.slice("b-src-".length)
        : bubble.id.startsWith("b-act-")
          ? bubble.id.slice("b-act-".length)
          : "";
      if (!eventId) continue;
      const raw = this.store.meta(`fact_bind:${bubble.id}`);
      if (!raw) continue;
      let bound: { threadId?: unknown; requestId?: unknown; occurredAt?: unknown; speaker?: unknown };
      try {
        bound = JSON.parse(raw) as { threadId?: unknown; requestId?: unknown; occurredAt?: unknown; speaker?: unknown };
      } catch {
        continue;
      }
      const requestId = typeof bound.requestId === "string" && bound.requestId ? bound.requestId : undefined;
      const occurredAt = typeof bound.occurredAt === "string" && bound.occurredAt ? bound.occurredAt : undefined;
      const speaker = typeof bound.speaker === "string" ? bound.speaker : "";
      const thread = typeof bound.threadId === "string" ? bound.threadId : "";
      const owned = this.requestOwned(thread, requestId);
      const anchor = owned && requestId ? this.bubbleForRequest(requestId, thread) : null;
      const when = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : "";
      const at = anchor ? `${anchor.created_at}/${when}/${eventId}` : bubble.created_at;
      if (bubble.id.startsWith("b-act-")) {
        const bare = bubble.body.replace(/^来源会话 · /, "");
        const body = owned ? bare : `来源会话 · ${bare}`;
        if (owned) this.store.setMeta(`fact_verified:${bubble.id}`, "1");
        if (bubble.body !== body || bubble.created_at !== at) this.store.updateBubble(bubble.id, { body, created_at: at });
        continue;
      }
      if (speaker !== "assistant" || !owned) continue;
      this.store.setMeta(`fact_verified:${bubble.id}`, "1");
      if (bubble.kind !== "text" || bubble.role !== "agent" || bubble.note !== null || bubble.created_at !== at) {
        this.store.updateBubble(bubble.id, { kind: "text", role: "agent", note: null, created_at: at });
      }
    }
  }

  private factThreadId(id: string): string | null {
    const raw = this.store.meta(`fact_bind:${id}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { threadId?: unknown };
      return typeof parsed.threadId === "string" && parsed.threadId ? parsed.threadId : null;
    } catch {
      return null;
    }
  }

  private entryProjection(bubble: BubbleRecord): EntryProjection | undefined {
    const threadId = this.factThreadId(bubble.id);
    return projectEntry({
      id: bubble.id,
      kind: bubble.kind,
      body: bubble.body,
      threadId,
      verified: this.store.meta(`fact_verified:${bubble.id}`) === "1",
    });
  }

  /** Canonical entry for this run's verified result. Absent when the result cites no event. */
  private linkedEntryId(runId: string): string | null {
    const raw = this.store.meta(`result_evidence:${runId}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? linkedMessageId(parsed.filter((item): item is string => typeof item === "string"))
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Remember each cited event. Distinct ids stay distinct messages.
   * The same id is one message, including a later revision of its text.
   */
  private rememberEvidence(runId: string, ids: string[]): void {
    const key = `result_evidence:${runId}`;
    let previous: string[] = [];
    try {
      const parsed = JSON.parse(this.store.meta(key) || "[]") as unknown;
      if (Array.isArray(parsed)) previous = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    } catch {
      previous = [];
    }
    const merged = [...previous];
    for (const id of ids) {
      const trimmed = id.trim();
      if (!trimmed || merged.includes(trimmed)) continue;
      merged.push(trimmed);
    }
    if (merged.length === 0) return;
    const next = JSON.stringify(merged);
    if (this.store.meta(key) !== next) this.store.setMeta(key, next);
  }

  /**
   * Show a verified result on the source entry it cites.
   * A source row that arrived earlier is updated in place.
   * This does not create a second bubble and does not start a run.
   */
  private adoptLinkedAnswer(run: RunRecord, id: string, body: string): void {
    const threadId = run.source_thread_id?.trim() ?? "";
    const requestId = this.store.meta(`prompt_request:${run.run_id}`) || undefined;
    this.rememberFact(id, threadId, requestId, undefined, "assistant");
    this.store.setMeta(`fact_verified:${id}`, "1");
    const anchor = run.bubble_id ? this.store.bubble(run.bubble_id) : null;
    const existing = this.store.bubble(id);
    const at = anchor ? `${anchor.created_at}//${id}` : existing?.created_at ?? this.stamp();
    if (existing) {
      if (existing.body !== body || existing.kind !== "text" || existing.role !== "agent" || existing.note !== null || existing.created_at !== at) {
        this.store.updateBubble(id, { body, kind: "text", role: "agent", note: null, created_at: at });
      }
      return;
    }
    this.store.insertBubble({
      id,
      role: "agent",
      kind: "text",
      body,
      client_id: null,
      task_id: null,
      turn_state: "done",
      note: null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: at,
    });
  }

  private bubbleForRequest(requestId: string, threadId: string): BubbleRecord | null {
    if (!this.requestOwned(threadId, requestId)) return null;
    for (const run of this.store.runs()) {
      if ((run.source_thread_id?.trim() ?? "") !== threadId || !run.bubble_id) continue;
      if (!this.runOwnsRequest(run, requestId)) continue;
      return this.store.bubble(run.bubble_id);
    }
    return null;
  }

  /** First open: one introduction and three suggestions, without calling a model. */
  private async welcome(): Promise<void> {
    if (this.store.meta("welcomed") === "1" || this.store.bubble("welcome")) {
      this.store.setMeta("welcomed", "1");
      return;
    }
    let threads: Array<{ title: string }> = [];
    try {
      threads = await this.step(() => this.kernel.listRecentThreads());
    } catch {
      threads = [];
    }
    const lines = ["我是助手。在这里交代事情，我交给已安装的执行器去做。"];
    if (!this.memory.page().about.trim()) {
      this.memory.remember("about", `时区：${this.timeZone}`, this.now());
      lines.push("", `我先记下了你在 ${this.timeZone}，有不对的直接告诉我。`);
    }
    const executor = selectExecutor(this.executors, this.store.meta("executor_id") ?? undefined);
    if (!executor) {
      lines.push("", "还没有能对话的执行器。去应用里装一个 Agent，你留下的话会在它就绪后接着处理。");
      this.store.setMeta("executor_notice", "missing");
    }
    const suggestions = starterSuggestions(threads);
    this.store.transaction(() => {
      if (this.store.meta("welcomed") === "1" || this.store.bubble("welcome")) {
        this.store.setMeta("welcomed", "1");
        return;
      }
      const bubble = this.system("card", lines.join("\n"), null, "welcome");
      this.store.insertCard({
        id: "welcome-card",
        bubble_id: bubble.id,
        type: "starter",
        status: "open",
        run_id: null,
        question_id: null,
        client_request_id: null,
        payload: JSON.stringify({ suggestions }),
      });
      this.store.setMeta("welcomed", "1");
    });
  }

  private ensureExecutor(): void {
    if (this.preferredExecutor) return;
    if (!this.store.meta("front_chain")) {
      this.store.setMeta("front_chain", `front-${this.createId()}`);
      this.store.setMeta("front_chain_day", chainDay(this.now()));
    }
    const saved = this.store.meta("executor_id") ?? undefined;
    const chosen = (saved ? selectExecutor(this.executors, saved) : null)
      ?? selectExecutor(this.executors);
    if (!chosen) return;
    if (saved && saved !== chosen.id) {
      this.system("handover", `从这里起由 ${chosen.label} 接手`);
    }
    this.store.setMeta("executor_id", chosen.id);
  }

  private async pump(): Promise<void> {
    this.noteSequenceWait();
    const active = this.store.runs().find((run) =>
      run.role === "front" && !TERMINAL.has(run.status) && !RELEASED.has(run.output_state ?? ""));
    if (active) {
      await this.steerOrQueue(active);
      return;
    }
    const next = this.store.nextPending();
    if (!next) return;
    if (next.note === SEQUENCE_WAIT_NOTE) this.store.updateBubble(next.id, { note: null });
    const savedChain = next.start_request ? parseStartRequest(next.start_request)?.chainId : null;
    if (this.chainPending(savedChain ?? this.store.meta("front_chain"))) return;
    const request = this.frontStart(next);
    if (!request) return;
    try {
      const run = await this.step(() => this.kernel.startRun(request));
      this.commitFrontRun(next.id, run);
      await this.observe(run);
    } catch (error) {
      if (error instanceof KernelRequestError && error.code === "chain_busy") return;
      if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
        this.store.setTurn(next.id, "done");
        this.system("text", startErrorMessage(error));
        return;
      }
      const detail = error instanceof Error && error.message ? error.message : "连接中断";
      this.store.updateBubble(next.id, { note: `${START_WAIT_NOTE}：${detail}` });
    }
  }

  /** A finished run blocks only the next instruction on its own chain. */
  private chainPending(chainId: string | null): boolean {
    if (!chainId) return false;
    return this.store.runs().some((run) =>
      run.chain_id === chainId && TERMINAL.has(run.status) && !run.applied && !RELEASED.has(run.output_state ?? ""));
  }

  private commitFrontRun(bubbleId: string, run: RunSnapshot): void {
    this.store.transaction(() => {
      this.store.setTurn(bubbleId, "running");
      if (!this.store.runs().some((item) => item.run_id === run.run_id)) {
        this.rememberRun(run, "front", bubbleId, null);
      }
    });
  }

  /** A running message with no local run is retried from the request saved before the send. */
  private async recoverFrontRuns(): Promise<void> {
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "running" || !bubble.start_request) continue;
      if (this.store.runs().some((run) => run.bubble_id === bubble.id)) continue;
      const request = parseStartRequest(bubble.start_request);
      if (!request) continue;
      try {
        const run = await this.step(() => this.kernel.startRun(request));
        this.commitFrontRun(bubble.id, run);
        await this.observe(run);
      } catch (error) {
        if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
          this.store.setTurn(bubble.id, "done");
          this.system("text", startErrorMessage(error));
          continue;
        }
        const detail = error instanceof Error && error.message ? error.message : "连接中断";
        this.store.updateBubble(bubble.id, { note: `${START_WAIT_NOTE}：${detail}` });
      }
    }
  }

  private noteSequenceWait(): void {
    for (const bubble of this.store.blockedPending()) {
      if (bubble.note === SEQUENCE_WAIT_NOTE) continue;
      this.store.updateBubble(bubble.id, { note: SEQUENCE_WAIT_NOTE });
    }
  }

  private frontStart(bubble: BubbleRecord): StartRunInput | null {
    if (this.preferredExecutor) return null;
    const stored = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
    if (stored) return stored;
    const executor = selectExecutor(this.executors, this.store.meta("executor_id") ?? undefined);
    const turn = this.frontTurn(executor);
    if (!executor || !turn) {
      if (this.store.meta("executor_notice") !== "missing") {
        this.system("text", "还没有能对话的执行器");
        this.store.setMeta("executor_notice", "missing");
      }
      return null;
    }
    const envelope = chatEnvelope(this.now(), bubble.body);
    const context = turn.resume
      ? undefined
      : recentConversationContext(orderBubbles(this.store.bubbles()), bubble.id);
    const request: StartRunInput = {
      chainId: turn.chainId,
      executorId: executor.id,
      task: turn.resume ? envelope : composeInstruction({
        memory: this.memory.pack(),
        envelope,
      }),
      clientRequestId: `turn-${bubble.id}`,
      ...(context ? { context } : {}),
      ...(turn.resume ? { continue: true } : {}),
    };
    this.store.updateBubble(bubble.id, { start_request: JSON.stringify(request) });
    return request;
  }

  private noteApplyWait(run: RunRecord, error: unknown): void {
    const detail = error instanceof Error && error.message ? error.message : "连接中断";
    const line = `${APPLY_WAIT_NOTE}：${detail}`;
    if (run.bubble_id) {
      const bubble = this.store.bubble(run.bubble_id);
      if (bubble && bubble.turn_state !== "done") this.store.updateBubble(bubble.id, { note: line });
    }
    if (run.task_id) this.store.updateTask(run.task_id, { status_line: line });
    if (run.role !== "front") return;
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "pending") continue;
      const saved = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
      const chainId = saved?.chainId ?? this.store.meta("front_chain");
      if (chainId === run.chain_id) this.store.updateBubble(bubble.id, { note: "等上一轮结果写完" });
    }
  }

  private frontTurn(executor: ExecutorChoice | null): { chainId: string; resume: boolean } | null {
    const chainId = this.store.meta("front_chain");
    if (!chainId) return null;
    const day = chainDay(this.now());
    const turns = this.store.runs().filter((run) => run.role === "front" && run.chain_id === chainId).length;
    const opened = this.store.meta("front_chain_day");
    if (turns > 0 && (turns >= FRONT_TURN_LIMIT || opened !== day)) {
      const next = `front-${this.createId()}`;
      this.store.setMeta("front_chain", next);
      this.store.setMeta("front_chain_day", day);
      return { chainId: next, resume: false };
    }
    if (opened !== day) this.store.setMeta("front_chain_day", day);
    return { chainId, resume: Boolean(executor?.continue) && turns > 0 };
  }

  private async steerOrQueue(active: RunRecord): Promise<void> {
    const bound = this.executors.find((item) => item.id === active.executor_id);
    if (!bound?.steer) {
      this.markWaiting(active.run_id);
      return;
    }
    for (;;) {
      const current = this.store.runs().find((run) => run.run_id === active.run_id);
      if (!current || TERMINAL.has(current.status)) return;
      const next = this.store.nextPending();
      if (!next || (next.steer_run_id === current.run_id && next.note === NEXT_TURN_NOTE)) return;
      const requestId = next.client_request_id ?? `steer-${next.id}`;
      this.store.updateBubble(next.id, {
        client_request_id: requestId,
        steer_run_id: current.run_id,
      });
      try {
        const receipt = await this.step(() => this.kernel.steerRun(current.run_id, {
          text: next.body,
          clientRequestId: requestId,
        }));
        this.applySteer(next.id, receipt);
        if (receipt.status !== "delivered") return;
      } catch (error) {
        if (error instanceof KernelRequestError && error.code === "steer_unsupported") {
          this.markWaiting(current.run_id);
          return;
        }
        this.store.updateBubble(next.id, { turn_state: "held", note: CHECKING_NOTE });
        return;
      }
    }
  }

  private markWaiting(runId: string): void {
    const blocked = new Set(this.store.blockedPending().map((item) => item.id));
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "pending" || blocked.has(bubble.id)) continue;
      this.store.updateBubble(bubble.id, { note: NEXT_TURN_NOTE, steer_run_id: runId });
    }
  }

  private applySteer(bubbleId: string, receipt: InputReceipt): void {
    if (receipt.status === "delivered") {
      this.store.updateBubble(bubbleId, { turn_state: "done", note: null });
      return;
    }
    if (receipt.status === "rejected") {
      this.store.updateBubble(bubbleId, { turn_state: "pending", note: NEXT_TURN_NOTE });
      return;
    }
    this.store.updateBubble(bubbleId, { turn_state: "held", note: CHECKING_NOTE });
  }

  private pendingEmptyNotice(run: RunRecord): boolean {
    return run.role === "front"
      && run.status === "completed"
      && run.applied === 1
      && this.store.bubble(`b-${run.run_id}-empty`) !== null;
  }

  /**
   * Project a result item appended after this run was sealed. The terminal
   * summary is not read again: changing it is not an append-only fact.
   * This never calls startRun.
   */
  private async reconcileSealedEmpty(run: RunRecord): Promise<void> {
    let snapshot: RunSnapshot;
    try {
      snapshot = await this.step(() => this.kernel.getRun(run.run_id));
    } catch (error) {
      if (error instanceof KernelRequestError && error.httpStatus === 404) return;
      throw error;
    }
    if (snapshot.status !== "completed") return;
    this.rememberSource(run.run_id, snapshot.source_thread_id);
    const caughtUp = await this.pullItems(run);
    const latest = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
    const summary = latest.summary ?? "";
    if (!summary.trim() || !caughtUp) {
      this.showEmptyResult(latest);
      return;
    }
    if (latest.apply_cursor !== 0) this.store.updateRun(run.run_id, { apply_cursor: 0 });
    const refreshed = this.store.runs().find((item) => item.run_id === run.run_id) ?? latest;
    await this.applyText(refreshed, summary);
    const visible = parseAgentText(summary).some((action) =>
      action.type === "say" || action.type === "ask" || action.type === "send" || action.type === "task");
    const cited = this.evidenceIds(run.run_id);
    const waiting = cited.some((id) => !this.store.bubble(sourceMessageId(id)));
    if (visible && !waiting) {
      this.clearEmptyResult(run.run_id);
      this.clearUnresolved(run.run_id);
    }
  }

  /**
   * The kernel kept this run open because output is not proven.
   * Continue and leave stop that hold without starting the same task again.
   */
  async releaseUnresolved(cardId: string): Promise<void> {
    await this.enqueue(() => this.settleUnresolved(cardId, "released"));
  }

  async leaveUnresolved(cardId: string): Promise<void> {
    await this.enqueue(() => this.settleUnresolved(cardId, "left"));
  }

  private async settleUnresolved(cardId: string, choice: "released" | "left"): Promise<void> {
    const run = this.openUnresolvedRun(cardId);
    if (!run || this.stopping.has(run.run_id)) return;
    this.stopping.add(run.run_id);
    this.saveUnresolved(run.run_id, { requested: choice, notice: "正在结束这一轮" });
    try {
      const stopped = await this.step(() => this.kernel.stopRun(run.run_id));
      if (!TERMINAL.has(stopped.status)) {
        this.saveUnresolved(run.run_id, { notice: "已请求结束，等执行器确认" });
        return;
      }
      this.settleRequested(run.run_id, stopped.status);
    } catch {
      this.saveUnresolved(run.run_id, { requested: null, notice: "暂时没能结束这一轮，可以再试一次" });
    } finally {
      this.stopping.delete(run.run_id);
    }
  }

  /** Apply the user's continue or leave once the kernel says the run stopped. */
  private settleRequested(runId: string, status: string): boolean {
    const card = this.store.card(`card-${runId}-unresolved`);
    const run = this.store.runs().find((item) => item.run_id === runId);
    if (!card || !run) return false;
    const payload = JSON.parse(card.payload) as { requested?: unknown };
    if (payload.requested !== "released" && payload.requested !== "left") return false;
    this.store.updateRun(runId, { status, output_state: payload.requested });
    if (run.bubble_id) this.store.setTurn(run.bubble_id, "done");
    this.showUnresolved({ ...run, status, output_state: payload.requested });
    return true;
  }

  private saveUnresolved(runId: string, patch: { requested?: string | null; notice?: string | null }): void {
    const card = this.store.card(`card-${runId}-unresolved`);
    if (!card) return;
    const payload = JSON.parse(card.payload) as Record<string, unknown>;
    if (patch.requested !== undefined) payload.requested = patch.requested;
    if (patch.notice !== undefined) payload.notice = patch.notice;
    this.store.updateCard(card.id, { payload: JSON.stringify(payload) });
  }

  private openUnresolvedRun(cardId: string): RunRecord | null {
    const card = this.store.card(cardId);
    if (!card || card.type !== "source" || !card.run_id) return null;
    const payload = JSON.parse(card.payload) as { output?: unknown; requested?: unknown };
    if (payload.output !== "unresolved") return null;
    const run = this.store.runs().find((item) => item.run_id === card.run_id);
    if (!run || TERMINAL.has(run.status) || RELEASED.has(run.output_state ?? "")) return null;
    return run;
  }

  private pendingEmptyRun(run: RunRecord): boolean {
    return run.role === "front" && run.status === "completed" && run.applied === 1 && !run.summary?.trim() && !!run.bubble_id;
  }

  private showEmptyResult(run: RunRecord): void {
    const request = run.bubble_id ? this.store.bubble(run.bubble_id) : null;
    if (!request) return;
    const label = request.body.length > 80 ? `${request.body.slice(0, 80)}…` : request.body;
    const thread = run.source_thread_id?.trim() || "";
    const body = thread
      ? `之前的任务「${label}」已结束，但没有收到可显示的结果。原会话是 ${thread}。结果仍未恢复，不会重新执行。`
      : `之前的任务「${label}」已结束，但没有收到可显示的结果。运行 ${run.run_id} 还没有可打开的原会话。结果仍未恢复，不会重新执行。`;
    const bubbleId = `b-${run.run_id}-empty`;
    this.clearUnresolved(run.run_id);
    const bubble = this.system("card", body, null, bubbleId);
    if (bubble.body !== body) this.store.updateBubble(bubble.id, { body });
    const cardId = `card-${run.run_id}-empty`;
    const payload = JSON.stringify({ thread_id: thread || null, run_id: run.run_id });
    if (!this.store.card(cardId)) {
      this.store.insertCard({
        id: cardId,
        bubble_id: bubble.id,
        type: "source",
        status: "open",
        run_id: run.run_id,
        question_id: null,
        client_request_id: null,
        payload,
      });
      return;
    }
    this.store.updateCard(cardId, { payload });
  }

  private clearEmptyResult(runId: string): void {
    this.store.deleteCard(`card-${runId}-empty`);
    this.store.deleteBubble(`b-${runId}-empty`);
  }

  private showUnresolved(run: RunRecord): void {
    const thread = run.source_thread_id?.trim() || "";
    const unproven = run.activity_state === "failed" ? "这一轮没有完成，结果尚未确认。" : "结果尚未确认。";
    const where = thread ? `原会话是 ${thread}。` : `运行 ${run.run_id} 没有可打开的原会话。`;
    const body = run.output_state === "left"
      ? `已退出。${where}不会重新执行。`
      : run.output_state === "released"
        ? `结果仍未确认，已先继续。${where}不会重新执行。`
        : run.output_state === "closed"
          ? `这一轮已结束，结果没有确认。${where}不会重新执行。`
          : thread
            ? `${unproven}原会话是 ${thread}。不会重新执行。`
            : `${unproven}运行 ${run.run_id} 还没有可打开的原会话。不会重新执行。`;
    const bubbleId = `b-${run.run_id}-unresolved`;
    const bubble = this.system("card", body, null, bubbleId);
    if (bubble.body !== body) this.store.updateBubble(bubble.id, { body });
    const cardId = `card-${run.run_id}-unresolved`;
    const open = run.output_state === "unresolved";
    const previous = this.store.card(cardId);
    const kept = previous && open ? JSON.parse(previous.payload) as Record<string, unknown> : {};
    const payload = JSON.stringify({
      thread_id: thread || null,
      run_id: run.run_id,
      output: open ? "unresolved" : run.output_state,
      failed: run.activity_state === "failed",
      ...(open && kept.requested ? { requested: kept.requested } : {}),
      ...(open && kept.notice ? { notice: kept.notice } : {}),
    });
    if (!this.store.card(cardId)) {
      this.store.insertCard({
        id: cardId,
        bubble_id: bubble.id,
        type: "source",
        status: "open",
        run_id: run.run_id,
        question_id: null,
        client_request_id: null,
        payload,
      });
      return;
    }
    this.store.updateCard(cardId, { payload });
  }

  private clearUnresolved(runId: string): void {
    this.store.deleteCard(`card-${runId}-unresolved`);
    this.store.deleteBubble(`b-${runId}-unresolved`);
  }

  private rememberSource(runId: string, threadId: string | undefined): void {
    const thread = threadId?.trim();
    if (!thread) return;
    const current = this.store.runs().find((run) => run.run_id === runId);
    if (!current || current.source_thread_id === thread) return;
    this.store.updateRun(runId, { source_thread_id: thread });
  }

  /** A stopped task keeps the run record and drops every late product action. */
  private taskStopped(run: RunRecord): boolean {
    if (!run.task_id) return false;
    const task = this.store.task(run.task_id);
    return task?.status === "stopped" || task?.status === "stopping";
  }

  /** A verified result item is the answer. The run can still be open. */
  private async projectOpenResult(run: RunRecord): Promise<void> {
    const latest = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
    const summary = latest.summary?.trim() ? latest.summary : "";
    if (!summary || latest.applied) return;
    await this.applyText(latest, summary);
    if (parseAgentText(summary).some((action) =>
      action.type === "say" || action.type === "ask" || action.type === "send" || action.type === "task")) {
      this.clearUnresolved(run.run_id);
    }
    this.projectLaterMessages(this.store.runs().find((item) => item.run_id === run.run_id) ?? latest);
  }

  private projectLaterMessages(run: RunRecord): void {
    const texts = readLaterMessages(run.more_messages);
    texts.forEach((text, index) => {
      const id = `b-${run.run_id}-m${index}`;
      const existing = this.store.bubble(id);
      if (!existing) this.system("text", text, null, id);
      else if (existing.body !== text) this.store.updateBubble(id, { body: text });
    });
  }

  /** A user already continued or left. A later verified result can still be shown once. */
  private async projectReleased(run: RunRecord): Promise<void> {
    if (run.applied) return;
    const caughtUp = await this.pullItems(run);
    const latest = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
    const summary = latest.summary?.trim() ? latest.summary : "";
    if (!summary || !caughtUp) return;
    await this.applyText(latest, summary);
    if (parseAgentText(summary).some((action) =>
      action.type === "say" || action.type === "ask" || action.type === "send" || action.type === "task")) {
      this.clearUnresolved(run.run_id);
    }
    this.store.updateRun(run.run_id, { applied: 1 });
    const finished = this.store.runs().find((item) => item.run_id === run.run_id) ?? latest;
    this.finishRun(finished);
  }

  private async observe(snapshot: RunSnapshot): Promise<void> {
    const local = this.store.runs().find((run) => run.run_id === snapshot.run_id);
    if (!local) return;
    if (RELEASED.has(local.output_state ?? "")) {
      await this.projectReleased(local);
      return;
    }
    const terminalSummary = TERMINAL.has(snapshot.status) ? snapshot.summary?.trim() : "";
    this.store.updateRun(local.run_id, {
      status: snapshot.status,
      ...(terminalSummary ? { summary: terminalSummary } : {}),
    });
    if (terminalSummary) local.summary = terminalSummary;
    const caughtUp = await this.pullItems(local);
    const stopped = this.taskStopped(local);
    this.rememberSource(local.run_id, snapshot.source_thread_id);
    const sourced = this.store.runs().find((run) => run.run_id === local.run_id) ?? local;
    if (!stopped) this.syncQuestions(sourced, snapshot.questions);
    const held = this.store.runs().find((run) => run.run_id === local.run_id);
    if (held && !TERMINAL.has(held.status) && held.role === "front") {
      if (held.output_state === "unresolved" && held.activity_state !== "working" && !held.summary?.trim()) {
        this.showUnresolved(held);
      } else this.clearUnresolved(held.run_id);
      if (caughtUp && !held.applied && held.summary?.trim()) await this.projectOpenResult(held);
    }
    if (!TERMINAL.has(snapshot.status) || local.applied) return;
    if (held?.output_state === "unresolved" && !held.summary?.trim() && held.role === "front") {
      if (this.settleRequested(held.run_id, snapshot.status)) return;
      if (snapshot.status !== "completed") {
        this.store.updateRun(held.run_id, { output_state: "closed" });
        this.showUnresolved({ ...held, status: snapshot.status, output_state: "closed" });
      }
    }
    if (!caughtUp) {
      if (local.bubble_id) this.store.updateBubble(local.bubble_id, { note: "正在同步运行结果" });
      return;
    }
    const latest = this.store.runs().find((run) => run.run_id === local.run_id) ?? local;
    const summary = snapshot.summary?.trim() ? snapshot.summary : latest.summary ?? "";
    if (!stopped && snapshot.status === "completed" && !summary.trim() && local.role === "front") {
      const current = this.store.runs().find((run) => run.run_id === local.run_id) ?? local;
      this.rememberSource(local.run_id, snapshot.source_thread_id);
      this.showEmptyResult(this.store.runs().find((run) => run.run_id === local.run_id) ?? current);
    }
    if (!stopped) await this.applyText(local, summary);
    if (parseAgentText(summary).some((action) =>
      action.type === "say" || action.type === "ask" || action.type === "send" || action.type === "task")) {
      this.clearUnresolved(local.run_id);
    }
    this.projectLaterMessages(this.store.runs().find((run) => run.run_id === local.run_id) ?? local);
    const finished = this.store.runs().find((run) => run.run_id === local.run_id) ?? local;
    this.finishRun(finished);
    this.store.updateRun(local.run_id, { applied: 1, status: snapshot.status });
    if (local.parser_version === 1 && snapshot.status === "completed") this.recoverHiddenPlainReplies();
  }

  private syncQuestions(run: RunRecord, questions: RunQuestion[]): void {
    const open = new Set(questions.map((question) => question.question_id));
    const liveItems = new Map<string, Set<string>>();
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    for (const question of questions) {
      const items = questionItems({ items: question.items, prompt: question.prompt, options: question.options });
      liveItems.set(question.question_id, new Set(items.map((item) => item.id)));
      const existing = this.store.cards().filter((card) =>
        card.type === "question" && card.run_id === run.run_id && card.question_id === question.question_id
      );
      const bundled = existing.some((card) => this.readQuestion(card).items.length > 1);
      const unnamed = items.some((item) => !item.id || item.read_only);
      const threadId = run.source_thread_id?.trim() || undefined;
      if (existing.length > 0) this.noteQuestionThread(existing, threadId);
      if (bundled || unnamed || items.length <= 1) {
        if (existing.length > 0) continue;
        this.openQuestionCard(
          run,
          task,
          question,
          items,
          task ? `${task.title}需要你确认` : (question.prompt || "需要你回答"),
          undefined,
          threadId,
        );
        continue;
      }
      items.forEach((item, index) => {
        if (existing.some((card) => this.readQuestion(card).items[0]?.id === item.id)) return;
        this.openQuestionCard(
          run,
          task,
          question,
          [item],
          task ? `${task.title}需要你确认` : (item.prompt || "需要你回答"),
          index,
          threadId,
        );
      });
    }
    for (const card of this.store.cards()) {
      if (card.run_id !== run.run_id || card.status !== "open" || !card.question_id) continue;
      if (!open.has(card.question_id)) {
        this.store.updateCard(card.id, { status: "expired" });
        continue;
      }
      const items = this.readQuestion(card).items;
      const live = liveItems.get(card.question_id);
      if (items.length === 1 && live && !live.has(items[0]?.id ?? "")) {
        this.store.updateCard(card.id, { status: "expired" });
      }
    }
  }

  private openQuestionCard(
    run: RunRecord,
    task: { id: string; title: string } | undefined,
    question: RunQuestion,
    items: ReturnType<typeof questionItems>,
    body: string,
    ordinal?: number,
    threadId?: string,
  ): void {
    const bubble = this.system("card", body, task?.id ?? null);
    this.store.insertCard({
      id: `card-${this.createId()}`,
      bubble_id: bubble.id,
      type: "question",
      status: "open",
      run_id: run.run_id,
      question_id: question.question_id,
      client_request_id: null,
      payload: JSON.stringify({
        source: "run",
        task_id: task?.id ?? null,
        chain_id: run.chain_id,
        notice: null,
        prompt: question.prompt,
        options: question.options,
        items,
        ...(threadId ? { thread_id: threadId } : {}),
        ...(ordinal !== undefined ? { ordinal } : {}),
      }),
    });
  }

  /** A session learned after the card opened still belongs on that card. */
  private noteQuestionThread(cards: readonly CardRecord[], threadId: string | undefined): void {
    if (!threadId) return;
    for (const card of cards) {
      const raw = JSON.parse(card.payload) as { thread_id?: string };
      if (raw.thread_id === threadId) continue;
      this.saveQuestion(card.id, { thread_id: threadId });
    }
  }

  /** Cards that share one host question. A single card stays a group of one. */
  private orderedQuestionGroup(card: CardRecord): CardRecord[] {
    if (!card.run_id || !card.question_id) return [card];
    const group = this.store.cards().filter((item) =>
      item.type === "question" && item.run_id === card.run_id && item.question_id === card.question_id
    );
    const cards = group.length > 0 ? group : [card];
    return [...cards].sort((left, right) => this.cardOrdinal(left) - this.cardOrdinal(right) || left.id.localeCompare(right.id));
  }

  private cardOrdinal(card: CardRecord): number {
    const raw = JSON.parse(card.payload) as { ordinal?: unknown };
    return typeof raw.ordinal === "number" ? raw.ordinal : 0;
  }

  private async applyText(run: RunRecord, summary: string): Promise<void> {
    const actions = run.parser_version === 1 ? parseLegacyAgentText(summary) : parseAgentText(summary);
    for (let index = 0; index < actions.length; index += 1) {
      const current = this.store.runs().find((item) => item.run_id === run.run_id);
      if (!current || current.apply_cursor > index) continue;
      const action = actions[index];
      if (action) await this.applyAction(run, action, index);
    }
  }

  private async applyAction(run: RunRecord, action: AgentAction, index: number): Promise<void> {
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    if (task && (task.status === "stopped" || task.status === "stopping")) {
      this.advance(run.run_id, index);
      return;
    }
    const stepId = `${run.run_id}-${index}`;
    if (action.type === "quiet" || action.type === "note") {
      this.store.transaction(() => {
        if (task && task.status !== "stopped" && task.status !== "stopping") {
          this.store.updateTask(task.id, {
            status_line: action.type === "quiet" ? "无新内容" : action.text,
          });
        }
        this.advance(run.run_id, index);
      });
      return;
    }
    if (action.type === "say") {
      const origin = task?.origin_bubble_id
        ? this.store.bubbles().find((item) => item.id === task.origin_bubble_id)
        : undefined;
      const body = origin ? `${action.text}\n\n关于「${origin.body}」` : action.text;
      const linked = index === 0 ? this.linkedEntryId(run.run_id) : null;
      this.store.transaction(() => {
        if (linked) this.adoptLinkedAnswer(run, linked, body);
        else this.system("text", body, task?.id ?? null, `b-${stepId}`);
        if (linked) this.clearEmptyResult(run.run_id);
        this.advance(run.run_id, index);
      });
      return;
    }
    if (action.type === "remember") {
      if (!this.store.bubble(`b-${stepId}`)) this.rememberOnce(action.kind, action.text, this.now());
      this.store.transaction(() => {
        this.system("memory", `已记住：${action.text}`, null, `b-${stepId}`);
        this.advance(run.run_id, index);
      });
      return;
    }
    if (action.type === "ask" || action.type === "send") {
      this.store.transaction(() => {
        const bubble = this.system(
          "card",
          action.type === "ask"
            ? (task ? `${task.title}需要你确认` : action.question)
            : `发给 ${action.threadId}`,
          action.type === "ask" ? (task?.id ?? null) : null,
          `b-${stepId}`,
        );
        const cardId = `card-${stepId}`;
        if (!this.store.card(cardId)) {
          this.store.insertCard({
            id: cardId,
            bubble_id: bubble.id,
            type: action.type === "ask" ? "question" : "send",
            status: "open",
            run_id: run.run_id,
            question_id: null,
            client_request_id: null,
            payload: JSON.stringify(action.type === "ask"
              ? {
                source: "protocol",
                task_id: task?.id ?? null,
                chain_id: run.chain_id,
                notice: null,
                items: [protocolQuestion(action.question, action.options)],
              }
              : { thread_id: action.threadId, text: action.text }),
          });
        }
        this.advance(run.run_id, index);
      });
      return;
    }
    const taskId = `task-${stepId}`;
    const chainId = `task-chain-${stepId}`;
    if (!this.store.task(taskId)) {
      this.store.insertTask({
        id: taskId,
        title: action.title,
        chain_id: chainId,
        origin_bubble_id: run.bubble_id,
        status: "running",
        status_line: "进行中",
        run_id: null,
        start_request: null,
      });
    }
    const saved = this.store.task(taskId);
    if (saved?.status === "failed" || saved?.status === "stopped" || saved?.status === "stopping") {
      this.advance(run.run_id, index);
      return;
    }
    if (saved?.run_id && this.store.runs().some((item) => item.run_id === saved.run_id)) {
      this.advance(run.run_id, index);
      return;
    }
    const request = this.taskStart(taskId, chainId, action);
    if (!request) {
      this.store.updateTask(taskId, { status: "failed", status_line: "没有能执行的执行器" });
      this.advance(run.run_id, index);
      return;
    }
    try {
      const started = await this.step(() => this.kernel.startRun(request));
      const taskNow = this.store.task(taskId);
      if (taskNow && (taskNow.status === "stopped" || taskNow.status === "stopping")) {
        await this.keepStopped(taskId, started);
        this.advance(run.run_id, index);
        return;
      }
      this.store.transaction(() => {
        if (!this.store.runs().some((item) => item.run_id === started.run_id)) {
          this.rememberRun(started, "task", null, taskId);
        }
        this.store.updateTask(taskId, { run_id: started.run_id, status: "running", status_line: "进行中" });
        this.advance(run.run_id, index);
      });
    } catch (error) {
      if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
        this.store.transaction(() => {
          this.store.updateTask(taskId, {
            status: "failed",
            status_line: error.message || "任务没有开始",
          });
          this.advance(run.run_id, index);
        });
        return;
      }
      throw error;
    }
  }

  /**
   * Save the first start before sending it. A later retry uses that copy,
   * even if memory or the selected executor has changed.
   */
  private taskStart(
    taskId: string,
    chainId: string,
    action: Extract<AgentAction, { type: "task" }>,
  ): StartRunInput | null {
    const saved = this.store.task(taskId);
    const stored = saved?.start_request ? parseStartRequest(saved.start_request) : null;
    if (stored) return stored;
    const executor = selectExecutor(this.executors, this.store.meta("executor_id") ?? undefined);
    if (!executor) return null;
    const request: StartRunInput = {
      chainId,
      executorId: executor.id,
      task: composeInstruction({
        memory: this.memory.pack(),
        envelope: `任务：${action.title}\n${action.instruction}`,
      }),
      clientRequestId: `task-${taskId}`,
    };
    this.store.updateTask(taskId, { start_request: JSON.stringify(request) });
    return request;
  }

  /** Commit one summary action. A crash before this leaves the run unapplied. */
  private advance(runId: string, index: number): void {
    const current = this.store.runs().find((run) => run.run_id === runId);
    if (!current || current.apply_cursor > index) return;
    this.store.updateRun(runId, { apply_cursor: index + 1 });
  }

  private rememberOnce(kind: "about" | "rule" | "log", text: string, now: Date): void {
    const page = this.memory.page();
    const current = kind === "about" ? page.about : kind === "rule" ? page.rules : page.log;
    const line = kind === "log" ? `- ${text.trim()}` : text.trim();
    const last = current.split("\n").filter((item) => item.length > 0).at(-1);
    if (last === line) return;
    this.memory.remember(kind, text, now);
  }

  private rememberRun(snapshot: RunSnapshot, role: "front" | "task", bubbleId: string | null, taskId: string | null): void {
    this.store.insertRun({
      run_id: snapshot.run_id,
      chain_id: snapshot.chain_id,
      role,
      bubble_id: bubbleId,
      task_id: taskId,
      executor_id: snapshot.executor_id,
      status: snapshot.status,
      applied: 0,
      apply_cursor: 0,
      parser_version: 2,
      activity_seen: 0,
      activity_state: null,
      summary: snapshot.summary ?? null,
      source_thread_id: snapshot.source_thread_id ?? null,
      output_state: null,
      more_messages: null,
      last_item_at: null,
      items_cursor: 0,
    });
  }

  private async pullItems(run: RunRecord): Promise<boolean> {
    const page = await this.step(() => this.kernel.listItems(run.run_id, run.items_cursor));
    if (page.items.length > 0 && page.cursor <= run.items_cursor) throw new Error("运行条目游标没有推进");
    const summaries = page.items.flatMap((item) => {
      const summary = resultItemSummary(item);
      return summary ? [summary] : [];
    });
    const evidence = page.items.flatMap((item) => resultEvidenceIds(item));
    if (evidence.length > 0) this.rememberEvidence(run.run_id, evidence);
    const summary = summaries[0];
    const source = page.items.map(sourceThreadId).find((item) => item);
    const boundRequest = [...page.items].reverse().map(sourceRequestId).find((item) => item);
    if (boundRequest && this.store.meta(`prompt_request:${run.run_id}`) !== boundRequest) {
      this.store.setMeta(`prompt_request:${run.run_id}`, boundRequest);
    }
    const observed = page.items.some(transcriptShowsWork);
    const transcript = [...page.items].reverse().map(transcriptActivityState).find((item) => item);
    const claim = [...page.items].reverse().map(sourceClaim).find((item) => item);
    const activity = claim === "failed" && transcript !== "working" && transcript !== "awaiting_user"
      ? "failed"
      : transcript;
    const stored = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
    const unresolved = page.items.some(sourceOutputUnresolved)
      && !summary
      && !stored.summary?.trim()
      && !RELEASED.has(stored.output_state ?? "");
    const activityChanged = !!activity && activity !== stored.activity_state;
    const adopted = stored.summary?.trim() ? stored.summary : summary;
    const more = laterMessages(stored.summary, stored.more_messages, summaries);
    const newest = latestItemTime(page.items, stored.last_item_at);
    if (page.cursor !== run.items_cursor || (observed && !run.activity_seen) || activityChanged || (summary && !run.summary?.trim()) || (source && source !== run.source_thread_id) || unresolved || more !== undefined || newest !== undefined) {
      this.store.updateRun(run.run_id, {
        items_cursor: page.cursor,
        ...(summary && !stored.summary?.trim() ? { summary: adopted } : {}),
        ...(source && source !== run.source_thread_id ? { source_thread_id: source } : {}),
        ...(observed ? { activity_seen: 1 } : {}),
        ...(activityChanged ? { activity_state: activity } : {}),
        ...(unresolved ? { output_state: "unresolved" } : {}),
        ...(more !== undefined ? { more_messages: more } : {}),
        ...(newest !== undefined ? { last_item_at: newest } : {}),
      });
      if (newest !== undefined) run.last_item_at = newest;
      run.items_cursor = page.cursor;
      if (observed) run.activity_seen = 1;
      if (activityChanged) run.activity_state = activity ?? null;
      if (summary && !stored.summary?.trim()) run.summary = adopted ?? null;
      if (source && source !== run.source_thread_id) run.source_thread_id = source;
      if (unresolved) run.output_state = "unresolved";
      if (more !== undefined) run.more_messages = more;
    }
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    if (task && task.status === "running") {
      const line = progressLine(page.items);
      if (line) this.store.updateTask(task.id, { status_line: line });
    }
    // The kernel returns at most 100 items; a full page may have a successor.
    return page.items.length < 100;
  }

  private finishRun(run: RunRecord): void {
    if (run.bubble_id) this.store.setTurn(run.bubble_id, "done");
    if (!run.task_id) return;
    const task = this.store.tasks().find((item) => item.id === run.task_id);
    if (!task || (task.status !== "running" && task.status !== "stopping")) return;
    if (task.status === "stopping") {
      const current = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
      this.store.updateTask(task.id, {
        status: "stopped",
        status_line: finishedStopLine(current.status),
      });
      return;
    }
    const waiting = this.store.cards().some((card) => {
      if (card.type !== "question" || card.run_id !== run.run_id) return false;
      if (card.status !== "open" && card.status !== "continuing") return false;
      return this.readQuestion(card).source === "protocol";
    });
    if (waiting) {
      this.store.updateTask(task.id, { status_line: "等你回复" });
      return;
    }
    this.store.updateTask(task.id, { status: "done" });
  }

  /** A send that has entered submitting stays there until the channel answers. Cancel no longer applies. */
  private async resumeSends(): Promise<void> {
    for (const card of this.store.cards()) {
      if (card.type !== "send") continue;
      if (card.status !== "submitting" && card.status !== "checking") continue;
      if (this.sendAwaitingReview(card)) continue;
      await this.deliverSend(card.id);
    }
  }

  private async deliverSend(cardId: string): Promise<void> {
    if (this.sending.has(cardId)) return;
    const card = this.store.card(cardId);
    if (!card || card.type !== "send") return;
    if (card.status !== "submitting" && card.status !== "checking") return;
    if (this.sendAwaitingReview(card)) return;
    const payload = JSON.parse(card.payload) as { thread_id?: string; text?: string };
    if (!payload.thread_id || !payload.text) throw new AgentError("发送草稿不完整");
    const requestId = card.client_request_id ?? `send-${card.id}`;
    const threadId = payload.thread_id;
    const text = payload.text;
    if (!card.client_request_id) this.store.updateCard(card.id, { client_request_id: requestId });
    this.sending.add(card.id);
    try {
      await this.step(() => this.kernel.sendReply({
        threadId,
        text,
        clientRequestId: requestId,
      }));
      const current = this.store.card(card.id);
      if (current && (current.status === "submitting" || current.status === "checking")) {
        this.store.updateCard(card.id, { status: "done" });
        this.savePayload(card.id, { notice: null });
      }
    } catch (error) {
      this.settleSendError(card.id, error);
    } finally {
      this.sending.delete(card.id);
    }
  }

  private settleSendError(cardId: string, error: unknown): void {
    const current = this.store.card(cardId);
    if (!current || current.status === "done" || current.status === "cancelled") return;
    if (error instanceof KernelRequestError && UNCONFIRMED_SEND.has(error.code)) {
      this.store.updateCard(cardId, { status: "checking" });
      this.savePayload(cardId, { notice: SEND_UNCONFIRMED_NOTE, review: true });
      return;
    }
    if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
      this.store.updateCard(cardId, { status: "failed" });
      this.savePayload(cardId, { notice: null, review: false });
      this.system("text", `发送失败：${error.message || "发送没有被接受"}`);
      return;
    }
    this.store.updateCard(cardId, { status: "checking" });
    this.savePayload(cardId, { notice: "发送结果还没确认，正在重试", review: false });
  }

  /** A journal written before the process stopped becomes a normal message on the next poll. */
  private importOutgoing(): void {
    const staged = readOutgoing(this.dataDir);
    const missing = staged.filter((item) => !this.store.bubbleByClient(item.clientId));
    if (missing.length > 0) {
      this.store.transaction(() => {
        for (const item of missing) {
          if (this.store.bubbleByClient(item.clientId)) continue;
          this.store.insertBubble(this.userBubble(item.text, item.clientId, this.nextUserSeq()));
          this.followUp = true;
        }
      });
    }
    if (staged.some((item) => this.store.bubbleByClient(item.clientId))) this.dropCommittedOutgoing();
  }

  private dropCommittedOutgoing(): void {
    try {
      dropStoredOutgoing(this.dataDir, (clientId) => this.store.bubbleByClient(clientId) != null);
    } catch {
      // The committed rows stay authoritative. A later poll retries the cleanup.
    }
  }

  /** An unsent question closes. A follow-up that was about to start does not stay “正在继续”. */
  private releaseStoppedQuestions(taskId: string, runId: string): void {
    for (const card of this.store.cards()) {
      if (card.type !== "question" || !this.questionBelongsTo(card, taskId, runId)) continue;
      if (card.status === "open") {
        this.store.updateCard(card.id, { status: "expired" });
        this.saveQuestion(card.id, { notice: "任务已停止，这道题不用再答" });
      } else if (card.status === "continuing") {
        this.store.updateCard(card.id, { status: "done" });
        this.saveQuestion(card.id, { notice: "任务已停止，不再继续" });
      }
    }
  }

  private questionBelongsTo(card: CardRecord, taskId: string, runId: string): boolean {
    if (card.run_id === runId) return true;
    return this.readQuestion(card).task_id === taskId;
  }

  private onStoppedTask(card: CardRecord): boolean {
    const taskId = this.readQuestion(card).task_id
      ?? (card.run_id ? this.store.runs().find((run) => run.run_id === card.run_id)?.task_id : null);
    if (!taskId) return false;
    const task = this.store.task(taskId);
    return task?.status === "stopping" || task?.status === "stopped";
  }

  /** The channel already said this attempt cannot be settled by sending it again. */
  private sendAwaitingReview(card: CardRecord): boolean {
    const payload = JSON.parse(card.payload) as { review?: boolean };
    return payload.review === true;
  }

  private nextUserSeq(): number {
    const seqs = this.store.bubbles()
      .filter((item) => item.role === "user" && item.seq != null)
      .map((item) => item.seq!);
    return seqs.length === 0 ? 1 : Math.max(...seqs) + 1;
  }

  private applyReceipt(cardId: string, receipt: AnswerReceipt): void {
    if (receipt.status === "accepted") {
      const card = this.store.card(cardId);
      const group = card ? this.orderedQuestionGroup(card) : [];
      for (const item of group.length > 0 ? group : [{ id: cardId }]) {
        this.store.updateCard(item.id, { status: "done" });
        this.saveQuestion(item.id, { notice: null });
      }
      return;
    }
    if (receipt.status === "rejected") {
      const card = this.store.card(cardId);
      if (card && this.onStoppedTask(card)) {
        this.store.updateCard(cardId, { status: "expired" });
        this.saveQuestion(cardId, { notice: "任务已停止，这道题不用再答" });
        return;
      }
      this.store.updateCard(cardId, { status: "open", client_request_id: null });
      this.saveQuestion(cardId, { notice: "回答没有被接受，可以修改后再提交" });
      return;
    }
    this.store.updateCard(cardId, { status: "checking" });
    this.saveQuestion(cardId, { notice: null });
  }

  private settleAnswerError(cardId: string, error: unknown): void {
    if (error instanceof KernelRequestError && (
      error.code === "question_closed" || error.code === "run_not_answerable"
    )) {
      this.store.updateCard(cardId, { status: "expired" });
      this.saveQuestion(cardId, { notice: error.message });
      return;
    }
    if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
      const card = this.store.card(cardId);
      if (card && this.onStoppedTask(card)) {
        this.store.updateCard(cardId, { status: "expired" });
        this.saveQuestion(cardId, { notice: "任务已停止，这道题不用再答" });
        return;
      }
      this.store.updateCard(cardId, { status: "open", client_request_id: null });
      this.saveQuestion(cardId, { notice: error.message || "回答没有被接受" });
      return;
    }
    this.store.updateCard(cardId, { status: "checking" });
  }

  /** A text-protocol answer starts the next turn on the chain that asked. */
  private async continueProtocolAnswers(): Promise<void> {
    if (this.executors.length === 0) this.executors = await this.step(() => this.kernel.listExecutors());
    for (const card of this.store.cards()) {
      if (card.type !== "question" || card.status !== "continuing") continue;
      const payload = this.readQuestion(card);
      if (payload.source !== "protocol" || !payload.answer) continue;
      const origin = card.run_id
        ? this.store.runs().find((run) => run.run_id === card.run_id)
        : undefined;
      const chainId = payload.chain_id ?? origin?.chain_id ?? null;
      const taskId = payload.task_id ?? origin?.task_id ?? null;
      if (!chainId) continue;
      const task = taskId ? this.store.task(taskId) : null;
      if (task && (task.status === "stopping" || task.status === "stopped")) {
        this.store.updateCard(card.id, { status: "done" });
        this.saveQuestion(card.id, { notice: "任务已停止，不再继续" });
        continue;
      }
      const onChain = this.store.runs().filter((run) => run.chain_id === chainId);
      if (onChain.some((run) => !TERMINAL.has(run.status))) continue;
      if (this.chainPending(chainId)) {
        this.saveQuestion(card.id, { notice: APPLY_WAIT_NOTE });
        continue;
      }
      const executorId = origin?.executor_id ?? this.store.meta("executor_id");
      if (!executorId) continue;
      const requestId = card.client_request_id ?? `follow-${card.id}-${this.createId()}`;
      if (!card.client_request_id) this.store.updateCard(card.id, { client_request_id: requestId });
      const request = this.protocolStart(card.id, chainId, executorId, requestId, payload);
      try {
        const started = await this.step(() => this.kernel.startRun(request));
        const taskNow = taskId ? this.store.task(taskId) : null;
        if (taskId && taskNow && (taskNow.status === "stopped" || taskNow.status === "stopping")) {
          await this.keepStopped(taskId, started);
          this.store.updateCard(card.id, { status: "done" });
          this.saveQuestion(card.id, { notice: "任务已停止，不再继续" });
          continue;
        }
        if (!this.store.runs().some((run) => run.run_id === started.run_id)) {
          this.rememberRun(started, taskId ? "task" : "front", null, taskId);
        }
        if (taskId) {
          this.store.updateTask(taskId, {
            status: "running",
            status_line: "正在继续",
            run_id: started.run_id,
          });
        }
        this.store.updateCard(card.id, { status: "done" });
        this.saveQuestion(card.id, { notice: null });
        await this.observe(started);
      } catch (error) {
        if (error instanceof KernelRequestError && error.code === "chain_busy") continue;
        if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
          this.store.updateCard(card.id, { status: "open", client_request_id: null });
          this.savePayload(card.id, { start_request: null });
          this.saveQuestion(card.id, { notice: error.message || "这一轮没有继续" });
          continue;
        }
        const detail = error instanceof Error && error.message ? error.message : "连接中断";
        this.saveQuestion(card.id, { notice: `${START_WAIT_NOTE}：${detail}` });
      }
    }
  }

  private protocolStart(
    cardId: string,
    chainId: string,
    executorId: string,
    requestId: string,
    payload: QuestionPayload,
  ): StartRunInput {
    const card = this.store.card(cardId);
    const raw = card ? (JSON.parse(card.payload) as { start_request?: unknown }).start_request : null;
    const stored = typeof raw === "string" ? parseStartRequest(raw) : null;
    if (stored && stored.clientRequestId === requestId) return stored;
    const executor = this.executors.find((item) => item.id === executorId);
    const prior = this.store.runs().some((run) => run.chain_id === chainId);
    const resume = Boolean(executor?.continue) && prior;
    const envelope = protocolFollowUp(payload.items, payload.answer ?? []);
    const request: StartRunInput = {
      chainId,
      executorId,
      task: resume ? envelope : composeInstruction({ memory: this.memory.pack(), envelope }),
      clientRequestId: requestId,
      ...(resume ? { continue: true } : {}),
    };
    this.savePayload(cardId, { start_request: JSON.stringify(request) });
    return request;
  }

  private savePayload(cardId: string, patch: Record<string, unknown>): void {
    const card = this.store.card(cardId);
    if (!card) return;
    const current = JSON.parse(card.payload) as Record<string, unknown>;
    this.store.updateCard(cardId, { payload: JSON.stringify({ ...current, ...patch }) });
  }

  private readQuestion(card: CardRecord): QuestionPayload {
    const parsed = JSON.parse(card.payload) as Partial<QuestionPayload> & {
      question?: string;
      prompt?: string;
      options?: string[];
    };
    return {
      source: parsed.source === "protocol" ? "protocol" : "run",
      task_id: parsed.task_id ?? null,
      chain_id: parsed.chain_id ?? null,
      notice: parsed.notice ?? null,
      items: questionItems(parsed),
      ...(parsed.answer ? { answer: parsed.answer } : {}),
    };
  }

  private saveQuestion(cardId: string, patch: Partial<QuestionPayload>): void {
    const card = this.store.card(cardId);
    if (!card) return;
    const current = JSON.parse(card.payload) as Record<string, unknown>;
    this.store.updateCard(cardId, { payload: JSON.stringify({ ...current, ...patch }) });
  }

  private requireCard(id: string, type: CardRecord["type"]): CardRecord {
    const card = this.store.card(id);
    if (!card || card.type !== type) throw new AgentError("找不到这张卡片");
    return card;
  }

  private userBubble(body: string, clientId: string, seq: number | null): BubbleRecord {
    return {
      id: `b-${this.createId()}`,
      role: "user",
      kind: "text",
      body,
      client_id: clientId,
      task_id: null,
      turn_state: "pending",
      note: null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq,
      created_at: this.stamp(),
    };
  }

  private system(
    kind: BubbleRecord["kind"],
    body: string,
    taskId: string | null = null,
    id?: string,
  ): BubbleRecord {
    if (id) {
      const existing = this.store.bubble(id);
      if (existing) return existing;
    }
    const row: BubbleRecord = {
      id: id ?? `b-${this.createId()}`,
      role: kind === "handover" || kind === "memory" ? "system" : "agent",
      kind,
      body,
      client_id: null,
      task_id: taskId,
      turn_state: "done",
      note: null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: this.stamp(),
    };
    this.store.insertBubble(row);
    return row;
  }

  private stamp(): string {
    this.sequence += 1;
    return `${this.now().toISOString()}#${String(this.sequence).padStart(6, "0")}`;
  }

  private kick(): void {
    if (this.scheduled) return;
    this.scheduled = this.enqueue(async () => {
      try {
        do {
          this.followUp = false;
          await this.refreshOpenRuns();
        } while (this.followUp);
      } finally {
        this.scheduled = null;
        if (this.followUp) this.kick();
      }
    }).catch((error: unknown) => {
      console.error("agent poll failed", error);
    });
  }

  private async enqueue<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.gate;
    let release!: () => void;
    this.gate = new Promise((resolve) => { release = resolve; });
    await previous;
    this.releaseCurrent = release;
    try {
      return await work();
    } finally {
      const unlock = this.releaseCurrent ?? release;
      this.releaseCurrent = null;
      unlock();
    }
  }

  /** Let a stored message land while the executor call is still running. */
  private async step<T>(work: () => Promise<T>): Promise<T> {
    const unlock = this.releaseCurrent;
    if (!unlock) return work();
    this.releaseCurrent = null;
    unlock();
    try {
      return await work();
    } finally {
      const previous = this.gate;
      let release!: () => void;
      this.gate = new Promise((resolve) => { release = resolve; });
      await previous;
      this.releaseCurrent = release;
    }
  }
}

/** Keep the user's send order when a later message is stored first. */
function orderBubbles(rows: BubbleRecord[]): BubbleRecord[] {
  if (!rows.some((row) => row.seq != null)) return rows;
  const sequenced = rows
    .filter((row) => row.seq != null)
    .sort((left, right) => (left.seq! - right.seq!)
      || left.created_at.localeCompare(right.created_at)
      || left.id.localeCompare(right.id));
  const plain = rows.filter((row) => row.seq == null);
  const ordered: BubbleRecord[] = [];
  let index = 0;
  for (const bubble of plain) {
    while (index < sequenced.length && sequenced[index]!.created_at <= bubble.created_at) {
      ordered.push(sequenced[index]!);
      index += 1;
    }
    ordered.push(bubble);
  }
  while (index < sequenced.length) ordered.push(sequenced[index++]!);
  return ordered;
}

function sourceCursorKey(threadId: string): string {
  return `source_cursor:${threadId}`;
}

function chainDay(now: Date): string {
  const shifted = new Date(now.getTime() - 4 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(shifted);
}

function starterSuggestions(threads: Array<{ title: string }>): string[] {
  const title = threads.map((item) => cleanTitle(item.title)).find((item) => item);
  return [
    title ? `看看「${title}」最近在说什么` : "看看今天哪些会话在等你",
    "记住我的时区和工作时间",
    "有要发出去的消息，先给我确认",
  ];
}

function cleanTitle(value: string): string {
  const text = value.replace(/[「」\r\n]/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function sayTexts(summary: string): string[] {
  return parseAgentText(summary).flatMap((action) => action.type === "say" ? [action.text] : []);
}

/** Newer kernel item time on this page, or undefined when nothing moved forward. */
function latestItemTime(items: RunItemView[], stored: string | null): string | undefined {
  let newest = stored ?? undefined;
  for (const item of items) {
    if (!item.created_at || !Number.isFinite(Date.parse(item.created_at))) continue;
    if (!newest || Date.parse(item.created_at) > Date.parse(newest)) newest = item.created_at;
  }
  return newest && newest !== stored ? newest : undefined;
}

function readLaterMessages(stored: string | null): string[] {
  if (!stored) return [];
  try {
    const parsed = JSON.parse(stored) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function laterMessages(storedSummary: string | null, storedMore: string | null, incoming: string[]): string | undefined {
  const first = storedSummary?.trim() || incoming[0] || "";
  const known = new Set(sayTexts(first));
  const more: string[] = [];
  for (const text of readLaterMessages(storedMore)) {
    if (known.has(text)) continue;
    known.add(text);
    more.push(text);
  }
  for (const summary of incoming.slice(storedSummary?.trim() ? 0 : 1)) {
    for (const text of sayTexts(summary)) {
      if (known.has(text)) continue;
      known.add(text);
      more.push(text);
    }
  }
  const previous = readLaterMessages(storedMore);
  if (more.length === previous.length && more.every((text, index) => text === previous[index])) return undefined;
  return JSON.stringify(more);
}

function frontActivity(run: RunRecord, waiting: boolean): "pending" | "working" | "waiting" | "unresolved" | "ended" | "failed" {
  if (waiting || run.activity_state === "awaiting_user") return "waiting";
  if (run.activity_state === "working" || (!run.activity_state && run.activity_seen)) return "working";
  if (!run.summary?.trim() && run.activity_state === "failed") return "failed";
  if (!run.summary?.trim() && run.output_state === "unresolved") return "unresolved";
  if (run.activity_state === "ended") return "ended";
  return "pending";
}

function progressLine(items: RunItemView[]): string | undefined {
  const transcript = [...items].reverse().find((item) => item.kind === "transcript");
  if (!transcript) return undefined;
  const text = typeof transcript.body.text === "string" ? transcript.body.text.trim() : "";
  if (text) return text.length > 80 ? `${text.slice(0, 80)}…` : text;
  if (transcript.body.activity === "working") return "进行中";
  if (transcript.body.activity === "awaiting_user") return "等你回复";
  return undefined;
}

function parseStartRequest(raw: string): StartRunInput | null {
  let parsed: Partial<StartRunInput>;
  try {
    parsed = JSON.parse(raw) as Partial<StartRunInput>;
  } catch {
    return null;
  }
  if (!parsed.chainId || !parsed.executorId || !parsed.task || !parsed.clientRequestId) return null;
  const context = parseRecentConversationContext(parsed.context);
  if (context === null) return null;
  return {
    chainId: parsed.chainId,
    executorId: parsed.executorId,
    task: parsed.task,
    clientRequestId: parsed.clientRequestId,
    ...(context ? { context } : {}),
    ...(parsed.continue ? { continue: true } : {}),
  };
}

function remoteStopLine(value: string | undefined): string {
  if (value === "requested") return "已请求停止";
  if (value === "unsupported") return "本地已停止，远端可能还在收尾";
  if (value === "not_running") return "没有在跑";
  return "已停止";
}

function finishedStopLine(status: string): string {
  if (status === "completed") return "已完成";
  if (status === "failed") return "已结束";
  return "已停止";
}

function startErrorMessage(error: KernelRequestError): string {
  if (error.code === "execution_start_uncertain") {
    return "暂时无法确认任务是否已启动。请先到执行器中查看该任务的状态，确认后再尝试，避免重复执行。";
  }
  return error.message || "这一轮没有开始";
}
