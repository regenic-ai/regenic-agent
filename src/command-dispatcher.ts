import type { AttemptRecord } from "./command-attempt";
import type { DailyOperation } from "./daily";
import type { ExecutionRuntime, RuntimeLane } from "./execution-runtime";
import { KernelRequestError, type DailyFlowResult, type InputReceipt, type KernelPort, type RunSnapshot, type StartRunInput } from "./kernel";
import { serializeStartRequest } from "./start-request";
import type { AgentStore, BubbleRecord, RunRecord } from "./store";

export interface DispatchHost {
  store: AgentStore;
  kernel: KernelPort;
  runtime: ExecutionRuntime;
}

/** Persist the start claim and frozen attempt before the kernel call. */
export function claimStart(store: AgentStore, bubbleId: string, request: StartRunInput): AttemptRecord | null {
  const payload = serializeStartRequest(request);
  let claimed = false;
  store.transaction(() => {
    claimed = store.claimStartAttempt(bubbleId, payload, {
      operation: request.continue ? "continue" : "start",
      executorId: request.executorId,
      chainId: request.chainId,
      clientRequestId: request.clientRequestId,
    });
    if (!claimed) return;
    const command = store.commandByBubble(bubbleId);
    const attempt = command ? store.unresolvedAttempt(command.command_id) : null;
    store.updateBubble(bubbleId, {
      turn_state: "running",
      note: null,
      waiting_reason: null,
      start_request: attempt?.payload ?? payload,
      client_request_id: attempt?.client_request_id ?? request.clientRequestId,
      target_executor_id: request.executorId,
      target_chain_id: request.chainId,
    });
  });
  if (!claimed) return null;
  const command = store.commandByBubble(bubbleId);
  return command ? store.unresolvedAttempt(command.command_id) : null;
}

export interface DailyAttemptPayload {
  kind?: "create" | "recreate" | "retarget" | "try";
  flow: DailyOperation["flow"];
  executorId: string;
  bubbleId: string;
  clientRequestId: string;
  time: string;
  topic: string;
  similarId?: string;
  create?: boolean;
  flowId?: string;
  commandId?: string;
  reportTo?: DailyOperation["flow"]["config"]["report_to"];
  originalReportTo?: DailyOperation["flow"]["config"]["report_to"] | null;
  choiceId?: string;
  origin_bubble_id?: string;
}

/** Persist the daily-create claim and frozen flow before the kernel call. */
export function claimDaily(
  store: AgentStore,
  bubble: BubbleRecord,
  operation: DailyOperation,
  extra: Partial<DailyAttemptPayload> = {},
): AttemptRecord | null {
  const originBubbleId = extra.origin_bubble_id ?? extra.bubbleId ?? bubble.id;
  const payload = JSON.stringify({
    kind: extra.kind ?? "create",
    flow: extra.flow ?? operation.flow,
    executorId: operation.executorId,
    bubbleId: originBubbleId,
    origin_bubble_id: originBubbleId,
    clientRequestId: extra.clientRequestId ?? bubble.client_request_id ?? `turn-${bubble.id}`,
    time: operation.time,
    topic: operation.topic,
    similarId: extra.similarId,
    create: extra.create ?? false,
    flowId: extra.flowId,
    commandId: extra.commandId,
    reportTo: extra.reportTo,
    originalReportTo: extra.originalReportTo,
    choiceId: extra.choiceId,
  } satisfies DailyAttemptPayload);
  const existing = store.commandByBubble(bubble.id);
  const operationName = existing?.operation === "daily-try" || extra.kind === "try" ? "daily-try" : "daily";
  let claimed = false;
  store.transaction(() => {
    claimed = store.claimStartAttempt(bubble.id, payload, {
      operation: operationName,
      executorId: operation.executorId,
      chainId: bubble.target_chain_id ?? existing?.chain_id ?? null,
      clientRequestId: bubble.client_request_id ?? `turn-${bubble.id}`,
    });
    if (!claimed) return;
    if (operationName === "daily-try") return;
    store.updateBubble(bubble.id, {
      turn_state: "reconciling",
      note: extra.kind === "retarget" ? "正在改投" : "正在创建",
      waiting_reason: "reconciling",
      client_request_id: bubble.client_request_id ?? `turn-${bubble.id}`,
      target_executor_id: operation.executorId,
    });
  });
  if (!claimed) return null;
  const command = store.commandByBubble(bubble.id);
  return command ? store.unresolvedAttempt(command.command_id) : null;
}

/** Persist the steer claim and frozen attempt before the kernel call. */
export function claimSteer(
  store: AgentStore,
  bubble: BubbleRecord,
  run: RunRecord,
  requestId: string,
): AttemptRecord | null {
  const payload = JSON.stringify({
    text: bubble.body,
    clientRequestId: requestId,
    runId: run.run_id,
  });
  let claimed = false;
  store.transaction(() => {
    claimed = store.claimSteerAttempt(bubble.id, payload, run.run_id, run.executor_id, run.chain_id);
    if (!claimed) return;
    const command = store.commandByBubble(bubble.id);
    const attempt = command ? store.unresolvedAttempt(command.command_id) : null;
    store.updateBubble(bubble.id, {
      turn_state: "held",
      note: "正在核对",
      waiting_reason: "checking",
      client_request_id: attempt?.client_request_id ?? requestId,
      steer_run_id: run.run_id,
    });
  });
  if (!claimed) return null;
  const command = store.commandByBubble(bubble.id);
  return command ? store.unresolvedAttempt(command.command_id) : null;
}

export function startDispatch(host: DispatchHost, attempt: AttemptRecord, lane: RuntimeLane = "interactive"): Promise<RunSnapshot> {
  const request = JSON.parse(attempt.payload) as StartRunInput;
  return host.runtime.invoke(`start:${attempt.attempt_id}`, () => host.kernel.startRun({
    chainId: request.chainId,
    executorId: request.executorId,
    task: request.task,
    clientRequestId: attempt.client_request_id,
    ...(request.context ? { context: request.context } : {}),
    ...(request.continue ? { continue: true } : {}),
    ...(request.origin ? { origin: request.origin } : {}),
  }), lane, request.executorId);
}

export function steerDispatch(host: DispatchHost, attempt: AttemptRecord, lane: RuntimeLane = "interactive"): Promise<InputReceipt> {
  const payload = JSON.parse(attempt.payload) as { text: string };
  if (!attempt.target_run_id) throw new Error("steer attempt missing target run");
  return host.runtime.invoke(`steer:${attempt.attempt_id}`, () => host.kernel.steerRun(attempt.target_run_id!, {
    text: payload.text,
    clientRequestId: attempt.client_request_id,
  }), lane, attempt.executor_id ?? undefined);
}

export function dispatchDaily(host: DispatchHost, attempt: AttemptRecord, lane: RuntimeLane = "interactive"): Promise<unknown> {
  const payload = JSON.parse(attempt.payload) as DailyAttemptPayload;
  if (payload.kind === "retarget") {
    if (!host.kernel.retargetDailyFlow) {
      throw new KernelRequestError(404, "daily_retarget_unsupported", "核心不支持安全改投，没有改投。请升级核心后再试。");
    }
    if (!payload.similarId) throw new Error("原来的定时任务没有编号，没有改投");
    return host.runtime.invoke(`daily:${attempt.attempt_id}`, () => host.kernel.retargetDailyFlow!(payload.similarId!, payload.flow, payload.originalReportTo), lane, payload.executorId);
  }
  if (payload.kind === "try") {
    if (!host.kernel.tryDailyFlow) throw new Error("核心不支持试跑");
    if (!payload.flowId) throw new Error("定时任务没有编号");
    return host.runtime.invoke(`daily-try:${attempt.attempt_id}`, () => host.kernel.tryDailyFlow!(payload.flowId!, {
      command_id: payload.commandId,
    }), lane, payload.executorId);
  }
  if (!host.kernel.ensureDailyFlow) throw new Error("核心不支持定时调研");
  return host.runtime.invoke(`daily:${attempt.attempt_id}`, () => host.kernel.ensureDailyFlow!(payload.flow, payload.create ? { create: true } : undefined), lane, payload.executorId);
}
