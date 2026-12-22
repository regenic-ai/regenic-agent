import type { AttemptRecord } from "./command-attempt";
import type { InputReceipt, KernelPort, RunSnapshot, StartRunInput } from "./kernel";
import { serializeStartRequest } from "./start-request";
import type { AgentStore, BubbleRecord, RunRecord } from "./store";

export interface DispatchHost {
  store: AgentStore;
  kernel: KernelPort;
  step: <T>(work: () => Promise<T>) => Promise<T>;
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

export async function dispatchStart(host: DispatchHost, attempt: AttemptRecord): Promise<RunSnapshot> {
  const request = JSON.parse(attempt.payload) as StartRunInput;
  return host.step(() => host.kernel.startRun({
    chainId: request.chainId,
    executorId: request.executorId,
    task: request.task,
    clientRequestId: attempt.client_request_id,
    ...(request.context ? { context: request.context } : {}),
    ...(request.continue ? { continue: true } : {}),
  }));
}

export async function dispatchSteer(host: DispatchHost, attempt: AttemptRecord): Promise<InputReceipt> {
  const payload = JSON.parse(attempt.payload) as { text: string };
  if (!attempt.target_run_id) throw new Error("steer attempt missing target run");
  return host.step(() => host.kernel.steerRun(attempt.target_run_id!, {
    text: payload.text,
    clientRequestId: attempt.client_request_id,
  }));
}
