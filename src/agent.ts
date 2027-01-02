import { matchesRunSelection } from "./run-identity";
import { GroupError, Orchestration, type ToolOwner } from "./orchestration";
import { memoryLabel, memoryResult, recordMemoryResult } from "./memory-feedback";
import { MemoryService, snapshotKey, type MemoryMode } from "./memory-service";
import { CommandCommitter } from "./command-commit";
import { IndependentLoop } from "./assistant-loops";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { selectExecutor, type ExecutorChoice } from "./capabilities";
import { adoptExecutor, chainDay, openFrontChain } from "./conversation-router";
import { liveItemCursors, openItemCursors, runsToRead, type ItemCursor } from "./conversation-sync";
import { DELIVERY_READ_LIMIT, DeliverySync } from "./delivery-sync";
import { deliveryFeedAction, nextDeliveryDelay } from "./delivery-state";
import { KernelRequestError, sourceClaim, sourceOutputUnresolved, sourceRequestId, sourceThreadId, transcriptActivityState, transcriptShowsWork, type AnswerReceipt, type FlowRun, type InputReceipt, type KernelPort, type RunItemView, type RunQuestion, type RunSnapshot, type SavedFlow, type ScheduleToolReceipt, type StartRunInput } from "./kernel";
import type { EntryProjection } from "./projection";
import { MessageProjector, collectResults } from "./message-projector";
import { scheduleCardPayload, scheduleDisplayDestination, scheduleReceiptBody, scheduleTitleKey } from "./schedule-projector";
import { nextTaskFace } from "./task-state";
import { arrivedAnswer, mayExecute, resolveOutcome } from "./outcome";
import { parseStartRequest, serializeStartRequest, startRequestId } from "./start-request";
import { bubbleRoute, routeExecutorId } from "./message-route";
import { EXECUTOR_WAIT_NOTE, QUEUED_CANCEL_NOTE } from "./message-scheduler";
import { allowedActions, canCancelQueued, canRetargetQueued, classifyStartFailure } from "./run-reconciler";
import { type AttemptRecord } from "./command-attempt";
import { ReceiptReconciler } from "./receipt-reconciler";
import { ConversationLoop } from "./conversation-loop";
import { ExecutionRuntime, type RuntimeLane } from "./execution-runtime";
import {
  DEFAULT_ROLE,
  MemoryFiles,
  memoryProfile,
  memoryToday,
  type MemoryPage,
  type MemoryProfile,
  type RememberedLine,
} from "./memory";
import { dropStoredOutgoing, readOutgoing, rememberOutgoing, type OutgoingMessage } from "./outbox";
import { CLIENT_TOOLS, MEMORY_TOOL, type PendingCall } from "./client-tools";
import {
  assistantContext,
  chatEnvelope,
  composeInstruction,
  contextText,
  promptSections,
  recentConversationContext,
  type PromptSection,
} from "./protocol";
import {
  questionItems,
  validateAnswers,
  type QuestionAnswer,
  type QuestionPayload,
} from "./questions";
import {
  AgentStore,
  type BubbleRecord,
  type CardRecord,
  type CommandRecord,
  type DeliveryRecord,
  type RunRecord,
  type TaskRecord,
} from "./store";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const RELEASED = new Set(["released", "left"]);
const APPLY_WAIT_NOTE = "结果还没写完，正在重试";
const START_WAIT_NOTE = "正在确认是否已开始";
const SEND_UNCONFIRMED_NOTE = "结果还没确认，先看原会话";
const UNCONFIRMED_SEND = new Set(["send_uncertain", "send_recovery_unavailable"]);

interface CallPlace {
  run_id: string;
  bubble_id: string | null;
  task_id: string | null;
  chain_id: string;
}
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
  bubbles: Array<BubbleRecord & { projection?: EntryProjection; allowed_actions?: string[]; memory_result?: string; accepted_steer?: string }>;
  activities: Array<{
    bubble_id: string;
    state: "pending" | "working" | "waiting" | "unresolved" | "ended" | "failed";
    /** The user asked to stop this turn and the kernel has not confirmed it yet. */
    stopping?: boolean;
    /** Kernel time of the newest item on this run. Not proof of output. */
    updated_at?: string;
  }>;
  /** Source session the kernel attached to a front message. Not inferred from time. */
  sessions: Array<{ bubble_id: string; thread_id: string; status?: string; executor_id?: string; run_id?: string; dispatched_at?: string }>;
  group_policy: ReturnType<Orchestration["policy"]> & { planners: string[] };
  task_groups: ReturnType<Orchestration["views"]>;
  /** Kernel git checkout for worktrees. Null when this kernel cannot report it. */
  workspace: { root: string | null; ready: boolean } | null;
  tasks: TaskRecord[];
  /** Saved schedule triggers. A row can exist without a visible reminder. */
  deliveries: DeliveryRecord[];
  cards: Array<Omit<CardRecord, "payload"> & { payload: unknown; answered_at?: string }>;
  memory: MemoryPage & {
    default_role: string;
    preview: PromptSection[];
    recent: RememberedLine[];
    mode: MemoryMode;
    facts: ReturnType<MemoryService["list"]>;
  };
  /** Conversation the page is showing. Bubbles carry their own `conversation_id`. */
  active_conversation: string;
  /** Listed conversations, newest first. Archived ones and ones with no user message are left out. */
  conversations: Array<{ id: string; executor_id?: string; title: string; updated_at: string; running: boolean }>;
}

/**
 * Chat, memory, and cards live here. The kernel only sees runs, answers, and replies.
 */
export class PersonalAgent {
  private readonly dataDir: string;
  private readonly orchestration: Orchestration;
  private readonly store: AgentStore;
  private readonly memory: MemoryFiles;
  private readonly learned: MemoryService;
  private readonly kernel: KernelPort;
  private gate: Promise<void> = Promise.resolve();
  private releaseCurrent: (() => void) | null = null;
  private stepHolds = 0;
  private stepOwner = 0;
  private gateSeq = 0;
  private currentGate = 0;
  private readonly liveGates = new Set<number>();
  private readonly gateContext = new AsyncLocalStorage<number>();
  private readonly conversationScope = new AsyncLocalStorage<string>();
  private readonly runtime = new ExecutionRuntime();
  private readonly committer: CommandCommitter;
  private scheduled: Promise<void> | null = null;
  private dispatching: Promise<void> | null = null;
  private observing: Promise<void> | null = null;
  private reconciling: Promise<void> | null = null;
  private delivering: Promise<void> | null = null;
  private receiptHorizon = new Set<string>();
  private knownAttempts = new Set<string>();
  private holdReceiptHorizon = false;
  private closed = false;
  private scheduleTools = false;
  private coreHistory: boolean | null = null;
  private historyAskedAt = 0;
  private coreClientTools = false;
  private readonly dispatchLoop: IndependentLoop;
  private readonly observeLoop: IndependentLoop;
  private readonly reconcileLoop: IndependentLoop;
  private readonly deliveryLoop: IndependentLoop;
  private readonly orchestrationLoop: IndependentLoop;
  private observeBlocked = 0;
  private readonly observingRuns = new Map<string, Promise<void>>();
  private readonly observingItems = new Map<string, Promise<void>>();
  private readonly checkingAnswers = new Map<string, Promise<void>>();
  private followUp = false;
  private followSeq = 0;
  private waitedFollow = 0;
  private readonly followWaiters: Array<() => void> = [];
  private readonly sending = new Set<string>();
  private readonly stopping = new Set<string>();
  /** Item cursors already listed in this poll, so a sealed run is not read twice. */
  private readonly pulledCursors = new Set<string>();
  /** Runs whose snapshot was already fetched in this poll. */
  private readonly snappedRuns = new Set<string>();
  /** Status and item wakes already collected in this observe cycle. */
  private wakeCache: string[] | null | undefined;
  private preferredExecutor: string | null = null;
  /** Chain reserved while a switch is loading, so messages queued then keep the new conversation. */
  private switchChain: string | null = null;
  private executors: ExecutorChoice[] = [];
  private workspace: { root: string | null; ready: boolean } | null = null;
  private sequence = 0;
  private readonly messages: MessageProjector;
  private readonly deliveries: DeliverySync;
  private readonly receipts: ReceiptReconciler;
  private readonly loop: ConversationLoop;
  private deliveryFailures = 0;
  private deliveryRetryAt = 0;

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
    this.orchestration = new Orchestration(this.store, {
      available: id => this.executors.some(e => e.id === id && e.interactive),
      toolsReady: id => this.toolsReady(this.executors.find(e => e.id === id)),
      inspect: id => this.runtime.invoke("impact-read:"+id, () => this.kernel.getRun(id),"read"),
      start: req => this.runtime.invoke("group:"+req.clientRequestId, () => this.kernel.startRun(req), "background", req.executorId),
      attach: (run,id) => this.rememberRun(run,"task",null,id),
      stop: id => this.stopTask(id,true),
      steer: (run, clientRequestId, text) => this.runtime.invoke("group-steer:"+clientRequestId, () => this.kernel.steerRun(run,{clientRequestId,text})),
      receipt: (run,id) => this.runtime.invoke("group-receipt:"+id, () => this.kernel.getInput(run,id), "read"),
      cancel: run => this.runtime.invoke("stop:"+run, () => this.kernel.stopRun(run)),
      worktreeDiff: (name, cursor) => this.runtime.invoke("worktree-diff:"+name, () => this.kernel.worktreeDiff ? this.kernel.worktreeDiff(name, cursor) : Promise.reject(new Error("当前内核不能读取工作区改动")), "read"),
      mergeWorktree: (name, input) => this.runtime.invoke("worktree-merge:"+input.client_request_id, () => this.kernel.mergeWorktree ? this.kernel.mergeWorktree(name, input) : Promise.reject(new Error("当前内核不能合并工作区"))),
      abandonWorktree: (name, input) => this.runtime.invoke("worktree-abandon:"+input.client_request_id, () => this.kernel.abandonWorktree ? this.kernel.abandonWorktree(name, input) : Promise.reject(new Error("当前内核不能放弃工作区"))),
      closed: () => this.closed,
      now: () => this.now().getTime(),
    }, {
      publish: (id, conversationId, body) => this.publishAnswer(id, conversationId, body),
      revise: (id, body) => { if (this.store.bubble(id)) this.store.updateBubble(id, { body }); },
      origin: (record) => this.store.insertBubble(record),
      adopt: (taskIds, originBubbleId) => {
        for (const id of taskIds) this.store.updateTask(id, { origin_bubble_id: originBubbleId });
      },
    }, () => this.stamp(), this.now, {
      task: (id) => this.store.task(id),
      run: (id) => this.store.run(id),
      runsForTask: (taskId) => this.store.runs().filter((run) => run.task_id === taskId),
      waiting: (runId) => this.store.cardsForRun(runId).some((card) => ["open", "continuing", "checking"].includes(card.status)),
    }, {
      list: async () => this.kernel.listAddresses
        ? this.runtime.invoke("address-list", () => this.kernel.listAddresses!(), "read")
        : [],
      send: async (input) => {
        if (!this.kernel.sendAddressMessage) return { status: "rejected", code: "unsupported" };
        try {
          return await this.runtime.invoke("address-send:" + input.clientRequestId, () => this.kernel.sendAddressMessage!(input));
        } catch (error) {
          return addressFailure(error);
        }
      },
      receipt: async (clientRequestId) => {
        if (!this.kernel.getAddressReceipt) return { status: "missing" };
        try {
          return await this.runtime.invoke("address-receipt:" + clientRequestId, () => this.kernel.getAddressReceipt!(clientRequestId), "read");
        } catch {
          return { status: "checking" };
        }
      },
    });
    this.committer = new CommandCommitter(this.store, () => this.now());
    this.dispatchLoop = new IndependentLoop(() => this.runDispatchLoop());
    this.observeLoop = new IndependentLoop(() => this.runObserveLoop());
    this.reconcileLoop = new IndependentLoop(() => this.runReconcileLoop());
    this.deliveryLoop = new IndependentLoop(() => this.runDeliveryLoop());
    this.orchestrationLoop = new IndependentLoop(() => this.runOrchestrationLoop());
    this.messages = new MessageProjector(this.store, this.orchestration, () => this.stamp(),
      (body, taskId, id) => this.system("text", body, taskId, id));
    this.deliveries = new DeliverySync(this.store, () => this.stamp(),
      (body, id) => this.system("text", body, null, id),
      (row) => this.showDeliveredSchedule(row));
    this.memory = new MemoryFiles(options.dataDir, this.timeZone);
    this.learned = new MemoryService(this.store, this.memory, this.now);
    this.receipts = new ReceiptReconciler({
      store: this.store,
      kernel: this.kernel,
      runtime: this.runtime,
      now: () => this.now(),
      commit: (work) => this.commitWork(work),
      releaseWait: (work) => this.step(work),
      applySteer: (bubbleId, receipt, attempt) => this.applySteer(bubbleId, receipt, attempt),
      commitStart: async (bubbleId, run, attempt) => {
        this.commitFrontRun(bubbleId, run, attempt);
        await this.observe(run);
      },
      settleStartError: (bubbleId, request, error) => {
        const bubble = this.store.bubble(bubbleId);
        if (bubble) this.settleFrontStartError(bubble, request, error, true);
      },
    });
    const agent = this;
    this.loop = new ConversationLoop({
      store: this.store,
      kernel: this.kernel,
      get executors() { return agent.executors; },
      get preferredExecutor() { return agent.preferredExecutor; },
      runtime: this.runtime,
      commit: (work) => this.commitWork(work),
      observe: (run) => this.observe(run),
      releaseWait: (work) => this.step(work),
      detach: (work) => this.gateContext.exit(work),
      waitForFollowUp: () => this.waitForFollowUp(),
      frontStart: (bubble) => this.frontStart(bubble),
      continueStillBound: (bubble, request) => this.continueStillBound(bubble, request),
      settleFrontStartError: (bubble, request, error, alreadySubmitted) => this.settleFrontStartError(bubble, request, error, alreadySubmitted),
      rememberRun: (snapshot, role, bubbleId, taskId) => this.rememberRun(snapshot, role, bubbleId, taskId),
      system: (kind, body, taskId, id) => this.system(kind, body, taskId, id),
      acceptLocalCommand: (bubbleId) => this.acceptLocalCommand(bubbleId),
      currentRoute: () => this.currentRoute(),
      now: () => this.now(),
    });
  }

  private readonly now: () => Date;
  private readonly timeZone: string;
  private readonly createId: () => string;

  close(): void {
    this.closed = true;
    this.kernel.close?.();
    this.store.close();
  }

  async start(): Promise<void> {
    this.recoverEmptyResultNotices();
    this.recoverUnresolved();
    this.recoverLaterMessages();
    this.recoverClosedContinues();
    await this.refreshScheduleTools();
    await this.refreshClientTools();
    await this.poll();
  }

  /**
   * Interim notice for a sealed run that still has no appended result.
   * A changed terminal summary is not a new fact. Recovery is a later result
   * item on this run, projected once, without startRun. An ambiguous identity
   * stays unresolved. Progress text is not a result.
   * A scheduled report is a separate delivery fact. This notice is not one.
   */
  private recoverEmptyResultNotices(): void {
    for (const run of this.store.runs()) {
      if (run.role === "front" && run.applied === 1 && run.result_kind === "empty") {
        this.clearEmptyResult(run.run_id);
        this.retireEmptyNotices(run);
        continue;
      }
      if (!this.pendingEmptyRun(run)) continue;
      this.showEmptyResult(run);
    }
  }

  /** A source item already said output is unproven. An open turn stays "working". */
  private recoverUnresolved(): void {
    for (const run of this.store.runs()) {
      if (run.output_state !== "unresolved" && run.output_state !== "closed" && !RELEASED.has(run.output_state ?? "")) continue;
      if (this.awaitingFirstUpdate(run)) {
        this.clearUnresolved(run.run_id);
        continue;
      }
      if (run.summary?.trim() || run.activity_state === "working") continue;
      this.showUnresolved(run);
    }
  }

  /** Replies that arrived after the first verified result. Restart shows each once. */
  private recoverLaterMessages(): void {
    for (const run of this.store.runs()) {
      if (this.notedQuiet(run.run_id)) continue;
      this.messages.showAdditional(run);
      this.retireEmptyNotices(run);
    }
  }

  /** Store every message, in order, and return. Turns are scheduled after the caller is released. */
  async acceptMessages(
    entries: Array<{ text: string; clientId: string; scheduleRef?: string }>,
    conversationId?: string,
    executorId?: string,
  ): Promise<void> {
    const items = entries.flatMap((item) => {
      const text = item.text.trim();
      const clientId = item.clientId.trim();
      const scheduleRef = item.scheduleRef?.trim();
      return text && clientId ? [{ text, clientId, ...(scheduleRef ? { scheduleRef } : {}) }] : [];
    });
    if (items.length === 0) throw new AgentError("消息是空的");
    const target = conversationId?.trim() ?? "";
    if (target && !/^c-[\w-]{1,80}$/.test(target)) throw new AgentError("对话不存在");
    await this.enqueue(async () => {
      // A late delivery must not activate a chat the user already left.
      if (target && !executorId) this.enterConversation(target);
      const route = {
        conversationId: target || this.store.activeConversation(),
        executorId: executorId || this.store.meta("executor_id") || undefined,
      };
      rememberOutgoing(this.dataDir, items.map((item) => ({ ...item, ...route })));
      this.store.transaction(() => {
        for (const item of items) {
          if (this.store.bubbleByClient(item.clientId)) continue;
          this.insertOutgoing({ ...item, ...route });
          this.markFollowUp();
        }
      });
      this.dropCommittedOutgoing();
    });
    if (!this.holdReceiptHorizon) this.receiptHorizon = this.pendingReceiptIds();
    this.dispatchLoop.kick();
  }

  /** Show one conversation. Its next message continues that conversation's own executor chain. */
  async activateConversation(conversationId: string): Promise<void> {
    const id = conversationId.trim();
    if (!/^c-[\w-]{1,80}$/.test(id)) throw new AgentError("对话不存在");
    await this.enqueue(async () => {
      this.enterConversation(id);
    });
  }

  async renameConversation(conversationId: string, title: string): Promise<void> {
    await this.enqueue(async () => {
      if (!this.store.conversation(conversationId)) throw new AgentError("对话不存在");
      const clean = title.replace(/\s+/g, " ").trim().slice(0, 80);
      this.store.updateConversation(conversationId, { title: clean || null });
    });
  }

  /** Hide a conversation from the list. A later reply in it brings it back. */
  async archiveConversation(conversationId: string): Promise<void> {
    await this.enqueue(async () => {
      if (!this.store.conversation(conversationId)) throw new AgentError("对话不存在");
      if (this.orchestration.hasActiveWork(conversationId))
        throw new AgentError("请先处理或停止协作任务，再归档");
      this.store.updateConversation(conversationId, { archived: 1 });
    });
  }

  /**
   * The active conversation owns `executor_id` and `front_chain`. Entering another
   * one restores its own Agent and the chain of its latest message on that Agent,
   * or opens a new chain. Queued messages keep the chain they were frozen with.
   */
  private enterConversation(id: string): void {
    if (id === this.store.activeConversation() && this.store.conversation(id)) return;
    this.store.ensureConversation(id, this.now().toISOString());
    this.store.setMeta("active_conversation", id);
    const executorId = this.conversationExecutor(id);
    if (executorId) {
      if (executorId !== this.store.meta("executor_id")) {
        this.store.setMeta("executor_id", executorId);
        this.store.setMeta("executor_notice", "");
      }
      this.store.setConversationExecutor(id, executorId);
    }
    const latest = [...this.store.bubbles()].reverse().find((bubble) =>
      bubble.conversation_id === id && bubble.role === "user" && bubble.target_chain_id);
    if (latest?.target_chain_id && (!executorId || latest.target_executor_id === executorId)) {
      const first = this.store.bubbles().find((bubble) => bubble.target_chain_id === latest.target_chain_id);
      const opened = Date.parse((first ?? latest).created_at.split("#")[0] ?? "");
      this.store.setMeta("front_chain", latest.target_chain_id);
      this.store.setMeta("front_chain_day", chainDay(Number.isFinite(opened) ? new Date(opened) : this.now(), this.timeZone));
      return;
    }
    const opened = openFrontChain(this.createId, this.now(), this.timeZone);
    this.store.setMeta("front_chain", opened.chainId);
    this.store.setMeta("front_chain_day", opened.day);
  }

  /**
   * A conversation keeps the Agent it was given. Rows from before this was stored
   * fall back to the Agent of their latest message. A new conversation starts on
   * the last Agent used, if it is still available.
   */
  private conversationExecutor(id: string): string | null {
    const stored = this.store.conversation(id)?.executor_id?.trim();
    if (stored) return stored;
    const latest = [...this.store.bubbles()].reverse().find((bubble) =>
      bubble.conversation_id === id && bubble.role === "user" && bubble.target_executor_id);
    if (latest?.target_executor_id) return latest.target_executor_id;
    const last = this.store.meta("executor_id") ?? undefined;
    return (selectExecutor(this.executors, last) ?? selectExecutor(this.executors))?.id ?? last ?? null;
  }

  async acceptMessage(text: string, clientId: string): Promise<void> {
    await this.acceptMessages([{ text, clientId }]);
  }

  async postMessage(text: string, clientId: string): Promise<void> {
    const nested = this.holdReceiptHorizon;
    if (!nested) {
      this.receiptHorizon = this.pendingReceiptIds();
      this.knownAttempts = this.knownAttemptIds();
      this.holdReceiptHorizon = true;
    }
    try {
      await this.acceptMessage(text, clientId);
      await this.waitLoop(this.dispatchLoop);
      if (this.pendingReceiptIds().size === 0) return;
      this.reconcileLoop.kick();
      await this.waitLoop(this.reconcileLoop);
      this.dispatchLoop.kick();
      await this.waitLoop(this.dispatchLoop);
    } finally {
      if (!nested) this.holdReceiptHorizon = false;
    }
  }

  async poll(): Promise<void> {
    await this.refreshScheduleTools();
    await this.refreshClientTools();
    if (!this.holdReceiptHorizon) {
      this.receiptHorizon = this.pendingReceiptIds();
      this.knownAttempts = this.knownAttemptIds();
    }
    const observeInFlight = this.observeLoop.current;
    this.kick();
    await this.waitLoop(this.dispatchLoop);
    await this.waitLoop(this.reconcileLoop);
    await this.waitLoop(this.deliveryLoop);
    if (observeInFlight) await observeInFlight;
    await this.waitLoop(this.observeLoop, false);
    await this.waitForObserves();
    await this.projectFinishedScheduleReceipts();
    this.includeRecoveredReceipts();
    this.reconcileLoop.kick();
    await this.waitLoop(this.reconcileLoop);
    this.dispatchLoop.kick();
    await this.waitLoop(this.dispatchLoop);
    this.orchestrationLoop.kick();
    await this.waitLoop(this.orchestrationLoop);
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
      const handlers: Record<QuestionPayload["source"], () => Promise<void>> = {
        schedule: () => this.applyScheduleChoiceCard(card, payload, clean),
        group: async () => {
          throw new AgentError("请在协作任务上决定");
        },
        run: async () => {
          if (!card.run_id || !card.question_id) throw new AgentError("这张卡片没有对应的运行");
          const questionId = card.question_id;
          const requestId = card.client_request_id
            ?? (questionId.startsWith("call-") ? `call-${questionId}` : `ans-${card.id}-${this.createId()}`);
          const runId = card.run_id;
          this.store.updateCard(card.id, { status: "submitting", client_request_id: requestId });
          if (!this.store.meta(`answered_at:${card.id}`)) this.store.setMeta(`answered_at:${card.id}`, this.now().toISOString());
          try {
            if (questionId.startsWith("call-")) {
              this.store.setMeta(`call:${questionId}`, JSON.stringify({ result: { answers: combined } }));
            }
            const receipt = await this.io(`answer:${card.id}`, () => this.kernel.answerRun(runId, questionId.startsWith("call-")
              ? { callId: questionId, clientRequestId: requestId, result: { answers: combined } }
              : { questionId, clientRequestId: requestId, answers: combined }), "interactive");
            this.applyReceipt(card.id, receipt);
          } catch (error) {
            this.settleAnswerError(card.id, error);
          }
        },
      };
      await handlers[payload.source]();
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
      await this.finishCall(card, { status: "declined" });
    });
  }

  async saveMemory(input: Partial<MemoryPage>): Promise<void> {
    await this.enqueue(async () => {
      const now = this.now();
      if (typeof input.role === "string") this.memory.write("role", input.role, now);
      if (typeof input.about === "string") this.memory.write("about", input.about, now);
      if (typeof input.rules === "string") this.memory.write("rule", input.rules, now);
      if (typeof input.log === "string") this.memory.write("log", input.log, now);
    });
  }

  async manageMemory(input: Record<string, unknown>): Promise<void> {
    await this.enqueue(async () => {
      this.store.transaction(() => {
        if (!this.learned.manage(input)) throw new AgentError("记忆已变化或输入无效，请检查后重试");
      });
    });
  }

  async forgetMemory(id: string): Promise<void> {
    await this.enqueue(async () => {
      this.memory.forget(id, this.now());
    });
  }

  /** Change the Agent of one conversation. Other conversations keep theirs. */
  async switchExecutor(executorId: string, conversationId?: string): Promise<void> {
    const target = conversationId?.trim() ?? "";
    if (target && !/^c-[\w-]{1,80}$/.test(target)) throw new AgentError("对话不存在");
    await this.enqueue(async () => {
      if (target) this.enterConversation(target);
      this.preferredExecutor = executorId;
      let yielded = false;
      try {
        if (this.executors.length === 0) {
          this.executors = await this.io("listExecutors", () => this.kernel.listExecutors());
          yielded = true;
        }
        const chosen = selectExecutor(this.executors, executorId);
        if (!chosen) throw new AgentError("这个执行器不能用来对话");
        if (chosen.id === this.store.meta("executor_id")) {
          if (yielded) this.markFollowUp();
          return;
        }
        this.bindConversation(chosen, true);
        this.markFollowUp();
      } finally {
        this.preferredExecutor = null;
        this.switchChain = null;
      }
    });
  }

  /** A pending message whose executor is offline can move to the current conversation. */
  async retargetQueued(bubbleId: string): Promise<void> {
    await this.enqueue(async () => {
      const bubble = this.requireQueued(bubbleId);
      const command = this.store.commandByBubble(bubble.id);
      if (!canRetargetQueued({ commandState: command?.state, startRequest: bubble.start_request })) {
        throw new AgentError("这条已经按原来的请求发出，不能改投");
      }
      const executorId = this.store.meta("executor_id");
      const chainId = this.store.meta("front_chain");
      if (!executorId || !chainId || !selectExecutor(this.executors, executorId)) {
        throw new AgentError("当前没有能接手的执行器");
      }
      this.store.transaction(() => {
        this.store.updateBubble(bubble.id, {
          target_executor_id: executorId,
          target_chain_id: chainId,
          note: null,
          waiting_reason: null,
        });
        if (command) {
          this.committer.freezeQueued(command.command_id, {
            executor_id: executorId,
            chain_id: chainId,
            waiting_reason: null,
          });
        }
      });
      this.markFollowUp();
    });
    await this.poll();
  }

  /** Drop a pending message that has not started. */
  async cancelQueued(bubbleId: string): Promise<void> {
    await this.enqueue(async () => {
      const bubble = this.store.bubble(bubbleId);
      if (!bubble || bubble.role !== "user") throw new AgentError("这条消息已经不在等待中");
      this.store.backfillCommands();
      const command = this.store.commandByBubble(bubble.id);
      if (!canCancelQueued({
        turnState: bubble.turn_state,
        startRequest: bubble.start_request,
        commandState: command?.state,
      })) {
        throw new AgentError(bubble.turn_state === "pending" ? "这条已经开始，不能取消" : "这条消息已经不在等待中");
      }
      let cancelled = false;
      this.store.transaction(() => {
        cancelled = this.store.cancelCommand(bubble.id);
        if (!cancelled) return;
        this.store.updateBubble(bubble.id, { turn_state: "cancelled", note: QUEUED_CANCEL_NOTE, waiting_reason: null });
      });
      if (!cancelled) {
        throw new AgentError(bubble.turn_state === "pending" ? "这条已经开始，不能取消" : "这条消息已经不在等待中");
      }
      this.markFollowUp();
    });
    await this.poll();
  }

  /** Retry a start that Core proved never began. The original request id stays. */
  async retryQueued(bubbleId: string): Promise<void> {
    await this.enqueue(async () => {
      const bubble = this.store.bubble(bubbleId);
      if (!bubble || bubble.role !== "user") throw new AgentError("这条消息已经不在等待中");
      this.store.backfillCommands();
      const command = this.store.commandByBubble(bubble.id);
      if (command?.waiting_reason === "conflict") {
        throw new AgentError("这条现在不能重试");
      }
      if (command && command.state !== "rejected") {
        if (command.state === "queued" || command.state === "submitting" || command.state === "reconciling" || command.state === "accepted") {
          this.markFollowUp();
          return;
        }
        throw new AgentError("这条现在不能重试");
      }
      let retried = false;
      this.store.transaction(() => {
        retried = this.store.retryCommand(bubble.id);
        if (!retried) return;
        this.store.updateBubble(bubble.id, {
          turn_state: "pending",
          note: null,
          waiting_reason: null,
        });
      });
      if (!retried) throw new AgentError("这条现在不能重试");
      this.markFollowUp();
    });
    await this.poll();
  }

  private requireQueued(bubbleId: string): BubbleRecord {
    const bubble = this.store.bubble(bubbleId);
    if (!bubble || bubble.role !== "user" || bubble.turn_state !== "pending") {
      throw new AgentError("这条消息已经不在等待中");
    }
    if (this.store.runByBubble(bubble.id)) throw new AgentError("这条消息已经开始");
    const command = this.store.commandByBubble(bubble.id);
    if (command && command.state !== "queued") throw new AgentError("这条消息已经开始");
    return bubble;
  }

  async stopTask(taskId: string, grouped = false): Promise<void> {
    if (!grouped && this.orchestration.owns(taskId)) throw new AgentError("请从协作任务卡操作");
    await this.enqueue(async () => {
      const task = this.store.tasks().find((item) => item.id === taskId);
      if (!task || task.status === "stopped" || task.status === "done" || task.status === "failed" || task.status === "stopping") return;
      const run = task.run_id
        ? this.store.run(task.run_id)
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
        const stopped = await this.io(`stop:${run.run_id}`, () => this.kernel.stopRun(run.run_id), "interactive");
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

  /**
   * Stop the run behind one chat turn. The turn ends only when the kernel
   * says the run stopped; until then the turn shows that a stop was asked.
   */
  async stopTurn(bubbleId: string): Promise<void> {
    await this.enqueue(async () => {
      const run = this.store.runByBubble(bubbleId);
      if (!run || run.role !== "front" || TERMINAL.has(run.status) || this.stopping.has(run.run_id)) return;
      this.stopping.add(run.run_id);
      this.store.setMeta(`turn_stop:${run.run_id}`, "requested");
      this.releaseStoppedQuestions("", run.run_id);
      try {
        const stopped = await this.io(`stop:${run.run_id}`, () => this.kernel.stopRun(run.run_id), "interactive");
        this.store.updateRun(run.run_id, { status: stopped.status });
        if (TERMINAL.has(stopped.status)) {
          this.store.setMeta(`turn_stop:${run.run_id}`, "");
          this.finishRun(this.store.run(run.run_id) ?? run);
        }
      } catch {
        this.store.setMeta(`turn_stop:${run.run_id}`, "");
        throw new AgentError("暂时没能停止这一轮，可以再试一次");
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
      const stopped = await this.io(`stop:${started.run_id}`, () => this.kernel.stopRun(started.run_id), "interactive");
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

  // A source binding can span multiple items. Its cursor is not a clock.
  // Keep the grace period bounded by the original turn or the last answer.
  private awaitingFirstUpdate(run: RunRecord): boolean {
    if (run.output_state !== "unresolved" || TERMINAL.has(run.status)) return false;
    const questions = this.store.cards().filter((card) => card.run_id === run.run_id && card.type === "question");
    if (questions.some((card) => ["open", "submitting", "checking", "continuing", "failed"].includes(card.status))) return true;
    if (run.activity_state === "failed") return false;
    const now = this.now().getTime();
    const recent = (value?: string | null) => {
      const age = now - Date.parse(value?.split("#")[0] ?? "");
      return age >= 0 && age < 15_000;
    };
    if (questions.some((card) => card.status === "done" && recent(this.store.meta(`answered_at:${card.id}`)))) return true;
    if (run.activity_state || run.activity_seen || run.status !== "running" || !run.last_item_at ||
        !this.store.meta(`prompt_request:${run.run_id}`)) return false;
    return run.items_cursor === 1 ? recent(run.last_item_at)
      : !!run.bubble_id && recent(this.store.bubble(run.bubble_id)?.created_at);
  }

  private catalog = () => this.runtime.invoke("approve:catalog", () => this.kernel.listExecutors(), "read");

  async reviewImpact(id: string, body: Record<string, unknown>) {
    return this.orchestration.reviewImpact(id, body, this.catalog);
  }
  readImpact(id: string, rid: string) { return this.orchestration.readImpact(id, rid); }

  groupDetail(id: string, request?: unknown) {
    return this.orchestration.detail(id, this.executors, request);
  }

  groupDiff(id: string, step: string, cursor?: number) {
    return this.orchestration.diff(id, step, cursor);
  }

  async saveWorkspace(root: string): Promise<void> {
    const path = root.trim();
    if (!path.startsWith("/")) throw new AgentError("请填写仓库的绝对路径");
    if (!this.kernel.putWorkspace) throw new AgentError("当前内核不能设置工作区");
    await this.enqueue(async () => {
      try {
        this.workspace = await this.io("putWorkspace", () => this.kernel.putWorkspace!({ root: path }));
      } catch (error) {
        if (error instanceof KernelRequestError && (error.code === "invalid_config" || error.code === "invalid" || error.httpStatus === 400)) {
          throw new AgentError("这个路径不是可用的 git 仓库");
        }
        throw error;
      }
      this.executors = await this.io("listExecutors", () => this.kernel.listExecutors());
    });
  }

  diagnostics() { return this.orchestration.diagnostics(); }

  private planners(primary: string) {
    return this.orchestration.planners(this.executors, primary);
  }

  async createGroup(body: Record<string, unknown>): Promise<string> {
    return this.orchestration.create(body, this.executors, this.userBubble("", "", null));
  }

  async submitGroupAction(id: string, body: Record<string, unknown>): Promise<void> {
    await this.orchestration.submit(id, body, this.executors, this.catalog);
  }

  groupAction(id: string, body: Record<string, unknown>): void {
    this.orchestration.action(id, body, this.executors);
  }

  /** The single writer of orchestration answers in a conversation. */
  private publishAnswer(id: string, conversationId: string, body: string): void {
    if (this.store.bubble(id)) {
      this.store.updateBubble(id, { body });
      return;
    }
    this.store.insertBubble({
      id,
      role: "agent",
      kind: "text",
      body,
      created_at: this.stamp(),
      conversation_id: conversationId,
      client_id: null,
      task_id: null,
      turn_state: "done",
      note: null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
    });
  }

  snapshot(): AgentSnapshot {
    const cards = this.store.cards();
    // An answer may have been accepted between source polls. Do not offer
    // mutually exclusive actions while its question is still actionable.
    const deferred = new Set(this.store.runs().filter((run) => this.awaitingFirstUpdate(run)).map((run) => run.run_id));
    const hidden = new Set(cards.filter((card) => card.type === "unresolved" && card.status === "open"
      && card.run_id && deferred.has(card.run_id)).map((card) => card.bubble_id));
    const activities: AgentSnapshot["activities"] = this.store.runs().flatMap((run) => {
      if (run.role !== "front" || !run.bubble_id || TERMINAL.has(run.status)) return [];
      const waiting = cards.some((card) =>
        card.run_id === run.run_id && card.type === "question" && card.status === "open");
      return [{
        bubble_id: run.bubble_id,
        state: !waiting && deferred.has(run.run_id) && run.activity_state !== "working" ? "pending" : frontActivity(run, waiting),
        ...(run.last_item_at ? { updated_at: run.last_item_at } : {}),
        ...(this.store.meta(`turn_stop:${run.run_id}`) ? { stopping: true } : {}),
      }];
    });
    const memoryResults = new Map<string, string>();
    const receipts = this.store.memoryResults();
    const sessions: AgentSnapshot["sessions"] = this.store.runs().flatMap((run) => {
      const threadId = run.source_thread_id?.trim();
      if (run.role !== "front" || !run.bubble_id) return [];
      const receipt = receipts.get(run.run_id);
      if (receipt) memoryResults.set(run.bubble_id, memoryResult(receipt));
      const dispatched = this.messages.dispatchedAt(run);
      return [{ bubble_id: run.bubble_id, ...(dispatched ? { dispatched_at: dispatched } : {}), thread_id: threadId || "", status: run.status, executor_id: run.executor_id, run_id: run.run_id }];
    });
    for (const bubble of this.store.bubbles()) {
      if (sessions.some((item) => item.bubble_id === bubble.id)) continue;
      const threadId = this.messages.factThreadId(bubble.id);
      if (threadId) sessions.push({ bubble_id: bubble.id, thread_id: threadId });
    }
    return {
      executor_id: this.store.meta("executor_id"),
      executors: this.executors.map((item) => ({
        ...item,
        client_tools: this.toolsReady(item),
      })),
      bubbles: orderConversationResults(orderBubbles(this.store.bubbles()), this.store.runs(), cards).filter((bubble) => !hidden.has(bubble.id)).map((bubble) => {
        const projection = this.messages.entryProjection(bubble);
        const command = this.store.commandByBubble(bubble.id);
        const actions = allowedActions({
          role: bubble.role,
          turnState: bubble.turn_state,
          waitingReason: bubble.waiting_reason,
          startRequest: bubble.start_request,
          commandState: command?.state,
          commandWaitingReason: command?.waiting_reason,
        });
        return {
          ...bubble,
          ...(bubble.turn_state === "done" && bubble.note === "上次没有完成，正在重试" ? { note: null } : {}),
          allowed_actions: actions,
          ...(memoryResults.has(bubble.id) ? { memory_result: memoryResults.get(bubble.id) } : {}),
          ...(command?.operation === "steer" && command.state === "accepted" && command.run_id
            ? { accepted_steer: command.run_id } : {}),
          ...(projection ? { projection } : {}),
        };
      }),
      activities,
      sessions,
      group_policy: { ...this.orchestration.policy(this.executors),
        planners: this.executors.filter(e => this.toolsReady(e) && this.planners(e.id).length).map(e => e.id) },
      task_groups: this.orchestration.views(this.executors),
      workspace: this.workspace,
      tasks: this.store.tasks().filter(t => !this.orchestration.owns(t.id)),
      deliveries: this.store.deliveries(),
      cards: cards.filter((card) => !hidden.has(card.bubble_id)).map((card) => ({
        ...card,
        ...(card.type === "question" && card.status === "done"
          ? { answered_at: this.store.meta(`answered_at:${card.id}`) ?? undefined } : {}),
        payload: JSON.parse(card.payload) as unknown,
      })),
      memory: {
        ...this.memory.page(this.now()),
        default_role: DEFAULT_ROLE,
        mode: this.learned.mode(),
        facts: this.learned.list(),
        preview: this.promptPreview(),
        recent: this.memory.recent(this.now()),
      },
      active_conversation: this.store.activeConversation(),
      conversations: this.listConversations(),
    };
  }

  private memoryFor(scope: string | null, page: MemoryPage, sent: SentMemory | null = null) {
    const snapshot = this.learned.snapshot(scope);
    const memoryDigest = snapshotKey(snapshot);
    const mode: MemoryMode = scope ? this.learned.mode() : "paused";
    const profile = memoryProfile(page);
    const today = memoryToday(page);
    return {
      saved: { profile, today, memoryDigest, mode },
      memoryMode: sent?.mode === mode ? undefined : mode,
      profile: sent && JSON.stringify(sent.profile) === JSON.stringify(profile) ? undefined : profile,
      context: {
        memory: (sent?.memoryDigest ?? "") === memoryDigest ? undefined : snapshot,
        today: sent?.today === today ? undefined : today,
      },
    };
  }

  /** What a new session would receive, built from a draft of the memory page. */
  promptPreview(draft: Partial<MemoryPage> = {}): PromptSection[] {
    const page = { ...this.memory.page(this.now()), ...draft };
    const memory = this.memoryFor(this.store.activeConversation(), page);
    const context = assistantContext(memory.context);
    const executor = selectExecutor(this.executors, this.store.meta("executor_id") ?? undefined);
    const sections = promptSections({
      envelope: chatEnvelope(this.now(), "（你的消息）", this.timeZone),
      intro: true,
      planning: executor && this.toolsReady(executor) && this.planners(executor.id).length ? this.orchestration.planningGuide(this.planners(executor.id)) : undefined,
      tools: this.toolsReady(executor),
      memoryMode: memory.memoryMode,
      profile: memory.profile,
      context,
    });
    const appended = contextText(context);
    return appended ? [...sections, { source: "turn", text: appended }] : sections;
  }

  private listConversations(): AgentSnapshot["conversations"] {
    const firsts = new Map<string, string>();
    const running = new Set<string>();
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || !bubble.conversation_id || bubble.turn_state === "cancelled") continue;
      if (!firsts.has(bubble.conversation_id)) firsts.set(bubble.conversation_id, bubble.body);
      if (bubble.turn_state !== "done") running.add(bubble.conversation_id);
    }
    return this.store.conversations().flatMap((row) => {
      const first = firsts.get(row.id);
      if (row.archived || first === undefined) return [];
      const line = first.replace(/\s+/g, " ").trim();
      return [{
        id: row.id,
        ...(row.executor_id ? { executor_id: row.executor_id } : {}),
        title: row.title || (line.length > 40 ? `${line.slice(0, 40)}…` : line),
        updated_at: row.updated_at,
        running: running.has(row.id),
      }];
    });
  }

  private async refreshOpenRuns(): Promise<void> {
    this.pulledCursors.clear();
    this.snappedRuns.clear();
    this.wakeCache = undefined;
    this.importOutgoing();
    this.recoverClosedContinues();
    this.executors = await this.io("listExecutors", () => this.kernel.listExecutors());
    this.ensureExecutor();
    await this.welcome();
    for (const card of this.store.cards()) {
      if (card.type === "send") continue;
      if ((card.status !== "checking" && card.status !== "submitting") || !card.run_id || !card.client_request_id) {
        continue;
      }
      this.startAnswerCheck(card.id, card.run_id, card.client_request_id);
    }
    await this.resumeSends();
    this.loop.noteIsolatedAttempts();
    for (const task of this.store.tasks()) {
      if ((task.status !== "stopped" && task.status !== "stopping") || !task.run_id) continue;
      const run = this.store.run(task.run_id);
      if (!run || TERMINAL.has(run.status) || this.stopping.has(run.run_id)) continue;
      await this.keepStopped(task.id, {
        run_id: run.run_id,
        chain_id: run.chain_id,
        executor_id: run.executor_id,
        status: run.status,
        questions: [],
        pending_calls: [],
      });
    }
    const openRuns = this.store.openRuns();
    const snapshotRuns = await this.liveRunsToSnapshot(openRuns);
    for (const run of snapshotRuns) this.startObserveRun(run);
    this.recoverIdleClaims();
    this.store.reopenAcceptedStartsWithoutRun();
  }

  /**
   * Saved activity and message facts on a run's source session.
   * A request id copied from the event can attach a fact to that request.
   * A step with no matching request id can still attach to the one turn
   * whose session window contains it. The message text does not decide this.
   * Neither kind starts a run or marks the turn complete.
   * The first successful pass rereads each thread from the start so revisions
   * already stored as separate steps collapse onto one bubble. The reread is
   * oldest first: a later revision can carry a newer time, and that time alone
   * would place the step on the next turn.
   */
  private async projectSourceActivities(): Promise<void> {
    const threads = new Set<string>();
    for (const run of this.store.runs()) {
      const threadId = run.source_thread_id?.trim();
      if (run.role === "front" && threadId) threads.add(threadId);
    }
    this.messages.reconcileBoundFacts();
    if (threads.size === 0) return;
    const reread = this.store.meta("activity_steps_v4") !== "1" && await this.historyReady();
    let rereadOk = true;
    for (const threadId of threads) {
      let page;
      try {
        page = await this.io(`activities:${threadId}`, () => this.kernel.listThreadActivities(
          threadId,
          reread ? undefined : this.sourceReadCursor(threadId),
          reread,
        ));
      } catch {
        rereadOk = false;
        continue;
      }
      this.store.transaction(() => {
        for (const fact of orderedFacts(page.facts)) this.messages.showActivityFact(threadId, fact);
        for (const status of page.statuses ?? []) this.messages.showThreadStatus(threadId, status);
        for (const message of page.messages) this.messages.showSourceMessage(threadId, message);
        if (page.cursor) this.store.setMeta(sourceCursorKey(threadId), JSON.stringify({ ...page.cursor, status: true }));
      });
    }
    if (reread && rereadOk) this.store.setMeta("activity_steps_v4", "1");
    // An attributed line can still be intermediate. Keep recovery active.
    for (const run of this.store.runs()) {
      if (!this.pendingEmptyRun(run)) continue;
      const thread = run.source_thread_id?.trim();
      const request = this.store.meta(`prompt_request:${run.run_id}`);
      if (!thread || !request || !this.messages.verifiedAnswer(request, thread)) continue;
      const id = `b-${run.run_id}-empty`;
      const notice = this.store.bubble(id);
      const text = "已收到这轮的消息，最终结果仍未确认。可以打开原会话查看。";
      if (notice && notice.body !== text) this.store.updateBubble(id, { body: text });
    }
  }

  /**
   * The saved cursor is the last projected inbox event.
   * Cursors written before thread status was projected omit `status`, so the
   * next read starts from the current window again and copies those rows.
   */
  private sourceReadCursor(threadId: string): { at: string; id: string } | undefined {
    const raw = this.store.meta(sourceCursorKey(threadId));
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as { at?: unknown; id?: unknown; status?: unknown };
      if (parsed.status !== true) return undefined;
      if (typeof parsed.at === "string" && parsed.at && typeof parsed.id === "string" && parsed.id) {
        return { at: parsed.at, id: parsed.id };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** First open: one introduction and three suggestions, without calling a model. */
  private async welcome(): Promise<void> {
    if (this.store.meta("welcomed") === "1" || this.store.bubble("welcome")) {
      this.store.setMeta("welcomed", "1");
      return;
    }
    let threads: Array<{ title: string }> = [];
    try {
      threads = await this.io("listRecentThreads", () => this.kernel.listRecentThreads());
    } catch {
      threads = [];
    }
    const lines = ["我是助手。在这里交代事情，我交给已安装的执行器去做。"];
    if (!this.memory.page(this.now()).about.trim()) {
      this.memory.write("about", `时区：${this.timeZone}`, this.now());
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
      const opened = openFrontChain(this.createId, this.now(), this.timeZone);
      this.store.setMeta("front_chain", opened.chainId);
      this.store.setMeta("front_chain_day", opened.day);
    }
    const saved = this.store.meta("executor_id") ?? undefined;
    const adopted = adoptExecutor(this.executors, saved);
    if (!adopted) return;
    if (adopted.switched) {
      this.bindConversation(adopted.executor, true);
      return;
    }
    const active = this.store.activeConversation();
    this.store.setMeta("executor_id", adopted.executor.id);
    this.store.ensureConversation(active, this.now().toISOString());
    this.store.setConversationExecutor(active, adopted.executor.id);
  }

  /** Manual and automatic executor changes both open a new conversation chain. */
  private bindConversation(chosen: ExecutorChoice, handover: boolean): void {
    const previous = this.store.meta("executor_id");
    const opened = this.switchChain
      ? { chainId: this.switchChain, day: chainDay(this.now(), this.timeZone) }
      : openFrontChain(this.createId, this.now(), this.timeZone);
    this.switchChain = null;
    const active = this.store.activeConversation();
    this.store.ensureConversation(active, this.now().toISOString());
    this.store.setConversationExecutor(active, chosen.id);
    this.store.setMeta("executor_id", chosen.id);
    this.store.setMeta("front_chain", opened.chainId);
    this.store.setMeta("front_chain_day", opened.day);
    this.store.setMeta("executor_notice", "");
    if (handover && previous && previous !== chosen.id) {
      this.system("handover", `已切换到 ${chosen.label}`);
    }
  }

  private async applyScheduleChoiceCard(
    card: CardRecord,
    payload: QuestionPayload,
    answers: QuestionAnswer[],
  ): Promise<void> {
    const selected = answers[0]?.selected[0]?.trim() || answers[0]?.custom?.trim() || "";
    if (!selected) return;
    const proposalId = payload.proposal_id ?? card.question_id;
    if (proposalId && this.kernel.resolveScheduleProposal && payload.items[0]?.custom !== true) {
      const allowed = new Set((payload.items[0]?.options ?? []).filter(Boolean));
      if (!allowed.has(selected)) {
        this.store.updateCard(card.id, { status: "open" });
        this.saveQuestion(card.id, { notice: "请按卡片上的选项确认" });
        return;
      }
      this.store.updateCard(card.id, { status: "submitting" });
      try {
        const receipt = await this.kernel.resolveScheduleProposal(proposalId, {
          decision: selected,
          ...(payload.version ? { version: payload.version } : {}),
        });
        const run = card.run_id ? this.store.run(card.run_id) : undefined;
        if (run) this.showScheduleReceipt(run, receipt);
        if (receipt.status !== "needs_confirmation" && receipt.status !== "needs_input") {
          this.store.updateCard(card.id, { status: "done" });
        }
      } catch {
        const run = card.run_id ? this.store.run(card.run_id) : undefined;
        if (payload.operation_id && this.kernel.getScheduleOperation) {
          try {
            const receipt = await this.kernel.getScheduleOperation(payload.operation_id);
            if (receipt) {
              if (run) this.showScheduleReceipt(run, receipt);
              if (receipt.status === "checking") {
                this.store.updateCard(card.id, { status: "checking" });
                this.saveQuestion(card.id, { notice: "提交结果暂时无法确认，正在核对" });
                return;
              }
              if (receipt.status !== "needs_confirmation" && receipt.status !== "needs_input") {
                this.store.updateCard(card.id, { status: "done" });
                return;
              }
            }
          } catch {
            // Keep the original confirmation open when even reconciliation is unavailable.
          }
        }
        this.store.updateCard(card.id, { status: "open" });
        this.saveQuestion(card.id, { notice: "提交结果暂时无法确认，请重试或稍后核对" });
      }
      return;
    }
    this.store.updateCard(card.id, { status: "done" });
    const bubble = this.userBubble(selected, `schedule-answer-${card.id}`, this.nextUserSeq());
    this.insertUserTurn(bubble);
    this.markFollowUp();
    this.dispatchLoop.kick();
  }

  private async pump(): Promise<void> {
    await this.loop.pump();
  }

  private commitFrontRun(bubbleId: string, run: RunSnapshot, attempt?: AttemptRecord | null): void {
    this.loop.commitFrontRun(bubbleId, run, attempt);
    this.commitChainMemory(bubbleId);
  }

  private applySteer(bubbleId: string, receipt: InputReceipt, attempt?: AttemptRecord | null): void {
    this.loop.applySteer(bubbleId, receipt, attempt);
  }

  private isContinueRequest(request: StartRunInput): boolean {
    return request.continue === true && request.clientRequestId.startsWith("continue-");
  }

  /** A finished run blocks only the next instruction on its own chain. */
  private chainPending(chainId: string | null): boolean {
    if (!chainId) return false;
    return this.store.runs().some((run) =>
      run.chain_id === chainId && TERMINAL.has(run.status) && !run.applied && !RELEASED.has(run.output_state ?? ""));
  }

  private queuedRoute(): { executorId: string | null; chainId: string | null } {
    const currentExecutor = this.store.meta("executor_id");
    const currentChain = this.store.meta("front_chain");
    if (this.preferredExecutor && this.preferredExecutor !== currentExecutor) {
      if (!this.switchChain) this.switchChain = `front-${this.createId()}`;
      return { executorId: this.preferredExecutor, chainId: this.switchChain };
    }
    return { executorId: currentExecutor, chainId: currentChain };
  }

  private frontStart(bubble: BubbleRecord): StartRunInput | null {
    if (this.preferredExecutor) return null;
    const stored = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
    if (stored) return stored;
    const route = bubbleRoute(bubble);
    const executor = selectExecutor(this.executors, route?.executorId ?? this.store.meta("executor_id") ?? undefined);
    const turn = this.frontTurnFor(route, executor);
    if (!executor && route && selectExecutor(this.executors)) {
      if (bubble.note !== EXECUTOR_WAIT_NOTE || bubble.waiting_reason !== "executor_offline") {
        this.store.updateBubble(bubble.id, { note: EXECUTOR_WAIT_NOTE, waiting_reason: "executor_offline" });
      }
      return null;
    }
    if (!executor || !turn) {
      if (this.store.meta("executor_notice") !== "missing") {
        this.system("text", "还没有能对话的执行器");
        this.store.setMeta("executor_notice", "missing");
      }
      return null;
    }
    const envelope = chatEnvelope(this.now(), bubble.body, this.timeZone);
    // The host journal preserves client_id but drops unknown fields. Keep
    // the per-message opt-out across restart even on older desktop hosts.
    const single = bubble.client_id?.startsWith("single-turn-");
    const choices = this.toolsReady(executor) && !single && !bubble.schedule_ref ? this.planners(executor.id) : [];
    const conversation = turn.resume
      ? undefined
      : recentConversationContext(orderBubbles(this.store.bubbles().filter((item) =>
        (item.conversation_id ?? null) === (bubble.conversation_id ?? null))), bubble.id);
    const page = this.memory.page(this.now());
    const memoryKey = `chain_memory:${turn.chainId}`;
    const sent = turn.resume ? parseSentMemory(this.store.meta(memoryKey)) : null;
    const memory = this.memoryFor(bubble.schedule_ref ? null : bubble.conversation_id ?? null, page, sent);
    const memoryText = JSON.stringify(memory.saved);
    const context = assistantContext({ ...memory.context, conversation });
    const request: StartRunInput = {
      chainId: turn.chainId,
      executorId: executor.id,
      task: composeInstruction({
        envelope,
        intro: !turn.resume,
        planning: choices.length ? this.orchestration.planningGuide(choices) : single ? "本轮只用当前执行器，不要发起协作计划。" : undefined,
        tools: this.toolsReady(executor),
        memoryMode: memory.memoryMode,
        profile: memory.profile,
        context,
      }),
      clientRequestId: bubble.client_request_id ?? startRequestId(bubble.id, bubble.client_id),
      origin: {
        session_id: bubble.id,
        request_id: bubble.id,
        ...(bubble.schedule_ref ? { schedule_ref: bubble.schedule_ref } : {}),
      },
      ...(context ? { context } : {}),
      ...(this.toolsReady(executor) ? { clientTools: [...CLIENT_TOOLS, ...this.orchestration.frontTools(choices)] } : {}),
      ...(turn.resume ? { continue: true } : {}),
    };
    const payload = serializeStartRequest(request);
    this.store.transaction(() => {
      this.store.updateBubble(bubble.id, {
        start_request: payload,
        client_request_id: request.clientRequestId,
        target_executor_id: executor.id,
        target_chain_id: turn.chainId,
      });
      this.orchestration.recordPlanners(bubble.id, choices);
      this.store.setMeta(`pending_memory:${bubble.id}`, memoryText);
      const command = this.store.commandByBubble(bubble.id);
      if (command && command.state === "queued") {
        this.committer.freezeQueued(command.command_id, {
          payload,
          executor_id: executor.id,
          chain_id: turn.chainId,
        });
      }
    });
    return request;
  }

  /**
   * A queued message keeps the executor chosen at enqueue.
   * If it still belongs to the current conversation, 4am and the turn limit may open a new chain.
   */
  private frontTurnFor(
    route: { executorId: string; chainId: string } | null,
    executor: ExecutorChoice | null,
  ): { chainId: string; resume: boolean } | null {
    const currentExecutor = this.store.meta("executor_id");
    const currentChain = this.store.meta("front_chain");
    if (!route || (route.executorId === currentExecutor && route.chainId === currentChain)) {
      return this.frontTurn(executor);
    }
    return {
      chainId: route.chainId,
      resume: this.store.runs().some((run) => run.role === "front" && run.chain_id === route.chainId) && Boolean(executor?.continue),
    };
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
    const day = chainDay(this.now(), this.timeZone);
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

  /** Recheck a stale wait action against the current command state. */
  async checkQueued(bubbleId: string): Promise<void> {
    await this.enqueue(async () => {
      const bubble = this.store.bubble(bubbleId);
      if (!bubble || bubble.role !== "user") throw new AgentError("这条消息已经不在等待中");
    });
    await this.poll();
  }

  private currentRoute(): { executorId: string; chainId: string } | null {
    const executorId = this.store.meta("executor_id")?.trim() ?? "";
    const chainId = this.store.meta("front_chain")?.trim() ?? "";
    if (!executorId || !chainId) return null;
    return { executorId, chainId };
  }

  /**
   * Read items past the stored cursor for the runs selected this poll.
   * Empty recovery, wakes, unfinished pages, retries, and the quiet rotation
   * share this plan. A quiet notice is not a completion boundary.
   */
  /**
   * Start one run's observe without waiting for sibling runs. A hung read stays
   * in flight on this run so the next poll can still refresh the others.
   */
  private startObserveRun(run: RunRecord): void {
    if (this.observingRuns.has(run.run_id) || this.closed) return;
    const work = this.enqueue(async () => {
      if (this.closed) return;
      await this.observeOneRun(run);
    }).finally(() => {
      if (this.observingRuns.get(run.run_id) === work) this.observingRuns.delete(run.run_id);
    });
    this.observingRuns.set(run.run_id, work);
  }

  private startAnswerCheck(cardId: string, runId: string, clientRequestId: string): void {
    if (this.checkingAnswers.has(cardId) || this.closed) return;
    const work = this.enqueue(async () => {
      if (this.closed) return;
      try {
        const receipt = await this.io(`getAnswer:${runId}:${clientRequestId}`, () => this.kernel.getAnswer(runId, clientRequestId));
        if (this.closed) return;
        if (receipt) this.applyReceipt(cardId, receipt);
      } catch {
        // One answer receipt must not stop the other sessions.
      }
    }).finally(() => {
      if (this.checkingAnswers.get(cardId) === work) this.checkingAnswers.delete(cardId);
    });
    this.checkingAnswers.set(cardId, work);
  }

  private startSealedRead(run: RunRecord): void {
    if (this.observingItems.has(run.run_id) || this.observingRuns.has(run.run_id) || this.closed) return;
    const work = this.enqueue(async () => {
      if (this.closed) return;
      try {
        await this.readPlannedRun(run);
      } catch (error) {
        this.store.setMeta(`item_retry:${run.run_id}`, "1");
        this.store.setMeta(`item_more:${run.run_id}`, "1");
        this.noteApplyWait(run, error);
      }
    }).finally(() => {
      if (this.observingItems.get(run.run_id) === work) this.observingItems.delete(run.run_id);
    });
    this.observingItems.set(run.run_id, work);
  }

  private async waitForObserves(): Promise<void> {
    await this.waitForReads(this.observingRuns);
    await this.waitForItemReads();
  }

  private async waitForReads(pending: Map<string, Promise<void>>): Promise<void> {
    while (pending.size > 0) {
      const waiting = [...pending.entries()]
        .filter(([runId]) => !this.runReadInFlight(runId))
        .map(([, work]) => work);
      if (waiting.length === 0) return;
      await Promise.race([
        ...waiting,
        new Promise<void>((resolve) => { setTimeout(resolve, 10); }),
      ]);
    }
  }

  /** Wait for sealed item reads, and leave a hung read in flight for the next cycle. */
  private async waitForItemReads(): Promise<void> {
    const started = Date.now();
    while (this.observingItems.size > 0) {
      await Promise.race([
        ...this.observingItems.values(),
        new Promise<void>((resolve) => { setTimeout(resolve, 10); }),
      ]);
      const hung = [...this.observingItems.keys()].every((runId) => this.runReadInFlight(runId));
      if (hung && Date.now() - started >= 80) return;
    }
  }

  private runReadInFlight(runId: string): boolean {
    if (this.runtime.busy(`getRun:${runId}`)) return true;
    const run = this.store.run(runId);
    return !!run && this.runtime.busy(`listItems:${runId}:${run.items_cursor}`);
  }

  /**
   * Snapshot, item page, and projection for one run. A hung read stays on this
   * run. Sibling runs commit as soon as their own replies arrive.
   */
  private async observeOneRun(run: RunRecord): Promise<void> {
    let snapshot: RunSnapshot | undefined;
    try {
      snapshot = await this.io(`getRun:${run.run_id}`, () => this.kernel.getRun(run.run_id));
    } catch (error) {
      if (this.closed) return;
      await this.settleObserveError(run, error);
      return;
    }
    if (this.closed) return;
    const local = this.store.run(run.run_id) ?? run;
    const status = snapshot.status ?? local.status;
    try {
      const readable = await this.liveRunsToRead([{ ...local, status }]);
      if (this.closed) return;
      await this.observe(snapshot, readable.has(run.run_id));
    } catch (error) {
      if (this.closed) return;
      await this.settleObserveError(this.store.run(run.run_id) ?? run, error);
    }
  }

  private async settleObserveError(run: RunRecord, error: unknown): Promise<void> {
    if (this.closed) return;
    const current = this.store.run(run.run_id) ?? run;
    if (error instanceof KernelRequestError && error.httpStatus === 404 && !current.applied) {
      if (current.summary && mayExecute(resolveOutcome(current))) this.showFinal(current, current.summary);
      this.finishRun(current);
      this.store.updateRun(current.run_id, { status: "failed", applied: 1 });
      return;
    }
    if (!current.applied) this.noteApplyWait(current, error);
  }

  /**
   * Choose which live snapshots to refresh this poll.
   * A first snapshot, a terminal apply, a wake, and the quiet rotation share
   * this plan. A send does not refresh every other running session.
   */
  private async liveRunsToSnapshot(runs: RunRecord[]): Promise<RunRecord[]> {
    const cursors = runs.map((run) => ({ runId: run.run_id, after: 0 }));
    if (cursors.length === 0) return [];
    const moved = await this.observeWakeIds(cursors);
    const frontChain = this.store.meta("front_chain");
    const follow = runs.flatMap((run) => {
      const unseen = this.store.meta(`status_seen:${run.run_id}`) !== "1" && !this.snappedRuns.has(run.run_id);
      const applying = TERMINAL.has(run.status) && !run.applied;
      const retry = this.store.meta(`item_retry:${run.run_id}`) === "1";
      const current = !!frontChain && run.chain_id === frontChain;
      return unseen || applying || retry || current ? [run.run_id] : [];
    });
    const scan = Number(this.store.meta("status_scan") ?? "0");
    const plan = runsToRead({
      cursors,
      moved,
      follow,
      scan: Number.isFinite(scan) ? scan : 0,
    });
    this.store.setMeta("status_scan", String(plan.nextScan));
    const selected = new Set(plan.runIds);
    return runs.filter((run) => selected.has(run.run_id));
  }

  /**
   * Choose which live item cursors to read this poll.
   * A first page, a terminal apply, a wake, an unfinished page, and the quiet
   * rotation share this plan. Status still comes from the snapshot.
   */
  private async liveRunsToRead(runs: RunRecord[]): Promise<Set<string>> {
    const cursors = liveItemCursors(runs);
    if (cursors.length === 0) return new Set();
    const moved = await this.observeWakeIds(cursors);
    const follow = cursors.flatMap((cursor) => {
      const run = this.store.run(cursor.runId);
      const more = this.store.meta(`item_more:${cursor.runId}`) === "1";
      const retry = this.store.meta(`item_retry:${cursor.runId}`) === "1";
      const unread = this.store.meta(`item_pulled:${cursor.runId}`) !== "1";
      const applying = !!run && TERMINAL.has(run.status) && !run.applied;
      return more || retry || unread || applying ? [cursor.runId] : [];
    });
    const scan = Number(this.store.meta("live_item_scan") ?? "0");
    const plan = runsToRead({
      cursors,
      moved,
      follow,
      scan: Number.isFinite(scan) ? scan : 0,
    });
    this.store.setMeta("live_item_scan", String(plan.nextScan));
    return new Set(plan.runIds);
  }

  private async observeWakeIds(cursors: ItemCursor[]): Promise<string[] | null> {
    if (this.wakeCache !== undefined) return this.wakeCache;
    const ids = new Set<string>();
    let asked = false;
    let failed = false;
    if (this.kernel.runMoves) {
      asked = true;
      try {
        for (const id of await this.io("runMoves", () => this.kernel.runMoves!(cursors))) ids.add(id);
      } catch {
        failed = true;
      }
    }
    if (this.kernel.itemMoves) {
      asked = true;
      try {
        for (const id of await this.io("itemMoves", () => this.kernel.itemMoves!(cursors))) ids.add(id);
      } catch {
        failed = true;
      }
    }
    this.wakeCache = !asked || (failed && ids.size === 0) ? null : [...ids];
    return this.wakeCache;
  }

  private async syncMovedItems(): Promise<void> {
    const cursors = this.itemCursors();
    if (cursors.length === 0) return;
    // A notice only wakes a run. A quiet or failed notice still reconciles
    // a bounded slice, and an unfinished page stays in the follow set.
    let moved: string[] | null = null;
    if (this.kernel.itemMoves) {
      try {
        moved = await this.io("itemMoves", () => this.kernel.itemMoves!(cursors));
      } catch {
        moved = null;
      }
    }
    const follow = cursors.flatMap((cursor) => {
      const more = this.store.meta(`item_more:${cursor.runId}`) === "1";
      const retry = this.store.meta(`item_retry:${cursor.runId}`) === "1";
      return more || retry ? [cursor.runId] : [];
    });
    const scan = Number(this.store.meta("item_scan") ?? "0");
    const plan = runsToRead({
      cursors,
      moved,
      follow,
      scan: Number.isFinite(scan) ? scan : 0,
    });
    this.store.setMeta("item_scan", String(plan.nextScan));
    for (const runId of plan.runIds) {
      const run = this.store.run(runId);
      if (!run) continue;
      this.startSealedRead(run);
    }
  }

  /**
   * Front runs, plus background tasks that already have somewhere to deliver.
   * A stopped task drops late products, so its cursor is not read again.
   */
  private itemCursors(): ItemCursor[] {
    const deliverable = new Set(
      this.store.tasks().flatMap((task) =>
        task.origin_bubble_id && task.status !== "stopped" && task.status !== "stopping" ? [task.id] : []),
    );
    return openItemCursors(this.store.runs(), deliverable);
  }

  /**
   * One selected run: refresh a missing session at most once, then read its
   * item cursor. Display only. This does not start a run.
   */
  private async readPlannedRun(run: RunRecord): Promise<void> {
    const priorThread = run.source_thread_id;
    const current = await this.refreshSealedSource(run);
    if (this.closed) return;
    const caughtUp = await this.consumeSealedItems(current);
    if (this.closed) return;
    this.store.setMeta(`item_more:${run.run_id}`, caughtUp ? "0" : "1");
    if (this.store.meta(`item_retry:${run.run_id}`) === "1") this.store.setMeta(`item_retry:${run.run_id}`, "0");
    this.noteSealedFace(run.run_id, priorThread);
    const sealed = this.store.run(run.run_id);
    if (sealed) this.retireEmptyNotices(sealed);
  }

  /**
   * Learn the source session for an empty front run that has never been checked
   * on a later poll. A snapshot fetched earlier in this poll is not fetched again.
   */
  private async refreshSealedSource(run: RunRecord): Promise<RunRecord> {
    if (run.role !== "front" || run.source_thread_id?.trim() || run.summary?.trim() || !run.bubble_id) return run;
    if (this.messages.usesResultList(run)) return run;
    if (this.snappedRuns.has(run.run_id) || this.store.meta(`source_checked:${run.run_id}`) === "1") return run;
    try {
      const snapshot = await this.io(`getRun:${run.run_id}`, () => this.kernel.getRun(run.run_id));
      if (this.closed) return run;
      if (snapshot.status === "completed") this.rememberSource(run.run_id, snapshot.source_thread_id);
    } catch (error) {
      if (error instanceof KernelRequestError && error.httpStatus === 404) {
        this.store.setMeta(`source_checked:${run.run_id}`, "1");
        return run;
      }
      throw error;
    }
    const latest = this.store.run(run.run_id) ?? run;
    if (!latest.source_thread_id?.trim()) this.store.setMeta(`source_checked:${run.run_id}`, "1");
    return latest;
  }

  /**
   * Match the task line to the sealed result face.
   * Visible stays completed. Quiet is 无新内容. Missing stays 正在同步结果.
   * A front run with no result keeps the empty notice.
   */
  private noteSealedFace(runId: string, priorThread: string | null): void {
    const latest = this.store.run(runId);
    if (!latest || latest.status !== "completed" || !latest.applied) return;
    const face = this.messages.resultFace(latest);
    if (latest.role === "front" && face === "missing") {
      if (latest.result_kind === "empty") {
        this.clearEmptyResult(latest.run_id);
        return;
      }
      if (latest.result_kind === "truncated" || latest.result_kind === "quiet" || latest.result_kind === "error") return;
      const notice = this.store.bubble(`b-${latest.run_id}-empty`);
      if (!notice || latest.source_thread_id !== priorThread) this.showEmptyResult(latest);
      return;
    }
    if (latest.role !== "task" || !latest.task_id) return;
    const task = this.store.task(latest.task_id);
    if (!task) return;
    if (latest.result_kind === "truncated") {
      const partial = (latest.summary ?? "").trim();
      this.store.updateTask(task.id, {
        status: "done",
        status_line: partial ? `${partial}\n回答已截断` : "回答已截断",
      });
      return;
    }
    const next = nextTaskFace({
      taskRunId: task.run_id,
      runId: latest.run_id,
      taskStatus: task.status,
      face,
      waiting: this.taskWaiting(latest.run_id),
    });
    if (next) this.store.updateTask(task.id, next);
  }

  /** An open client-tool question keeps the task line on that wait. */
  private taskWaiting(runId: string): boolean {
    return this.store.cards().some((card) => {
      if (card.type !== "question" || card.run_id !== runId) return false;
      return card.status === "open" || card.status === "continuing" || card.status === "checking";
    });
  }

  /**
   * Read the delivery feed until a valid empty page, then show what is still notify.
   * A failed or unreadable page keeps the cursor. A missing feed does not show
   * a report that was saved earlier. This does not start a run.
   */
  private async syncScheduleDeliveries(): Promise<void> {
    if (!this.kernel.listScheduleDeliveries) return;
    if (this.deliveryRetryAt > Date.now()) return;
    let after = this.store.meta("delivery_cursor");
    let show = false;
    try {
      for (let pageNo = 0; pageNo < DELIVERY_READ_LIMIT && !show; pageNo += 1) {
        const pending = this.store.deliveries().some((row) => row.shown === 0);
        const page = await this.io(`deliveries:${after ?? ""}`, () => this.kernel.listScheduleDeliveries!(after, {
          retain: Boolean(after) || pending,
        }), "delivery");
        const status = page.status ?? (page.deliveries.length === 0 ? "caught_up" : "page");
        if (page.error) this.store.setMeta("delivery_error", page.error);
        const action = deliveryFeedAction({
          status,
          hasCursor: Boolean(after),
          hasPending: pending,
        });
        if (action.retry) {
          this.noteDeliveryRetry();
          return;
        }
        if (!action.show && !action.advance) return;
        if (action.advance) {
          const ordered = [...page.deliveries].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
          if (!page.cursor || page.cursor === after) {
            this.noteDeliveryRetry();
            return;
          }
          const nextCursor = page.cursor;
          this.store.transaction(() => {
            for (const delivery of ordered) this.deliveries.ingest(delivery);
            this.store.setMeta("delivery_cursor", nextCursor);
          });
          after = nextCursor;
          this.deliveryFailures = 0;
          this.deliveryRetryAt = 0;
          continue;
        }
        show = true;
      }
    } catch {
      this.noteDeliveryRetry();
      return;
    }
    if (!show) return;
    this.deliveryFailures = 0;
    this.deliveryRetryAt = 0;
    this.store.setMeta("delivery_error", "");
    this.deliveries.project();
  }

  /** The next poll reads the same cursor. The first failure does not wait. */
  private noteDeliveryRetry(): void {
    this.deliveryFailures += 1;
    this.deliveryRetryAt = Date.now() + nextDeliveryDelay(this.deliveryFailures);
  }

  /** Display-only catch-up from the persisted item cursor. Does not start a run. */
  private async consumeSealedItems(run: RunRecord): Promise<boolean> {
    let current = run;
    let caughtUp = false;
    for (let page = 0; page < 20 && !caughtUp; page += 1) {
      const pulled = await this.readItemPage(current);
      if (this.closed) return caughtUp;
      caughtUp = pulled.caughtUp;
      try {
        this.store.transaction(() => {
          this.commitPulledItems(current, pulled);
          const latest = this.store.run(run.run_id) ?? current;
          if (this.notedQuiet(latest.run_id)) return;
          const summary = latest.summary?.trim() ?? "";
          if (!summary && !this.messages.usesResultList(latest)) return;
          this.projectSealedReplies(latest, summary);
          this.retireEmptyNotices(this.store.run(latest.run_id) ?? latest);
        });
      } catch (error) {
        this.pulledCursors.delete(pulled.token);
        throw error;
      }
      this.pulledCursors.add(pulled.token);
      current = this.store.run(run.run_id) ?? current;
    }
    return caughtUp;
  }

  /** Saved result messages, or the summary when no result list exists. Display only. */
  private projectSealedReplies(run: RunRecord, summary: string): void {
    // Quiet, empty, failure, and truncation are status. Their summary is not a reply to parse.
    if (mayExecute(resolveOutcome(run)) && !this.messages.usesResultList(run)) {
      if (summary.trim()) this.messages.showPrimary(run, 0, summary.trim(), run.task_id);
    }
    this.messages.showAdditional(run);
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

  async trySchedule(scheduleId: string): Promise<void> {
    await this.enqueue(async () => {
      await this.io(`tryFlow:${scheduleId}`, () => this.kernel.tryFlow(scheduleId), "interactive");
      this.system("text", "已单独试跑，不影响下次定时。");
    });
  }

  async setScheduleEnabled(scheduleId: string, enabled: boolean): Promise<void> {
    await this.enqueue(async () => {
      const flow = (await this.io("listFlows", () => this.kernel.listFlows())).find((item) => item.id === scheduleId);
      if (!flow) throw new AgentError("找不到这个定时任务");
      const saved = await this.io(`updateFlow:${scheduleId}`, () => this.kernel.updateFlow(scheduleId, {
        ...flow.config,
        enabled,
      }), "interactive");
      for (const card of this.store.cards()) {
        if (card.type !== "schedule") continue;
        const payload = JSON.parse(card.payload) as { schedule_id?: unknown };
        if (payload.schedule_id !== scheduleId) continue;
        this.savePayload(card.id, { enabled: saved.enabled, ...(saved.next_run_at ? { next_run_at: saved.next_run_at } : {}) });
      }
      this.system("text", enabled ? "已恢复定时任务。" : "已暂停定时任务。");
    });
  }

  async showScheduleHistory(scheduleId: string): Promise<void> {
    await this.enqueue(async () => {
      const runs = await this.io(`flowActivity:${scheduleId}`, () => this.kernel.flowActivity(scheduleId));
      if (runs.length === 0) {
        this.system("text", "还没有执行记录。");
        return;
      }
      const lines = runs.map((run) => {
        const when = formatStamp(run.started_at, this.timeZone);
        const summary = run.summary?.trim();
        return summary ? `${when} · ${run.status} · ${summary}` : `${when} · ${run.status}`;
      });
      this.system("text", lines.join("\n"));
    });
  }

  async listSchedules(): Promise<void> {
    await this.enqueue(async () => {
      const flows = await this.io("listFlows", () => this.kernel.listFlows());
      if (flows.length === 0) {
        this.system("text", "现在没有定时任务。");
        return;
      }
      this.system("text", flows.map((flow) => flow.name || flow.id).join("\n"));
    });
  }

  private async settleUnresolved(cardId: string, choice: "released" | "left"): Promise<void> {
    const run = this.openUnresolvedRun(cardId);
    if (!run || this.stopping.has(run.run_id)) return;
    this.stopping.add(run.run_id);
    this.saveUnresolved(run.run_id, { requested: choice, notice: "正在结束这一轮" });
    try {
      const stopped = await this.io(`stop:${run.run_id}`, () => this.kernel.stopRun(run.run_id), "interactive");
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
    const run = this.store.run(runId);
    if (!card || !run) return false;
    const payload = JSON.parse(card.payload) as { requested?: unknown };
    if (payload.requested !== "released" && payload.requested !== "left") return false;
    this.store.updateRun(runId, { status, output_state: payload.requested });
    if (run.bubble_id) this.committer.finishTurn(run.bubble_id);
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
    if (!card || card.type !== "unresolved" || !card.run_id) return null;
    const payload = JSON.parse(card.payload) as { output?: unknown; requested?: unknown };
    if (payload.output !== "unresolved") return null;
    const run = this.store.run(card.run_id);
    if (!run || TERMINAL.has(run.status) || RELEASED.has(run.output_state ?? "")) return null;
    return run;
  }

  private pendingEmptyRun(run: RunRecord): boolean {
    if (run.result_kind === "truncated" || run.result_kind === "quiet" || run.result_kind === "error" || run.result_kind === "empty") return false;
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
        type: "session",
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

  private showTruncatedContinue(run: RunRecord, summary: string): void {
    const partial = summary.trim();
    if (partial && partial !== "QUIET") {
      this.messages.showPrimary(run, 0, `${partial}\n回答已截断`, null);
    }
    if (run.role === "task" && run.task_id) {
      const visible = partial ? `${partial}\n回答已截断` : "回答已截断";
      this.store.updateTask(run.task_id, { status_line: visible });
      return;
    }
    const thread = run.source_thread_id?.trim() || "";
    const cardId = `card-${run.run_id}-continue`;
    if (this.store.card(cardId)) return;
    const bubble = this.system("card", "回答已截断。可以继续这一轮，不会自动重跑。", null, `b-${run.run_id}-continue`);
    this.store.insertCard({
      id: cardId,
      bubble_id: bubble.id,
      type: "continue",
      status: "open",
      run_id: run.run_id,
      question_id: null,
      client_request_id: null,
      payload: JSON.stringify({
        thread_id: thread || null,
        run_id: run.run_id,
        chain_id: run.chain_id,
        executor_id: run.executor_id,
      }),
    });
  }

  async continueTruncated(cardId: string): Promise<void> {
    await this.enqueue(async () => {
      const card = this.store.card(cardId);
      if (!card || card.status !== "open") return;
      if (card.type !== "continue") return;
      const payload = JSON.parse(card.payload) as { run_id?: string; notice?: string | null };
      const runId = payload.run_id?.trim() || card.run_id || "";
      const run = runId ? this.store.run(runId) ?? undefined : undefined;
      const clientId = `continue-${card.id}`;
      const existing = this.store.bubbleByClient(clientId);
      const started = existing != null && this.store.runByBubble(existing.id) != null;
      if (existing && (started || existing.turn_state !== "done")) {
        this.store.updateCard(card.id, { status: "done" });
        return;
      }
      this.executors = await this.io("listExecutors", () => this.kernel.listExecutors());
      const blocked = this.continueBlock(run);
      if (blocked) {
        this.savePayload(card.id, { notice: blocked });
        const bubble = this.store.bubble(card.bubble_id);
        if (bubble && bubble.body !== blocked) this.store.updateBubble(bubble.id, { body: blocked });
        return;
      }
      if (!run) return;
      const request: StartRunInput = {
        chainId: run.chain_id,
        executorId: run.executor_id,
        task: "继续刚才被截断的回答",
        clientRequestId: clientId,
        continue: true,
      };
      this.store.transaction(() => {
        if (existing) {
          this.store.updateBubble(existing.id, {
            turn_state: "pending",
            note: null,
            start_request: serializeStartRequest(request),
            client_request_id: request.clientRequestId,
            target_executor_id: request.executorId,
            target_chain_id: request.chainId,
          });
          this.store.backfillCommands();
          const command = this.store.commandByBubble(existing.id);
          if (command) {
            this.committer.reopenContinue(command.command_id, {
              payload: serializeStartRequest(request),
              executor_id: request.executorId,
              chain_id: request.chainId,
            });
          }
        } else {
          const bubble = this.userBubble(request.task, clientId, this.nextUserSeq());
          bubble.start_request = serializeStartRequest(request);
          bubble.client_request_id = request.clientRequestId;
          bubble.target_executor_id = request.executorId;
          bubble.target_chain_id = request.chainId;
          this.insertUserTurn(bubble, "continue");
        }
        this.store.updateCard(card.id, { status: "done", client_request_id: clientId });
        this.savePayload(card.id, { notice: null });
        const prompt = this.store.bubble(card.bubble_id);
        const ready = "回答已截断。可以继续这一轮，不会自动重跑。";
        if (prompt && prompt.body !== ready) this.store.updateBubble(prompt.id, { body: ready });
        this.markFollowUp();
      });
    });
    await this.poll();
  }

  /** Recheck a queued continue before it starts. A submitted request keeps reconciling. */
  private continueStillBound(bubble: BubbleRecord, request: StartRunInput): boolean {
    if (!this.isContinueRequest(request)) return true;
    if (bubble.turn_state !== "pending") return true;
    const cardId = request.clientRequestId.slice("continue-".length);
    const card = this.store.card(cardId);
    const payload = card ? JSON.parse(card.payload) as { run_id?: string } : {};
    const runId = payload.run_id?.trim() || card?.run_id || "";
    const run = runId ? this.store.run(runId) ?? undefined : undefined;
    const blocked = this.continueBlock(run);
    if (!blocked) return true;
    this.committer.rejectStart(bubble.id);
    this.reopenContinueCard(request, blocked);
    return false;
  }

  /**
   * Queued and started continue requests stay closed.
   * A definite rejection reopens the card. An unknown start stays running for the same request id.
   */
  private settleFrontStartError(
    bubble: BubbleRecord,
    request: StartRunInput,
    error: unknown,
    alreadySubmitted: boolean,
  ): void {
    this.within(bubble.id, () => this.settleStartFailure(bubble, request, error, alreadySubmitted));
  }

  private settleStartFailure(
    bubble: BubbleRecord,
    request: StartRunInput,
    error: unknown,
    alreadySubmitted: boolean,
  ): void {
    const current = this.store.bubble(bubble.id) ?? bubble;
    const continueRequest = this.isContinueRequest(request);
    const decision = classifyStartFailure({
      error,
      alreadySubmitted,
      hasLocalRun: Boolean(this.store.runByBubble(current.id)),
    });
    if (decision === "busy") {
      this.committer.markStartReconciling(current.id);
      return;
    }
    if (decision === "conflict") {
      this.committer.markStartReconciling(current.id, "同一请求的内容不一致，已停止派发。请核对该请求。");
      return;
    }
    if (decision === "rejected") {
      this.committer.rejectStart(current.id);
      const message = error instanceof KernelRequestError ? startErrorMessage(error) : "这一轮没有开始";
      this.system("text", message);
      if (continueRequest) this.reopenContinueCard(request, message);
      return;
    }
    const uncertain = error instanceof KernelRequestError && error.code === "execution_start_uncertain";
    const note = uncertain && error instanceof KernelRequestError
      ? startErrorMessage(error)
      : START_WAIT_NOTE;
    this.committer.reconcilingStart(current.id, note, true);
  }

  private reopenContinueCard(request: StartRunInput, notice: string): void {
    if (!request.clientRequestId.startsWith("continue-")) return;
    const card = this.store.card(request.clientRequestId.slice("continue-".length));
    if (!card) return;
    this.store.updateCard(card.id, { status: "open" });
    this.savePayload(card.id, { notice });
    const prompt = this.store.bubble(card.bubble_id);
    if (prompt && prompt.body !== notice) this.store.updateBubble(prompt.id, { body: notice });
  }

  /** A continue card closed before its run started can be tried again. */
  private recoverClosedContinues(): void {
    for (const card of this.store.cards()) {
      if (card.status !== "done" || card.type !== "continue") continue;
      const bubble = this.store.bubbleByClient(`continue-${card.id}`);
      if (!bubble || bubble.turn_state !== "done" || this.store.runByBubble(bubble.id)) continue;
      const notice = "这一轮还没有续上。可以再试一次。";
      this.store.updateCard(card.id, { status: "open" });
      this.savePayload(card.id, { notice });
      const prompt = this.store.bubble(card.bubble_id);
      if (prompt && prompt.body !== notice) this.store.updateBubble(prompt.id, { body: notice });
    }
  }

  /** Why this truncated turn cannot be continued automatically. Null means the original run can resume. */
  private continueBlock(run: RunRecord | undefined): string | null {
    if (!run || !run.chain_id.trim() || !run.executor_id.trim()) {
      return "找不到原来的运行，请打开原会话后手动继续。";
    }
    const executor = this.executors.find((item) => item.id === run.executor_id);
    if (!executor?.continue) {
      return "原来的执行器不能续上这一轮。请打开原会话后手动继续。";
    }
    if (this.laterTurnOnChain(run)) {
      return "这一轮之后已有新的对话，不能自动续上。请打开原会话后手动继续。";
    }
    return null;
  }

  /** A later front turn, or a later queued message on the same chain, means continue would resume the wrong context. */
  private laterTurnOnChain(run: RunRecord): boolean {
    const origin = run.bubble_id ? this.store.bubble(run.bubble_id) : null;
    if (!origin) return false;
    for (const item of this.store.runs()) {
      if (item.run_id === run.run_id || item.chain_id !== run.chain_id || item.role !== "front") continue;
      const bubble = item.bubble_id ? this.store.bubble(item.bubble_id) : null;
      if (bubble && this.bubbleAfter(origin, bubble)) return true;
    }
    const frontChain = this.store.meta("front_chain");
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || bubble.id === origin.id || bubble.turn_state === "cancelled") continue;
      if (bubble.client_id?.startsWith("continue-")) continue;
      const saved = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
      const chainId = saved?.chainId ?? bubble.target_chain_id ?? (bubble.turn_state === "pending" ? frontChain : null);
      if (chainId !== run.chain_id) continue;
      if (this.bubbleAfter(origin, bubble)) return true;
    }
    return false;
  }

  private bubbleAfter(origin: BubbleRecord, other: BubbleRecord): boolean {
    if (origin.seq != null && other.seq != null) return other.seq > origin.seq;
    if (other.created_at !== origin.created_at) return other.created_at > origin.created_at;
    return other.id > origin.id;
  }

  private showCloseReason(run: RunRecord, reason: string): void {
    const thread = run.source_thread_id?.trim() || "";
    const where = thread ? `原会话是 ${thread}。` : `运行 ${run.run_id} 还没有可打开的原会话。`;
    const body = `${reason.replace(/[。]+$/, "")}。${where}不会重新执行。`;
    const bubbleId = `b-${run.run_id}-close`;
    this.clearUnresolved(run.run_id);
    const bubble = this.system("card", body, null, bubbleId);
    if (bubble.body !== body) this.store.updateBubble(bubble.id, { body });
  }

  private clearEmptyResult(runId: string): void {
    this.store.deleteCard(`card-${runId}-empty`);
    this.store.deleteBubble(`b-${runId}-empty`);
  }

  /** A visible answer replaces the empty and close notices for that run. */
  private retireEmptyNotices(run: RunRecord): void {
    const latest = this.store.run(run.run_id) ?? run;
    if (!this.arrivedAnswer(latest)) return;
    this.clearEmptyResult(latest.run_id);
    this.clearUnresolved(latest.run_id);
    this.store.deleteBubble(`b-${latest.run_id}-close`);
  }

  /**
   * A later result item can show an answer. Status text on an empty, quiet,
   * failed, or truncated run is not that answer.
   */
  private arrivedAnswer(run: RunRecord): boolean {
    return arrivedAnswer({
      outcome: resolveOutcome(run),
      usesResultList: this.messages.usesResultList(run),
      face: this.messages.resultFace(run),
    });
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
        type: "unresolved",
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
    if (!this.store.card(`card-${runId}-unresolved`) && !this.store.bubble(`b-${runId}-unresolved`)) return;
    this.store.deleteCard(`card-${runId}-unresolved`);
    this.store.deleteBubble(`b-${runId}-unresolved`);
  }

  private rememberSource(runId: string, threadId: string | undefined): void {
    const thread = threadId?.trim();
    if (!thread) return;
    const current = this.store.run(runId);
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
    const latest = this.store.run(run.run_id) ?? run;
    if (this.notedQuiet(latest.run_id)) return;
    const summary = latest.summary?.trim() ? latest.summary : "";
    if (!summary || latest.applied) return;
    this.showFinal(latest, summary);
    if (summary.trim()) this.clearUnresolved(run.run_id);
    this.messages.showAdditional(this.store.run(run.run_id) ?? latest);
  }

  /** A user already continued or left. A later verified result can still be shown once. */
  private async projectReleased(run: RunRecord): Promise<void> {
    if (run.applied) return;
    const caughtUp = await this.pullItems(run);
    const latest = this.store.run(run.run_id) ?? run;
    if (this.notedQuiet(latest.run_id)) {
      this.store.updateRun(run.run_id, { applied: 1, summary: "QUIET", result_kind: "quiet", more_messages: null });
      this.finishRun(this.store.run(run.run_id) ?? latest);
      return;
    }
    const summary = latest.summary?.trim() ? latest.summary : "";
    if (!summary || !caughtUp) return;
    this.showFinal(latest, summary);
    if (summary.trim()) this.clearUnresolved(run.run_id);
    this.store.transaction(() => {
      this.messages.showAdditional(latest);
      this.store.updateRun(run.run_id, { applied: 1 });
    });
    const finished = this.store.run(run.run_id) ?? latest;
    this.finishRun(finished);
  }

  private async observe(snapshot: RunSnapshot, pull = true): Promise<void> {
    const local = this.store.run(snapshot.run_id);
    if (!local) return;
    if (!this.orchestration.acceptsSnapshot(local, snapshot)) throw new Error("Group run identity mismatch");
    const binding = this.store.meta(`agent-binding:${local.chain_id}`);
    if (local.role === "front" && binding) {
      let expected: { target: string; executor: string; installation: string };
      try { expected = JSON.parse(binding); } catch { throw new Error("Invalid conversation Agent binding"); }
      if (!expected?.target?.startsWith("agent-source:") || !expected.executor || !expected.installation ||
          snapshot.chain_id !== local.chain_id || !matchesRunSelection(expected.target, snapshot, expected))
        throw new Error("Conversation Agent identity mismatch");
    }
    this.snappedRuns.add(snapshot.run_id);
    this.store.setMeta(`status_seen:${local.run_id}`, "1");
    if (RELEASED.has(local.output_state ?? "")) {
      await this.projectReleased(local);
      return;
    }
    const terminalSummary = TERMINAL.has(snapshot.status) ? snapshot.summary?.trim() : "";
    if (local.status !== snapshot.status || (terminalSummary && local.summary !== terminalSummary) || (snapshot.result_kind && local.result_kind !== snapshot.result_kind)) {
      this.store.updateRun(local.run_id, {
        status: snapshot.status,
        ...(terminalSummary ? { summary: terminalSummary } : {}),
        ...(snapshot.result_kind ? { result_kind: snapshot.result_kind } : {}),
      });
    }
    if (terminalSummary) local.summary = terminalSummary;
    const caughtUp = pull
      ? await this.pullItems(local)
      : this.store.meta(`item_more:${local.run_id}`) !== "1";
    if (pull) this.store.setMeta(`item_pulled:${local.run_id}`, "1");
    const stopped = this.taskStopped(local);
    this.rememberSource(local.run_id, snapshot.source_thread_id);
    const sourced = this.store.run(local.run_id) ?? local;
    if (!stopped) this.syncQuestions(sourced, snapshot.questions);
    if (!stopped) await this.syncPendingCalls(sourced, snapshot.pending_calls ?? []);
    const held = this.store.run(local.run_id);
    if (held && !TERMINAL.has(held.status) && held.role === "front") {
      if (held.output_state === "unresolved" && held.activity_state !== "working" && !held.summary?.trim() && !this.awaitingFirstUpdate(held)) {
        this.showUnresolved(held);
      } else this.clearUnresolved(held.run_id);
    }
    if (held && !TERMINAL.has(held.status) && (held.role === "front" || held.role === "task")
      && caughtUp && !held.applied && held.summary?.trim()) {
      await this.projectOpenResult(held);
    }
    if (!TERMINAL.has(snapshot.status) || local.applied) {
      return;
    }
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
    const notedQuiet = this.notedQuiet(local.run_id) && snapshot.status === "completed";
    if (notedQuiet) this.store.updateRun(local.run_id, { summary: "QUIET", result_kind: "quiet", more_messages: null });
    const latest = this.store.run(local.run_id) ?? local;
    const summary = notedQuiet ? "QUIET" : (snapshot.summary?.trim() ? snapshot.summary : latest.summary ?? "");
    const outcome = notedQuiet ? "quiet" : resolveOutcome({
      status: snapshot.status,
      summary,
      result_kind: snapshot.result_kind ?? latest.result_kind,
    });
    if (!stopped && outcome === "empty" && !snapshot.result_kind && !summary.trim() && snapshot.status === "completed" && local.role === "front") {
      const current = this.store.run(local.run_id) ?? local;
      this.rememberSource(local.run_id, snapshot.source_thread_id);
      this.showEmptyResult(this.store.run(local.run_id) ?? current);
    }
    const fresh = this.store.run(local.run_id) ?? local;
    // An empty task summary is not QUIET. The result may still arrive on the item cursor.
    const awaitingTaskResult = !stopped
      && local.role === "task"
      && snapshot.status === "completed"
      && outcome === "empty"
      && !snapshot.result_kind
      && !this.messages.usesResultList(fresh);
    const closeReason = closeReasonOf({ ...snapshot, result_kind: snapshot.result_kind ?? outcome });
    if (!stopped && outcome === "quiet") {
      this.clearUnresolved(fresh.run_id);
      if (fresh.role === "task" && fresh.task_id) this.store.updateTask(fresh.task_id, { status_line: "无新内容" });
    } else if (!stopped && outcome === "truncated") {
      this.showTruncatedContinue(fresh, summary);
      this.clearUnresolved(fresh.run_id);
    } else if (!stopped && (outcome === "empty" || outcome === "error") && fresh.role === "front") {
      const settled = this.store.run(fresh.run_id) ?? fresh;
      const alreadyNamed = (settled.output_state === "unresolved" || settled.output_state === "closed") && !summary.trim();
      if (!alreadyNamed) {
        this.showCloseReason(fresh, closeReason || (outcome === "empty" ? "这一轮没有新的回答" : "failed"));
      }
    } else if (!stopped && (outcome === "empty" || outcome === "error") && fresh.role === "task" && fresh.task_id) {
      this.store.updateTask(fresh.task_id, { status_line: closeReason || (outcome === "empty" ? "这一轮没有新的回答" : "failed") });
    } else if (!stopped && !awaitingTaskResult && mayExecute(outcome)) {
      if (!this.messages.usesResultList(fresh)) this.showFinal(fresh, summary);
    }
    if (summary.trim()) this.clearUnresolved(local.run_id);
    this.store.transaction(() => {
      if (!this.notedQuiet(local.run_id)) this.messages.showAdditional(this.store.run(local.run_id) ?? local);
      const projected = this.store.run(local.run_id) ?? local;
      this.retireEmptyNotices(projected);
      const finished = this.store.run(local.run_id) ?? local;
      this.finishRun(finished);
      this.store.updateRun(local.run_id, { applied: 1, status: snapshot.status });
    });
  }

  private syncQuestions(run: RunRecord, questions: RunQuestion[]): void {
    if (questions.length === 0 && this.store.cardsForRun(run.run_id).length === 0) return;
    const open = new Set(questions.map((question) => question.question_id));
    const liveItems = new Map<string, Set<string>>();
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    for (const question of questions) {
      const items = questionItems({ items: question.items, prompt: question.prompt, options: question.options });
      liveItems.set(question.question_id, new Set(items.map((item) => item.id)));
      const existing = this.store.cardsForRun(run.run_id).filter((card) =>
        card.type === "question" && card.question_id === question.question_id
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
    for (const card of this.store.cardsForRun(run.run_id)) {
      if (card.status !== "open" || !card.question_id) continue;
      // A Core schedule proposal stays open after the model turn ends.
      if (this.readQuestion(card).source === "schedule") continue;
      if (card.question_id.startsWith("call-")) continue;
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
    const bubble = this.within(run.bubble_id, () => this.system("card", body, task?.id ?? null));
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
        ...(question.title ? { title: question.title } : {}),
        ...(question.detail ? { detail: question.detail } : {}),
        ...(question.presentation ? { presentation: question.presentation } : {}),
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

  private notedQuiet(runId: string): boolean {
    return this.store.meta(`quiet:${runId}`) === "1";
  }

  private showFinal(run: RunRecord, summary: string): void {
    const current = this.store.run(run.run_id) ?? run;
    if (this.notedQuiet(current.run_id)) return;
    const text = summary.trim();
    if (!text || !mayExecute(resolveOutcome(current))) return;
    this.messages.showPrimary(run, 0, text, run.task_id);
  }

  private async syncPendingCalls(run: RunRecord, calls: PendingCall[]): Promise<void> {
    for (const call of this.callsInOrder(calls)) await this.applyPendingCall(this.placeForCall(call, run), call);
    this.closeSettledCallCards(run.run_id, calls);
    if (this.scheduleTools) await this.projectScheduleReceipts(this.store.run(run.run_id) ?? run);
  }

  /** stay_quiet ends the turn. A question already waiting in the same batch still gets asked. */
  private callsInOrder(calls: PendingCall[]): PendingCall[] {
    const order = (name: string) => this.orchestration.handles(name) ? -1 : name === "stay_quiet" ? 1 : 0;
    return [...calls].sort((left, right) => order(left.name) - order(right.name));
  }

  private placeForCall(call: PendingCall, run?: RunRecord): CallPlace {
    const local = run ?? this.store.run(call.run_id);
    if (local) {
      return {
        run_id: local.run_id,
        bubble_id: local.bubble_id,
        task_id: local.task_id,
        chain_id: local.chain_id,
      };
    }
    const destination = call.destination_id?.trim() || "";
    return {
      run_id: call.run_id,
      bubble_id: destination && this.store.bubble(destination) ? destination : null,
      task_id: null,
      chain_id: "",
    };
  }

  private canPlaceCard(place: CallPlace): boolean {
    return Boolean(this.store.run(place.run_id) || place.bubble_id);
  }

  private async applyPendingCall(place: CallPlace, call: PendingCall): Promise<void> {
    if (this.orchestration.owns(place.task_id)) {
      if (this.orchestration.ownsCoordinator(place.task_id)) await this.applyCoordinatorTool(place, call);
      else await this.applyWorkerTool(place, call);
      return;
    }
    const saved = this.store.meta(`call:${call.call_id}`);
    if (saved) {
      const accepted = await this.submitCall(place.run_id, call.call_id, JSON.parse(saved) as { result?: unknown; error?: string; quiet?: boolean });
      if (accepted) this.markCallCardsDone(call.call_id);
      return;
    }
    if (this.notedQuiet(place.run_id) && !this.openCallCard(call.call_id)) {
      await this.finishPending(place, call, undefined, "this turn is already quiet");
      return;
    }
    if (call.name === MEMORY_TOOL || call.name === "remember") {
      const kind = call.arguments.kind;
      const text = typeof call.arguments.text === "string" ? call.arguments.text.trim() : "";
      let receipt: { result?: unknown; error?: string } = {};
      this.store.transaction(() => {
        const valid = (kind === "about" || kind === "preference" || kind === "rule" || kind === "log") && text;
        const outcome = valid ? this.learned.learn(call) : null;
        receipt = outcome
          ? { result: { ...outcome, message: memoryLabel(outcome.status, kind === "log") } }
          : { error: "remember needs kind about, preference, rule, or log and a line of text" };
        recordMemoryResult(this.store, place.run_id, outcome?.status ?? "invalid", kind === "log");
        this.store.setMeta(`call:${call.call_id}`, JSON.stringify(receipt));
      });
      await this.submitCall(place.run_id, call.call_id, receipt);
      return;
    }
    if (call.name === "stay_quiet") {
      this.store.setMeta(`quiet:${place.run_id}`, "1");
      if (place.task_id) this.store.updateTask(place.task_id, { status_line: "无新内容" });
      await this.finishPending(place, call, { status: "noted" }, undefined, true);
      return;
    }
    if (call.name === "ask_user") {
      await this.openAskCall(place, call);
      return;
    }
    if (call.name === "send_message") {
      await this.openSendCall(place, call);
      return;
    }
    if (this.orchestration.handles(call.name)) {
      await this.applyOwnedTool(this.orchestration, place, call);
      return;
    }
    if (call.name === "start_task") {
      if (this.orchestration.plannedIn(place.run_id)) {
        await this.finishPending(place, call, undefined, "本轮已提交协作计划，不能另外启动后台任务");
        return;
      }
      await this.startTaskCall(place, call);
      return;
    }
    await this.finishPending(place, call, undefined, `unknown tool ${call.name}`);
  }

  /** Worker tools are accepted only from the run that declared them. An unanswered question leaves the call pending. */
  private async applyWorkerTool(place: CallPlace, call: PendingCall): Promise<void> {
    const saved = this.store.meta("call:" + call.call_id);
    if (saved) {
      await this.submitCall(place.run_id, call.call_id, JSON.parse(saved));
      return;
    }
    const run = this.store.run(place.run_id);
    const task = place.task_id ? this.store.task(place.task_id) : undefined;
    const request = task?.start_request ? parseStartRequest(task.start_request) : null;
    if (!this.orchestration.handlesWorker(call.name)) {
      await this.finishPending(place, call, undefined, "group tasks have no client tools");
      return;
    }
    if (!run || run.run_id !== call.run_id || task?.run_id !== run.run_id || !request?.clientTools?.some((t) => t.name === call.name)) {
      await this.finishPending(place, call, undefined, "这次运行没有声明该工具");
      return;
    }
    await this.orchestration.refreshAddresses(true);
    let receipt: { result?: unknown; error?: string };
    try {
      let waiting = false;
      this.store.transaction(() => {
        const result = this.orchestration.applyWorker({ runId: run.run_id, taskId: place.task_id, callId: call.call_id }, call.name, call.arguments);
        waiting = result === undefined;
        if (!waiting) this.store.setMeta("call:" + call.call_id, JSON.stringify({ result }));
      });
      if (waiting) return;
      receipt = JSON.parse(this.store.meta("call:" + call.call_id)!);
    } catch (error) {
      if (!(error instanceof GroupError)) throw error;
      await this.finishPending(place, call, undefined, error.message);
      return;
    }
    await this.submitCall(place.run_id, call.call_id, receipt);
  }

  /** Coordinator tools are accepted only from the active coordinator run that declared them. */
  private async applyCoordinatorTool(place: CallPlace, call: PendingCall): Promise<void> {
    const saved = this.store.meta("call:" + call.call_id);
    if (saved) {
      await this.submitCall(place.run_id, call.call_id, JSON.parse(saved));
      return;
    }
    const run = this.store.run(place.run_id);
    const task = place.task_id ? this.store.task(place.task_id) : undefined;
    const request = task?.start_request ? parseStartRequest(task.start_request) : null;
    if (!this.orchestration.handlesCoordinator(call.name)) {
      await this.finishPending(place, call, undefined, "group tasks have no client tools");
      return;
    }
    if (!run || run.run_id !== call.run_id || task?.run_id !== run.run_id || !request?.clientTools?.some((t) => t.name === call.name)) {
      await this.finishPending(place, call, undefined, "这次运行没有声明该工具");
      return;
    }
    await this.orchestration.refreshAddresses(true);
    let receipt: { result?: unknown; error?: string };
    try {
      this.store.transaction(() => {
        const result = this.orchestration.applyCoordinator(
          { runId: run.run_id, taskId: place.task_id, callId: call.call_id },
          call.name,
          call.arguments,
          this.executors,
        );
        this.store.setMeta("call:" + call.call_id, JSON.stringify({ result }));
      });
      receipt = JSON.parse(this.store.meta("call:" + call.call_id)!);
    } catch (error) {
      if (!(error instanceof GroupError)) throw error;
      await this.finishPending(place, call, undefined, error.message);
      return;
    }
    await this.submitCall(place.run_id, call.call_id, receipt);
  }

  /** Route a module tool only from the front turn that declared it. The receipt commits with the module state. */
  private async applyOwnedTool(owner: ToolOwner, place: CallPlace, call: PendingCall): Promise<void> {
    const run = this.store.run(place.run_id);
    const origin = run?.bubble_id ? this.store.bubble(run.bubble_id) : null;
    const request = origin?.start_request ? parseStartRequest(origin.start_request) : null;
    if (
      !run ||
      run.role !== "front" ||
      run.run_id !== call.run_id ||
      !origin ||
      origin.role !== "user" ||
      !origin.conversation_id ||
      origin.schedule_ref ||
      !request?.clientTools?.some((t) => t.name === call.name) ||
      request.executorId !== run.executor_id ||
      request.chainId !== run.chain_id ||
      this.store.meta("turn_stop:" + run.run_id)
    ) {
      await this.finishPending(place, call, undefined, owner.denied);
      return;
    }
    try {
      this.store.transaction(() => {
        const result = owner.apply({ run, origin, callId: call.call_id, executors: this.executors }, call.name, call.arguments);
        this.store.setMeta("call:" + call.call_id, JSON.stringify({ result }));
      });
    } catch (error) {
      const message = owner.rejection(error);
      if (message === undefined) throw error;
      await this.finishPending(place, call, undefined, message);
      return;
    }
    // A lost tool acknowledgement must replay the exact original response even after approval.
    await this.submitCall(place.run_id, call.call_id, JSON.parse(this.store.meta("call:" + call.call_id)!));
  }

  private async openAskCall(place: CallPlace, call: PendingCall): Promise<void> {
    const cardId = `card-${call.call_id}`;
    if (this.store.card(cardId)) return;
    const questions = Array.isArray(call.arguments.questions) ? call.arguments.questions : [];
    const asked = questions.flatMap((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const row = item as Record<string, unknown>;
      const prompt = typeof row.prompt === "string" ? row.prompt.trim() : "";
      const options = Array.isArray(row.options) ? row.options.filter((option): option is string => typeof option === "string") : [];
      return prompt ? [{
        id: `q${index + 1}`,
        prompt,
        options,
        multi: row.multi === true,
        custom: row.custom === true || options.length === 0,
      }] : [];
    });
    if (asked.length === 0) {
      await this.finishPending(place, call, undefined, "ask_user needs at least one question");
      return;
    }
    if (!this.canPlaceCard(place)) {
      await this.finishPending(place, call, undefined, "ask_user has nowhere to ask");
      return;
    }
    const items = questionItems({ items: asked });
    const task = place.task_id ? this.store.task(place.task_id) : undefined;
    const bubble = this.within(place.bubble_id, () => this.system(
      "card",
      task ? `${task.title}需要你确认` : (items[0]?.prompt || "需要你回答"),
      task?.id ?? null,
    ));
    if (task) this.store.updateTask(task.id, { status_line: "等你回复" });
    this.store.insertCard({
      id: cardId,
      bubble_id: bubble.id,
      type: "question",
      status: "open",
      run_id: place.run_id,
      question_id: call.call_id,
      client_request_id: null,
      payload: JSON.stringify({
        source: "run",
        task_id: task?.id ?? null,
        chain_id: place.chain_id,
        notice: null,
        items,
      }),
    });
  }

  private async openSendCall(place: CallPlace, call: PendingCall): Promise<void> {
    const cardId = `card-${call.call_id}`;
    if (this.store.card(cardId)) return;
    const threadId = typeof call.arguments.thread_id === "string" ? call.arguments.thread_id.trim() : "";
    const text = typeof call.arguments.text === "string" ? call.arguments.text.trim() : "";
    if (!threadId || !text) {
      await this.finishPending(place, call, undefined, "send_message needs thread_id and text");
      return;
    }
    if (!this.canPlaceCard(place)) {
      await this.finishPending(place, call, undefined, "send_message has nowhere to confirm");
      return;
    }
    const bubble = this.within(place.bubble_id, () => this.system("card", `发给 ${threadId}`));
    this.store.insertCard({
      id: cardId,
      bubble_id: bubble.id,
      type: "send",
      status: "open",
      run_id: place.run_id,
      question_id: call.call_id,
      client_request_id: null,
      payload: JSON.stringify({ thread_id: threadId, text, call_id: call.call_id }),
    });
  }

  private async finishPending(
    place: CallPlace,
    call: PendingCall,
    result: unknown,
    error?: string,
    quiet?: boolean,
  ): Promise<void> {
    this.store.setMeta(`call:${call.call_id}`, JSON.stringify(error ? { error } : { result, ...(quiet ? { quiet: true } : {}) }));
    const accepted = await this.submitCall(place.run_id, call.call_id, error ? { error } : { result, ...(quiet ? { quiet: true } : {}) });
    if (accepted) this.markCallCardsDone(call.call_id);
  }

  private async finishCall(card: CardRecord, result: unknown): Promise<void> {
    const callId = card.question_id;
    if (!callId?.startsWith("call-") || !card.run_id) return;
    this.store.setMeta(`call:${callId}`, JSON.stringify({ result }));
    await this.submitCall(card.run_id, callId, { result });
  }

  private async submitCall(runId: string, callId: string, payload: { result?: unknown; error?: string; quiet?: boolean }): Promise<boolean> {
    try {
      const receipt = await this.io(`call:${callId}`, () => this.kernel.answerRun(runId, {
        callId,
        clientRequestId: `call-${callId}`,
        ...(payload.error ? { error: payload.error } : { result: payload.result ?? null }),
        ...(payload.quiet ? { quiet: true } : {}),
      }), "interactive");
      return receipt.status === "accepted";
    } catch {
      // The next poll retries the saved result.
      return false;
    }
  }

  private markCallCardsDone(callId: string): void {
    for (const card of this.store.cards()) {
      if (card.question_id !== callId) continue;
      if (card.status === "done" || card.status === "cancelled" || card.status === "expired") continue;
      this.store.updateCard(card.id, { status: "done" });
      if (card.type === "question") this.saveQuestion(card.id, { notice: null });
    }
  }

  private openCallCard(callId: string): boolean {
    return this.store.cards().some((card) =>
      card.question_id === callId
      && card.status !== "done"
      && card.status !== "cancelled"
      && card.status !== "expired");
  }

  /** A call that is no longer waiting cannot be answered from a leftover card. */
  private closeSettledCallCards(runId: string, pending: PendingCall[]): void {
    const live = new Set(pending.map((call) => call.call_id));
    for (const card of this.store.cards()) {
      if (card.run_id !== runId || !card.question_id?.startsWith("call-")) continue;
      if (live.has(card.question_id)) continue;
      this.settleClosedCallCard(card);
    }
  }

  private settleClosedCallCard(card: CardRecord): void {
    if (card.status === "done" || card.status === "cancelled" || card.status === "expired") return;
    const saved = card.question_id ? this.store.meta(`call:${card.question_id}`) : null;
    const parsed = saved ? JSON.parse(saved) as { result?: unknown; error?: string } : null;
    if (parsed?.result !== undefined && !parsed.error && card.status !== "open") {
      this.store.updateCard(card.id, { status: "done" });
      if (card.type === "question") this.saveQuestion(card.id, { notice: null });
      return;
    }
    this.store.updateCard(card.id, { status: "expired" });
    if (card.type === "question") this.saveQuestion(card.id, { notice: "这道题已经结束，不用再答" });
  }

  private async startTaskCall(place: CallPlace, call: PendingCall): Promise<void> {
    const title = typeof call.arguments.title === "string" ? call.arguments.title.trim() : "";
    const instruction = typeof call.arguments.instruction === "string" ? call.arguments.instruction.trim() : "";
    if (!title || !instruction) {
      await this.finishPending(place, call, undefined, "task is incomplete");
      return;
    }
    const taskId = `task-${call.call_id}`;
    const chainId = `task-chain-${call.call_id}`;
    if (!this.store.task(taskId)) {
      const parent = place.bubble_id ? this.store.commandByBubble(place.bubble_id) : null;
      this.store.insertTask({
        id: taskId,
        title,
        chain_id: chainId,
        origin_bubble_id: place.bubble_id,
        parent_command_id: parent?.command_id ?? null,
        status: "running",
        status_line: "进行中",
        run_id: null,
        start_request: null,
      });
    }
    const request = this.taskStart(taskId, chainId, title, instruction);
    if (!request) {
      this.store.updateTask(taskId, { status: "failed", status_line: "没有能执行的执行器" });
      await this.finishPending(place, call, undefined, "no executor");
      return;
    }
    const saved = this.store.task(taskId);
    if (saved?.run_id) {
      await this.finishPending(place, call, { task_id: taskId });
      return;
    }
    try {
      const started = await this.io(`start-task:${request.clientRequestId}`, () => this.kernel.startRun(request), "interactive", request.executorId);
      let halted = false;
      this.store.transaction(() => {
        if (!this.store.runs().some((item) => item.run_id === started.run_id)) {
          this.rememberRun(started, "task", null, taskId);
        }
        const current = this.store.task(taskId);
        halted = !!current && (current.status === "stopped" || current.status === "stopping");
        if (halted) this.store.updateTask(taskId, { run_id: started.run_id });
        else this.store.updateTask(taskId, { run_id: started.run_id, status: "running", status_line: "进行中" });
      });
      if (halted) await this.keepStopped(taskId, started);
      await this.finishPending(place, call, { task_id: taskId });
    } catch (error) {
      if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
        this.store.updateTask(taskId, { status: "failed", status_line: error.message || "任务没有开始" });
        await this.finishPending(place, call, undefined, error.message || "task failed");
        return;
      }
      throw error;
    }
  }

  private taskStart(
    taskId: string,
    chainId: string,
    title: string,
    instruction: string,
  ): StartRunInput | null {
    const saved = this.store.task(taskId);
    const stored = saved?.start_request ? parseStartRequest(saved.start_request) : null;
    if (stored) return stored;
    const executor = selectExecutor(this.executors, this.store.meta("executor_id") ?? undefined);
    if (!executor) return null;
    const memory = this.memoryFor(null, this.memory.page(this.now()));
    const context = assistantContext(memory.context);
    const request: StartRunInput = {
      chainId,
      executorId: executor.id,
      task: composeInstruction({
        envelope: `后台任务「${title}」：\n${instruction}\n完成后直接汇报结果。`,
        intro: true,
        tools: this.toolsReady(executor),
        memoryMode: memory.memoryMode,
        profile: memory.profile,
        context,
      }),
      clientRequestId: `task-${taskId}`,
      ...(context ? { context } : {}),
      ...(this.toolsReady(executor) ? { clientTools: CLIENT_TOOLS } : {}),
    };
    const payload = serializeStartRequest(request);
    this.store.transaction(() => {
      this.store.updateTask(taskId, { start_request: payload });
      if (!this.store.commandByRequest(request.clientRequestId)) {
        this.store.insertCommand({
          command_id: `cmd-${taskId}`,
          client_request_id: request.clientRequestId,
          source_message_id: taskId,
          executor_id: request.executorId,
          chain_id: request.chainId,
          operation: "start",
          state: "queued",
          payload,
          waiting_reason: null,
          attempt_count: 0,
          next_check_at: null,
          run_id: null,
          seq: null,
          created_at: this.stamp(),
        });
      }
    });
    return request;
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
    if (role === "front" && bubbleId) this.commitChainMemory(bubbleId);
  }

  private async pullItems(run: RunRecord): Promise<boolean> {
    const pulled = await this.readItemPage(run);
    this.commitPulledItems(run, pulled);
    this.pulledCursors.add(pulled.token);
    return pulled.caughtUp;
  }

  /** Every item up to `cursor`, in pages. The newest turn face and request id win. */
  private async replayActivity(runId: string, cursor: number): Promise<{ activity?: string; boundRequest: string | null }> {
    let after = 0;
    let activity: string | undefined;
    let boundRequest: string | null = null;
    for (let pages = 0; pages < 50 && after < cursor; pages += 1) {
      const from = after;
      const page = await this.io(`listItems:${runId}:${from}`, () => this.kernel.listItems(runId, from));
      if (page.items.length === 0 || page.cursor <= from) break;
      activity = latestActivity(page.items) ?? activity;
      boundRequest = [...page.items].reverse().map(sourceRequestId).find((item) => item) ?? boundRequest;
      after = page.cursor;
    }
    return { activity, boundRequest };
  }

  private async readItemPage(run: RunRecord): Promise<PulledItems> {
    const token = `${run.run_id}@${run.items_cursor}`;
    if (this.pulledCursors.has(token)) {
      return { caughtUp: true, token, patch: null, boundRequest: null, progress: null };
    }
    const page = await this.io(`listItems:${run.run_id}:${run.items_cursor}`, () => this.kernel.listItems(run.run_id, run.items_cursor));
    if (page.items.length > 0 && page.cursor <= run.items_cursor) throw new Error("运行条目游标没有推进");
    const stored = this.store.run(run.run_id) ?? run;
    // A finished cursor does not replay items. A completion claim already stored
    // while the turn still looked busy is found by reading the run again.
    if (page.items.length === 0 && run.items_cursor > 0 && !TERMINAL.has(stored.status)
      && (stored.activity_state === "working" || (!stored.activity_state && stored.activity_seen === 1))) {
      const replay = await this.replayActivity(run.run_id, run.items_cursor);
      if (replay.activity && replay.activity !== stored.activity_state) {
        return { caughtUp: true, token, boundRequest: replay.boundRequest, progress: null, patch: { activity_state: replay.activity } };
      }
    }
    const source = page.items.map(sourceThreadId).find((item) => item);
    const boundRequest = [...page.items].reverse().map(sourceRequestId).find((item) => item) ?? null;
    const observed = page.items.some(transcriptShowsWork);
    const activity = latestActivity(page.items);
    const { summary, more } = collectResults(stored, page.items);
    const unresolved = page.items.some(sourceOutputUnresolved)
      && !summary
      && !stored.summary?.trim()
      && !RELEASED.has(stored.output_state ?? "");
    const activityChanged = !!activity && activity !== stored.activity_state;
    const adopted = stored.summary?.trim() ? stored.summary : summary;
    const newest = latestItemTime(page.items, stored.last_item_at);
    const changed = page.cursor !== run.items_cursor || (observed && !run.activity_seen) || activityChanged
      || (summary && !run.summary?.trim()) || (source && source !== run.source_thread_id) || unresolved
      || more !== undefined || newest !== undefined;
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    const progress = task && task.status === "running" ? progressLine(page.items) : null;
    return {
      caughtUp: page.items.length < 100,
      token,
      boundRequest,
      progress: progress && task ? { taskId: task.id, line: progress } : null,
      patch: changed ? {
        items_cursor: page.cursor,
        ...(summary && !stored.summary?.trim() ? { summary: adopted } : {}),
        ...(source && source !== run.source_thread_id ? { source_thread_id: source } : {}),
        ...(observed ? { activity_seen: 1 as const } : {}),
        ...(activityChanged ? { activity_state: activity ?? null } : {}),
        ...(unresolved ? { output_state: "unresolved" } : {}),
        ...(more !== undefined ? { more_messages: more } : {}),
        ...(newest !== undefined ? { last_item_at: newest } : {}),
      } : null,
    };
  }

  private commitPulledItems(run: RunRecord, pulled: PulledItems): void {
    if (pulled.boundRequest && this.store.meta(`prompt_request:${run.run_id}`) !== pulled.boundRequest) {
      this.store.setMeta(`prompt_request:${run.run_id}`, pulled.boundRequest);
    }
    if (pulled.patch) {
      this.store.updateRun(run.run_id, pulled.patch);
      if (pulled.patch.last_item_at !== undefined) run.last_item_at = pulled.patch.last_item_at;
      if (pulled.patch.items_cursor !== undefined) run.items_cursor = pulled.patch.items_cursor;
      if (pulled.patch.activity_seen) run.activity_seen = 1;
      if (pulled.patch.activity_state !== undefined) run.activity_state = pulled.patch.activity_state;
      if (pulled.patch.summary !== undefined) run.summary = pulled.patch.summary ?? null;
      if (pulled.patch.source_thread_id !== undefined) run.source_thread_id = pulled.patch.source_thread_id;
      if (pulled.patch.output_state !== undefined) run.output_state = pulled.patch.output_state;
      if (pulled.patch.more_messages !== undefined) run.more_messages = pulled.patch.more_messages;
    }
    if (pulled.progress) this.store.updateTask(pulled.progress.taskId, { status_line: pulled.progress.line });
  }

  private toolsReady(executor: { client_tools?: boolean } | null | undefined): boolean {
    return executor?.client_tools === true && this.coreClientTools;
  }

  private commitChainMemory(bubbleId: string): void {
    const pending = this.store.meta(`pending_memory:${bubbleId}`);
    const chainId = this.store.bubble(bubbleId)?.target_chain_id;
    if (!pending || !chainId) return;
    this.store.setMeta(`chain_memory:${chainId}`, pending);
  }

  /**
   * Whether a thread read can return superseded steps. An older Core ignores
   * the flag and returns heads only, so the one-time reread waits for it.
   * A no is asked again after a minute, so a Core upgrade is picked up.
   */
  private async historyReady(): Promise<boolean> {
    if (this.coreHistory === true) return true;
    if (!this.kernel.inboxHistory) return false;
    const now = Date.now();
    if (this.coreHistory === false && now - this.historyAskedAt < 60_000) return false;
    this.historyAskedAt = now;
    try {
      this.coreHistory = await this.io("inboxHistory", () => this.kernel.inboxHistory!());
    } catch {
      this.coreHistory = false;
    }
    return this.coreHistory;
  }

  private async refreshClientTools(): Promise<void> {
    if (!this.kernel.clientTools) {
      this.coreClientTools = this.store.meta("client_tools_v1") === "1";
      return;
    }
    try {
      this.coreClientTools = await this.kernel.clientTools();
      this.store.setMeta("client_tools_v1", this.coreClientTools ? "1" : "0");
    } catch {
      this.coreClientTools = this.store.meta("client_tools_v1") === "1";
    }
  }

  private async refreshScheduleTools(): Promise<void> {
    if (!this.kernel.scheduleTools) {
      this.scheduleTools = this.store.meta("schedule_tools_v1") === "1";
      return;
    }
    try {
      this.scheduleTools = await this.kernel.scheduleTools();
      this.store.setMeta("schedule_tools_v1", this.scheduleTools ? "1" : "0");
    } catch {
      this.scheduleTools = this.store.meta("schedule_tools_v1") === "1";
    }
  }

  private async projectFinishedScheduleReceipts(): Promise<void> {
    if (!this.scheduleTools) return;
    for (const run of this.store.runs()) {
      if (run.role === "front" && run.bubble_id) await this.projectScheduleReceipts(run);
    }
  }

  private async projectScheduleReceipts(run: RunRecord): Promise<void> {
    await this.within(run.bubble_id, () => this.projectRunScheduleReceipts(run));
  }

  private async projectRunScheduleReceipts(run: RunRecord): Promise<void> {
    if (!this.scheduleTools || !this.kernel.listScheduleOperations || !run.bubble_id) return;
    let receipts: ScheduleToolReceipt[] = [];
    try {
      receipts = await this.kernel.listScheduleOperations(run.run_id);
      this.store.setMeta(`schedule-ops:${run.run_id}`, JSON.stringify(receipts));
    } catch {
      receipts = this.readPersistedScheduleReceipts(run.run_id);
    }
    receipts = await this.refreshCheckingScheduleReceipts(receipts);
    for (const receipt of receipts) this.showScheduleReceipt(run, receipt);
    this.noteUnconfirmedScheduleClaim(run, receipts);
  }

  private noteUnconfirmedScheduleClaim(run: RunRecord, receipts: ScheduleToolReceipt[]): void {
    if (receipts.some((receipt) => scheduleWriteReceipt(receipt) && (receipt.status === "committed" || receipt.status === "needs_input" || receipt.status === "needs_confirmation"))) {
      return;
    }
    const reply = (run.summary ?? "").trim();
    if (!reply || !/(已(保存|设置|创建).{0,12}(定时|计划)|schedule (was )?created|created a (daily |recurring )?schedule)/i.test(reply)) {
      return;
    }
    const key = `schedule-unconfirmed:${run.run_id}`;
    if (this.store.meta(key) === "1") return;
    this.store.setMeta(key, "1");
    this.system("text", "未确认创建。只有 Core 回执能证明定时任务已保存，可以查询现有任务。", null, key);
    const bubble = this.system("card", "未确认创建", null, `${key}-card`);
    if (!this.store.cards().some((card) => card.bubble_id === bubble.id)) {
      this.store.insertCard({
        id: `card-${randomUUID()}`,
        bubble_id: bubble.id,
        type: "schedule",
        status: "done",
        run_id: run.run_id,
        question_id: key,
        client_request_id: null,
        payload: JSON.stringify({ source: "schedule", unconfirmed: true, title: "未确认创建" }),
      });
    }
  }

  private showScheduleReceipt(run: RunRecord, receipt: ScheduleToolReceipt): void {
    const visible = this.visibleScheduleReceipt(receipt);
    const key = `schedule-op:${visible.operation_id}`;
    if (this.store.meta(key) === visible.status && visible.status !== "needs_input" && visible.status !== "needs_confirmation") return;
    this.store.setMeta(key, visible.status);
    if (visible.status === "needs_input" || visible.status === "needs_confirmation") {
      receipt = visible;
      const proposalId = receipt.proposal_id ?? receipt.operation_id;
      const prompt = scheduleQuestionText(receipt);
      const choices = receipt.choices ?? [];
      const questionPayload = {
        source: "schedule",
        proposal_id: receipt.proposal_id,
        operation_id: receipt.operation_id,
        version: receipt.version,
        task_id: null,
        chain_id: run.chain_id,
        notice: null,
        changes: receipt.changes,
        expected_destination: receipt.expected_destination,
        items: [{
          id: "decision",
          prompt,
          options: choices.map((choice) => choice.id),
          option_labels: Object.fromEntries(choices.map((choice) => [choice.id, scheduleChoiceLabel(choice)])),
          multi: false,
          custom: receipt.status === "needs_input",
        }],
      };
      const existing = this.store.cards().find((card) =>
        card.type === "question" && card.question_id === proposalId && this.readQuestion(card).source === "schedule");
      if (existing) {
        const current = this.readQuestion(existing);
        this.store.updateCard(existing.id, {
          status: "open",
          payload: JSON.stringify({
            ...questionPayload,
            notice: current.notice,
            ...(current.answer ? { answer: current.answer } : {}),
          }),
        });
        this.store.updateBubble(existing.bubble_id, { body: prompt });
        return;
      }
      const bubble = this.system("card", prompt);
      const cardId = `card-${randomUUID()}`;
      this.store.insertCard({
        id: cardId,
        bubble_id: bubble.id,
        type: "question",
        status: "open",
        run_id: run.run_id,
        question_id: receipt.proposal_id ?? receipt.operation_id,
        client_request_id: null,
        payload: JSON.stringify(questionPayload),
      });
      return;
    }
    if (visible.status === "committed") {
      if (!scheduleWriteReceipt(visible)) return;
      this.rememberSchedule(visible);
      this.expireScheduleProposal(visible);
      const body = scheduleReceiptBody(visible);
      const payload = JSON.stringify(scheduleCardPayload(visible));
      const existing = this.store.cards().find((card) => card.type === "schedule" && card.question_id === visible.operation_id);
      if (existing) {
        this.store.updateCard(existing.id, { payload, status: "done" });
        this.store.updateBubble(existing.bubble_id, { body });
        return;
      }
      const bubble = this.system("card", body);
      this.store.insertCard({
        id: `card-${randomUUID()}`,
        bubble_id: bubble.id,
        type: "schedule",
        status: "done",
        run_id: run.run_id,
        question_id: visible.operation_id,
        client_request_id: null,
        payload,
      });
      return;
    }
    if (visible.status === "checking") {
      this.system("text", "正在核对定时任务。", null, `schedule-checking:${visible.operation_id}`);
      return;
    }
    if (visible.status === "conflict") {
      this.expireScheduleProposal(visible);
      this.system("text", visible.message || "定时任务已变化，请重新确认。", null, `schedule-conflict:${visible.operation_id}`);
      return;
    }
    if (visible.message) this.system("text", visible.message);
  }

  private readPersistedScheduleReceipts(runId: string): ScheduleToolReceipt[] {
    const raw = this.store.meta(`schedule-ops:${runId}`);
    if (!raw) return [];
    try {
      const value = JSON.parse(raw) as unknown;
      return Array.isArray(value) ? value as ScheduleToolReceipt[] : [];
    } catch {
      return [];
    }
  }

  private async refreshCheckingScheduleReceipts(receipts: ScheduleToolReceipt[]): Promise<ScheduleToolReceipt[]> {
    if (!this.kernel.getScheduleOperation) return receipts;
    const next: ScheduleToolReceipt[] = [];
    for (const receipt of receipts) {
      if (receipt.status !== "checking" || !receipt.operation_id) {
        next.push(receipt);
        continue;
      }
      try {
        next.push(await this.kernel.getScheduleOperation(receipt.operation_id) ?? receipt);
      } catch {
        next.push(receipt);
      }
    }
    return next;
  }

  private visibleScheduleReceipt(receipt: ScheduleToolReceipt): ScheduleToolReceipt {
    const destination = scheduleDisplayDestination(
      receipt.destination,
      receipt.report_to,
      (sessionId) => Boolean(this.store.bubble(sessionId)),
    );
    return destination && destination !== receipt.destination ? { ...receipt, destination } : receipt;
  }

  private rememberSchedule(receipt: ScheduleToolReceipt): void {
    if (!receipt.schedule_id) return;
    if (receipt.title?.trim()) this.store.setMeta(scheduleTitleKey(receipt.schedule_id), receipt.title.trim());
    this.store.setMeta(`schedule_snapshot:${receipt.schedule_id}`, JSON.stringify(scheduleCardPayload(receipt)));
  }

  private expireScheduleProposal(receipt: ScheduleToolReceipt): void {
    const ids = new Set([receipt.proposal_id, receipt.operation_id].filter((id): id is string => Boolean(id)));
    for (const card of this.store.cards()) {
      if (card.type !== "question" || !card.question_id || !ids.has(card.question_id)) continue;
      if (card.status !== "done" && card.status !== "expired" && card.status !== "cancelled") {
        this.store.updateCard(card.id, { status: "expired" });
      }
    }
  }

  private showDeliveredSchedule(row: { key: string; schedule_id: string }): void {
    const cardKey = `schedule-delivery:${row.key}`;
    if (this.store.cards().some((card) => card.question_id === cardKey)) return;
    const snapshot = this.readScheduleSnapshot(row.schedule_id);
    const snapshotTitle = typeof snapshot?.title === "string" ? snapshot.title.trim() : "";
    const title = snapshotTitle || this.store.meta(scheduleTitleKey(row.schedule_id))?.trim() || "定时任务";
    const payload = {
      ...(snapshot ?? {}),
      source: "schedule",
      schedule_id: row.schedule_id,
      title,
    };
    const bubble = this.system("card", `可以继续追问、修改或暂停「${title}」。`, null, `b-del-card-${row.key}`);
    this.store.insertCard({
      id: `card-${randomUUID()}`,
      bubble_id: bubble.id,
      type: "schedule",
      status: "done",
      run_id: null,
      question_id: cardKey,
      client_request_id: null,
      payload: JSON.stringify(payload),
    });
  }

  private readScheduleSnapshot(scheduleId: string): Record<string, unknown> | null {
    const raw = this.store.meta(`schedule_snapshot:${scheduleId}`);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as Record<string, unknown>;
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  private finishRun(run: RunRecord): void {
    if (run.bubble_id) this.committer.finishTurn(run.bubble_id);
    void this.projectScheduleReceipts(run);
    if (!run.task_id) return;
    const task = this.store.tasks().find((item) => item.id === run.task_id);
    if (!task || (task.status !== "running" && task.status !== "stopping")) return;
    if (task.status === "stopping") {
      const current = this.store.run(run.run_id) ?? run;
      this.store.updateTask(task.id, {
        status: "stopped",
        status_line: finishedStopLine(current.status),
      });
      return;
    }
    const waiting = this.store.cards().some((card) => {
      if (card.type !== "question" || card.run_id !== run.run_id) return false;
      return card.status === "open" || card.status === "continuing" || card.status === "checking";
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
      await this.io(`send:${card.id}`, () => this.kernel.sendReply({
        threadId,
        text,
        clientRequestId: requestId,
      }), "interactive");
      const current = this.store.card(card.id);
      if (current && (current.status === "submitting" || current.status === "checking")) {
        this.store.updateCard(card.id, { status: "done" });
        this.savePayload(card.id, { notice: null });
        await this.finishCall(current, { status: "sent" });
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
      this.within(current.bubble_id, () => this.system("text", `发送失败：${error.message || "发送没有被接受"}`));
      return;
    }
    this.store.updateCard(cardId, { status: "checking" });
    this.savePayload(cardId, { notice: "发送结果还没确认，正在重试", review: false });
  }

  private insertOutgoing(item: OutgoingMessage): void {
    const bubble = this.userBubble(item.text, item.clientId, this.nextUserSeq(), item.scheduleRef);
    const conversation = item.conversationId || this.store.activeConversation();
    const executor = item.executorId || this.conversationExecutor(conversation);
    // A delayed host journal may arrive after a change of conversation or Agent.
    // Never attach that message to the currently open chain.
    if (conversation !== bubble.conversation_id || (item.executorId && executor !== bubble.target_executor_id)) {
      const previous = [...this.store.bubbles()].reverse().find((entry) =>
        entry.conversation_id === conversation && entry.role === "user");
      bubble.conversation_id = conversation;
      bubble.target_executor_id = executor;
      bubble.target_chain_id = previous?.target_executor_id === executor && previous?.target_chain_id
        ? previous.target_chain_id : "front-" + this.createId();
    }
    this.insertUserTurn(bubble);
    if (executor && !this.store.conversation(conversation)?.executor_id) {
      this.store.setConversationExecutor(conversation, executor);
    }
  }

  private importOutgoing(): void {
    const staged = readOutgoing(this.dataDir);
    const missing = staged.filter((item) => !this.store.bubbleByClient(item.clientId));
    if (missing.length > 0) {
      this.store.transaction(() => {
        for (const item of missing) {
          if (this.store.bubbleByClient(item.clientId)) continue;
          this.insertOutgoing(item);
          this.markFollowUp();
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
      ?? (card.run_id ? this.store.run(card.run_id)?.task_id : null);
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
      const stopped = !!card && this.onStoppedTask(card);
      for (const item of group.length > 0 ? group : [{ id: cardId }]) {
        this.store.updateCard(item.id, { status: "done" });
        this.saveQuestion(item.id, { notice: stopped ? "任务已停止，不再继续" : null });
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
      error.code === "question_closed" || error.code === "run_not_answerable" || error.code === "answer_conflict"
    )) {
      this.store.updateCard(cardId, { status: "expired" });
      this.saveQuestion(cardId, { notice: error.code === "answer_conflict" ? "这道题已经结束，不用再答" : error.message });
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
      source: parsed.source === "schedule" ? "schedule" : "run",
      ...(typeof parsed.proposal_id === "string" ? { proposal_id: parsed.proposal_id } : {}),
      ...(typeof parsed.operation_id === "string" ? { operation_id: parsed.operation_id } : {}),
      ...(typeof parsed.version === "number" ? { version: parsed.version } : {}),
      task_id: parsed.task_id ?? null,
      chain_id: parsed.chain_id ?? null,
      notice: parsed.notice ?? null,
      items: questionItems(parsed),
      ...(typeof parsed.title === "string" && parsed.title ? { title: parsed.title } : {}),
      ...(typeof parsed.detail === "string" && parsed.detail ? { detail: parsed.detail } : {}),
      ...(parsed.presentation === "approval" || parsed.presentation === "plan_review" || parsed.presentation === "choice"
        ? { presentation: parsed.presentation }
        : {}),
      ...(parsed.choice_id ? { choice_id: parsed.choice_id } : {}),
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

  private userBubble(body: string, clientId: string, seq: number | null, scheduleRef?: string): BubbleRecord {
    const id = `b-${this.createId()}`;
    return {
      id,
      role: "user",
      kind: "text",
      body,
      client_id: clientId,
      schedule_ref: scheduleRef ?? null,
      task_id: null,
      turn_state: "pending",
      note: null,
      client_request_id: startRequestId(id, clientId),
      steer_run_id: null,
      start_request: null,
      target_executor_id: this.queuedRoute().executorId,
      target_chain_id: this.queuedRoute().chainId,
      seq,
      created_at: this.stamp(),
      conversation_id: this.store.activeConversation(),
    };
  }

  private acceptLocalCommand(bubbleId: string): void {
    this.committer.acceptLocal(bubbleId);
  }

  private insertUserTurn(bubble: BubbleRecord, operation: CommandRecord["operation"] = "start"): void {
    this.store.insertBubble(bubble);
    if (this.store.commandByBubble(bubble.id) || (bubble.client_request_id && this.store.commandByRequest(bubble.client_request_id))) {
      return;
    }
    this.store.insertCommand({
      command_id: `cmd-${bubble.id}`,
      client_request_id: bubble.client_request_id ?? startRequestId(bubble.id, bubble.client_id),
      source_message_id: bubble.id,
      executor_id: bubble.target_executor_id ?? null,
      chain_id: bubble.target_chain_id ?? null,
      operation: bubble.client_id?.startsWith("continue-") ? "continue" : operation,
      state: "queued",
      payload: bubble.start_request,
      waiting_reason: bubble.waiting_reason ?? null,
      attempt_count: 0,
      next_check_at: null,
      run_id: null,
      seq: bubble.seq,
      created_at: bubble.created_at,
    });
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
      target_executor_id: null,
      target_chain_id: null,
      seq: null,
      created_at: this.stamp(),
      conversation_id: this.conversationScope.getStore() ?? null,
    };
    this.store.insertBubble(row);
    return row;
  }

  /** Entries created by this work belong to the conversation of `bubbleId`, even after the user moved on. */
  private within<T>(bubbleId: string | null | undefined, work: () => T): T {
    const conversation = bubbleId ? this.store.bubble(bubbleId)?.conversation_id : null;
    return conversation ? this.conversationScope.run(conversation, work) : work();
  }

  private stamp(): string {
    this.sequence += 1;
    return `${this.now().toISOString()}#${String(this.sequence).padStart(6, "0")}`;
  }

  private kick(): void {
    if (this.closed) return;
    this.dispatchLoop.kick();
    this.observeLoop.kick();
    this.reconcileLoop.kick();
    this.deliveryLoop.kick();
    this.orchestrationLoop.kick();
    this.dispatching = this.dispatchLoop.current;
    this.observing = this.observeLoop.current;
    this.reconciling = this.reconcileLoop.current;
    this.delivering = this.deliveryLoop.current;
    this.scheduled = this.observeLoop.current;
  }

  private async waitLoop(loop: IndependentLoop, drain = true): Promise<void> {
    if (!drain) {
      const current = loop.current;
      if (current) await current;
      return;
    }
    while (loop.current) await loop.current;
  }

  private pendingReceiptIds(): Set<string> {
    return new Set(
      this.store.attempts()
        .filter((attempt) => attempt.state === "submitting" || attempt.state === "reconciling")
        .map((attempt) => attempt.attempt_id),
    );
  }

  private knownAttemptIds(): Set<string> {
    return new Set(this.store.attempts().map((attempt) => attempt.attempt_id));
  }

  /** Attempts reopened during observe belong to this poll. Attempts created by this poll's dispatch do not. */
  private includeRecoveredReceipts(): void {
    for (const attemptId of this.pendingReceiptIds()) {
      if (this.knownAttempts.has(attemptId)) this.receiptHorizon.add(attemptId);
    }
  }

  private async refreshWorkspace(): Promise<void> {
    if (!this.kernel.getWorkspace) {
      this.workspace = null;
      return;
    }
    try {
      this.workspace = await this.io("getWorkspace", () => this.kernel.getWorkspace!(), "read");
    } catch (error) {
      if (error instanceof KernelRequestError && error.httpStatus === 404) this.workspace = null;
    }
  }

  private async runDispatchLoop(): Promise<void> {
    if (this.closed) return;
    await this.enqueue(async () => {
      if (this.closed) return;
      this.executors = await this.io("listExecutors", () => this.kernel.listExecutors());
      await this.refreshWorkspace();
      this.ensureExecutor();
      await this.pump();
    });
  }

  private async runObserveLoop(): Promise<void> {
    if (this.closed) return;
    await this.enqueue(async () => {
      if (this.closed) return;
      do {
        this.followUp = false;
        await this.refreshOpenRuns();
      } while (this.followUp && !this.closed);
    });
    await this.waitForObserves();
    if (this.closed) return;
    await this.enqueue(async () => {
      if (this.closed) return;
      await this.syncMovedItems();
    });
    await this.waitForItemReads();
    if (this.closed) return;
    await this.enqueue(async () => {
      if (this.closed) return;
      await this.projectSourceActivities();
    });
    if (!this.closed) this.dispatchLoop.kick();
    if (!this.closed) this.orchestrationLoop.kick();
  }

  private async runOrchestrationLoop(): Promise<void> {
    if (this.closed) return;
    // Tick stays off the assistant gate: stopping a group step enqueues its own work.
    await this.orchestration.refreshAddresses(true);
    this.orchestration.tick(this.executors);
    await this.orchestration.flush();
  }

  private async runReconcileLoop(): Promise<void> {
    if (this.closed) return;
    await this.receipts.reconcileDue(this.receiptHorizon);
    if (!this.closed) this.dispatchLoop.kick();
  }

  private async runDeliveryLoop(): Promise<void> {
    if (this.closed) return;
    await this.enqueue(async () => {
      if (this.closed) return;
      await this.syncClientCalls();
      await this.syncScheduleDeliveries();
    });
  }

  /** Answer every waiting client-tool call, including runs this assistant did not start. */
  private async syncClientCalls(): Promise<void> {
    if (!this.kernel.listClientCalls) return;
    let calls: PendingCall[];
    try {
      calls = await this.kernel.listClientCalls();
    } catch {
      return;
    }
    // Answered worker questions are replayed from their saved receipts until the kernel settles them.
    for (const answered of this.orchestration.answeredCalls()) {
      if (calls.some((call) => call.call_id === answered.callId))
        await this.submitCall(answered.runId, answered.callId, JSON.parse(this.store.meta("call:" + answered.callId)!));
      else this.orchestration.settleCall(answered.callId);
    }
    for (const call of this.callsInOrder(calls)) {
      if (this.store.run(call.run_id)) continue;
      // Module tools need their durable front run, which may still be reconciling.
      if (this.orchestration.handles(call.name)) continue;
      try {
        await this.applyPendingCall(this.placeForCall(call), call);
      } catch {
        // The next poll retries this call.
      }
    }
    const live = new Set(calls.map((call) => call.call_id));
    for (const card of this.store.cards()) {
      if (!card.question_id?.startsWith("call-") || live.has(card.question_id)) continue;
      this.settleClosedCallCard(card);
    }
  }

  private markFollowUp(): void {
    this.followUp = true;
    this.followSeq += 1;
    const waiters = this.followWaiters.splice(0, this.followWaiters.length);
    for (const waiter of waiters) waiter();
  }

  private waitForFollowUp(): Promise<void> {
    if (this.followSeq !== this.waitedFollow) {
      this.waitedFollow = this.followSeq;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.followWaiters.push(() => {
      this.waitedFollow = this.followSeq;
      resolve();
    }));
  }

  private recoverIdleClaims(): void {
    this.store.recoverClaimedCommands((command) => {
      const attempt = this.store.unresolvedAttempt(command.command_id);
      return !attempt || !this.attemptInFlight(attempt.attempt_id);
    });
    this.store.recoverClaimedAttempts((attempt) => !this.attemptInFlight(attempt.attempt_id));
  }

  private attemptInFlight(attemptId: string): boolean {
    return this.runtime.busy(`start:${attemptId}`)
      || this.runtime.busy(`steer:${attemptId}`)
      || this.runtime.busy(`getInput:${attemptId}`);
  }

  private io<T>(
    key: string,
    work: () => Promise<T>,
    lane: RuntimeLane = "read",
    executorId?: string,
  ): Promise<T> {
    const observe = lane === "read" && key !== "listExecutors";
    if (observe) this.observeBlocked += 1;
    return this.step(() => this.runtime.invoke(key, () => work(), lane, executorId)).finally(() => {
      if (observe) this.observeBlocked -= 1;
    });
  }

  private commitWork(work: () => void | Promise<void>): Promise<void> {
    const owner = this.gateContext.getStore();
    if (owner && owner === this.currentGate) {
      return Promise.resolve().then(work);
    }
    return this.enqueue(async () => {
      await work();
    });
  }

  private async enqueue<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.gate;
    let release!: () => void;
    this.gate = new Promise((resolve) => { release = resolve; });
    await previous;
    const owner = ++this.gateSeq;
    this.currentGate = owner;
    this.liveGates.add(owner);
    this.releaseCurrent = release;
    try {
      return await this.gateContext.run(owner, work);
    } finally {
      const unlock = this.releaseCurrent ?? release;
      this.releaseCurrent = null;
      this.liveGates.delete(owner);
      if (this.currentGate === owner) this.currentGate = 0;
      unlock();
    }
  }

  /** Let a stored message land while the executor call is still running. */
  private async step<T>(work: () => Promise<T>): Promise<T> {
    const owner = this.gateContext.getStore() ?? 0;
    if (!owner || !this.liveGates.has(owner)) return work();
    if (this.releaseCurrent && this.currentGate === owner) {
      const unlock = this.releaseCurrent;
      this.releaseCurrent = null;
      this.stepOwner = owner;
      unlock();
    }
    this.stepHolds += 1;
    try {
      return await work();
    } finally {
      this.stepHolds -= 1;
      if (this.stepHolds === 0 && this.liveGates.has(owner) && this.stepOwner === owner && !this.releaseCurrent) {
        const previous = this.gate;
        let release!: () => void;
        this.gate = new Promise((resolve) => { release = resolve; });
        await previous;
        this.currentGate = owner;
        this.releaseCurrent = release;
        this.stepOwner = 0;
      }
    }
  }
}

// Stored result keys group replies with the prompt, while question cards have
// their own timestamps. Present the completed turn together, even if the next
// prompt was queued before the question appeared. Do not alter replay order.
export function orderConversationResults(rows: BubbleRecord[], runs: RunRecord[], cards: CardRecord[]): BubbleRecord[] {
  const answered = new Map(cards.filter(c => c.type === "question" && c.status === "done" && c.run_id)
    .map(c => [c.bubble_id, c.run_id!]));
  if (!answered.size) return rows;
  const byId = new Map(rows.map(row => [row.id, row]));
  const results = new Map<string, BubbleRecord>();
  for (const row of rows) {
    if (row.role !== "agent" || row.kind !== "text") continue;
    const split = row.created_at.indexOf("/result/1/");
    if (split < 0) continue;
    const prefix = row.created_at.slice(0, split);
    if (!results.has(prefix)) results.set(prefix, row);
  }
  const targets = new Map<string, BubbleRecord>();
  for (const run of runs) {
    if (run.role !== "front" || run.status !== "completed" || !run.bubble_id) continue;
    const root = byId.get(run.bubble_id);
    const result = root && results.get(root.created_at);
    if (result && result.conversation_id === root?.conversation_id) targets.set(run.run_id, result);
  }
  // A question and the continuation anchored to it form a unit. A separate
  // answer under the last question follows the parent result, regardless of
  // later polling or evidence scans. Earlier exchanges remain in order.
  const groups = new Map<string, BubbleRecord[][]>();
  const children = new Map<string, BubbleRecord[]>();
  const ordered: BubbleRecord[] = [];
  for (const row of rows) {
    const runId = answered.get(row.id);
    const result = runId && targets.get(runId);
    if (result && result.conversation_id === row.conversation_id && result.created_at < row.created_at) {
      const group = [row];
      const turns = groups.get(result.id) ?? [];
      turns.push(group);
      groups.set(result.id, turns);
      children.set(row.created_at, group);
      continue;
    }
    const parent = children.get(row.created_at.split("/", 1)[0]!);
    if (parent && parent[0]?.conversation_id === row.conversation_id) parent.push(row);
    else ordered.push(row);
  }
  if (!groups.size) return rows;
  const output: BubbleRecord[] = [];
  for (const row of ordered) {
    const turns = groups.get(row.id);
    if (!turns) {
      output.push(row);
      continue;
    }
    const last = turns[turns.length - 1]!;
    const continued = last.some(item => item.role === "agent" && item.kind === "text");
    for (const turn of turns) {
      if (turn === last && continued) output.push(row);
      output.push(...turn);
    }
    if (!continued) output.push(row);
  }
  return output;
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

/** Memory a chain's session already received. */
interface SentMemory {
  profile: MemoryProfile;
  today: string;
  memoryDigest?: string;
  mode?: MemoryMode;
}

function parseSentMemory(value: string | null): SentMemory | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as SentMemory;
  } catch {
    return null;
  }
}

function sourceCursorKey(threadId: string): string {
  return `source_cursor:${threadId}`;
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

interface PulledItems {
  caughtUp: boolean;
  token: string;
  boundRequest: string | null;
  progress: { taskId: string; line: string } | null;
  patch: Partial<Pick<RunRecord, "activity_seen" | "activity_state" | "summary" | "source_thread_id" | "output_state" | "more_messages" | "last_item_at" | "items_cursor">> | null;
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

/** Oldest occurrence first, so a step is placed by the time it first appeared. */
function orderedFacts<T extends { id: string; occurred_at?: string }>(facts: T[]): T[] {
  return [...facts].sort((left, right) => {
    const leftAt = left.occurred_at && Number.isFinite(Date.parse(left.occurred_at)) ? Date.parse(left.occurred_at) : 0;
    const rightAt = right.occurred_at && Number.isFinite(Date.parse(right.occurred_at)) ? Date.parse(right.occurred_at) : 0;
    return leftAt - rightAt || left.id.localeCompare(right.id);
  });
}

/** The newest turn face on a page. An executor's finish claim outranks an earlier working transcript. */
function latestActivity(items: RunItemView[]): string | undefined {
  for (const item of [...items].reverse()) {
    const claim = sourceClaim(item);
    if (claim === "failed") return "failed";
    if (claim === "completed") return "ended";
    const transcript = transcriptActivityState(item);
    if (transcript) return transcript;
  }
  return undefined;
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

function formatStamp(value: string, timeZone: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(time));
  } catch {
    return value;
  }
}

function remoteStopLine(value: string | undefined): string {
  if (value === "requested") return "已请求停止";
  if (value === "unsupported") return "本地已停止，远端可能还在收尾";
  if (value === "not_running") return "没有在跑";
  return "已停止";
}

/** A verified end without an answer. The kind decides this, not the wording. */
function closeReasonOf(snapshot: { status: string; summary?: string; result_kind?: string; result_reason?: string }): string | undefined {
  const kind = snapshot.result_kind;
  const reason = snapshot.result_reason?.trim() || snapshot.summary?.trim() || "";
  if (kind === "quiet") return "";
  if (kind === "empty") return "这一轮没有新的回答";
  if (kind === "error") return readableFailure(reason) || (snapshot.status === "cancelled" ? "cancelled" : "failed");
  if (kind === "truncated") return "回答已截断";
  if (!kind && snapshot.status === "failed" && reason) return readableFailure(reason);
  if (!kind && snapshot.status === "cancelled" && reason) return reason;
  return undefined;
}

function readableFailure(reason: string): string {
  if (reason.includes("stall detector") || reason.includes("no activity for")) {
    return "执行器一段时间没有响应，已停止。可以重试。";
  }
  return reason;
}

function finishedStopLine(status: string): string {
  if (status === "completed") return "已完成";
  if (status === "failed") return "已结束";
  return "已停止";
}

function scheduleWriteReceipt(receipt: ScheduleToolReceipt): boolean {
  return receipt.tool !== "list_schedules" && receipt.tool !== "get_schedule_history";
}

function scheduleQuestionText(receipt: ScheduleToolReceipt): string {
  const raw = receipt.question || receipt.message || "需要确认这项定时任务";
  const prompt = raw === "What time should this run?" ? "这个任务几点执行？"
    : raw === "A similar schedule already exists." ? "已有相似的定时任务。"
      : raw === "A similar paused schedule already exists." ? "已有相似且已暂停的定时任务。"
        : raw === "What should this schedule do?" ? "这个定时任务要做什么？"
          : raw;
  const details: string[] = [];
  if (receipt.title) details.push(`任务：${receipt.title}`);
  if (receipt.changes && Object.keys(receipt.changes).length > 0) {
    const labels: Record<string, string> = {
      title: "名称",
      instruction: "内容",
      schedule: "时间",
      enabled: "状态",
    };
    details.push(`变更：${Object.entries(receipt.changes)
      .map(([key, value]) => `${labels[key] ?? key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
      .join("；")}`);
  }
  if (receipt.expected_destination) details.push("发送至：当前对话");
  return details.length ? `${prompt}\n${details.join("\n")}` : prompt;
}

function scheduleChoiceLabel(choice: { id: string; label: string }): string {
  if (choice.id === "keep") return "保留现有任务";
  if (choice.id === "resume") return "恢复现有任务";
  if (choice.id === "edit") return "按这次要求调整";
  if (choice.id === "create") return "另建一条";
  if (choice.id === "cancel" || choice.id === "decline") return "取消";
  if (choice.id === "confirm") return "确认";
  return choice.label;
}

function addressFailure(error: unknown): { status: "rejected" | "checking"; code?: string } {
  if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
    return { status: "rejected", code: error.code };
  }
  return { status: "checking" };
}

function startErrorMessage(error: KernelRequestError): string {
  if (error.code === "execution_start_uncertain") {
    return "暂时无法确认任务是否已启动。请先到执行器中查看该任务的状态，确认后再尝试，避免重复执行。";
  }
  return error.message || "这一轮没有开始";
}
