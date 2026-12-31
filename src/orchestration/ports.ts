import type { ExecutorChoice } from "../capabilities";
import type { InputReceipt, RunSnapshot, StartRunInput, WorktreeDiff } from "../kernel";
import type { BubbleRecord, RunRecord, TaskRecord } from "../store";

/** Kernel access granted to orchestration. Every call goes through the execution runtime. */
export interface OrchestrationHost {
  available(executorId: string): boolean;
  /** Whether runs on this executor may declare client tools. */
  toolsReady(executorId: string): boolean;
  start(request: StartRunInput): Promise<RunSnapshot>;
  inspect(runId: string): Promise<RunSnapshot>;
  steer(runId: string, clientRequestId: string, text: string): Promise<InputReceipt>;
  receipt(runId: string, clientRequestId: string): Promise<InputReceipt | null>;
  cancel(runId: string): Promise<RunSnapshot>;
  /** Read-only worktree diff. Absent when this kernel cannot isolate checkouts. */
  worktreeDiff?(name: string, cursor?: number): Promise<WorktreeDiff>;
  mergeWorktree?(name: string, input: { target: string; expected_head: string; client_request_id: string }): Promise<{ merged: true; head: string }>;
  abandonWorktree?(name: string, input: { client_request_id: string }): Promise<{ abandoned: true }>;
  /** Hand a started run to the observe loop. */
  attach(run: RunSnapshot, taskId: string): void;
  stop(taskId: string): Promise<void>;
  closed(): boolean;
  now(): number;
}

/** Formats an external address will accept. `structured` is a machine-readable schema, or null. */
export interface AddressAccepts {
  text: boolean;
  attachments: boolean;
  structured: unknown;
}

export interface WritableAddress {
  id: string;
  label: string;
  accepts: AddressAccepts;
}

export interface OutboxReceipt {
  status: "accepted" | "rejected" | "checking" | "missing";
  code?: string;
  external_id?: string;
}

/**
 * The only way orchestration sends to an external address.
 * The core implements this; orchestration never calls the kernel send API.
 */
export interface OutboxPort {
  list(): Promise<WritableAddress[]>;
  send(input: {
    addressId: string;
    clientRequestId: string;
    body: string;
    payload?: unknown;
  }): Promise<OutboxReceipt>;
  receipt(clientRequestId: string): Promise<OutboxReceipt>;
}

/** The only way orchestration writes conversation bubbles. */
export interface AnswerPort {
  /** Insert the agent answer, or replace its body when it already exists. */
  publish(id: string, conversationId: string, body: string): void;
  /** Replace the body of an existing answer. No-op when it was never published. */
  revise(id: string, body: string): void;
  /** Record the user-side origin of manually created or recovered work. */
  origin(record: BubbleRecord): void;
  /** Move recovered work records onto a new user-side origin. */
  adopt(taskIds: string[], originBubbleId: string): void;
}

/** A front turn that declared a module tool, verified by the core before routing. */
export interface ToolTurn {
  run: RunRecord;
  origin: BubbleRecord;
  callId: string;
  executors: ExecutorChoice[];
}

/** Client tools implemented outside the core message flow. */
export interface ToolOwner {
  handles(name: string): boolean;
  /** Shown when the core cannot verify the declaring front turn. */
  readonly denied: string;
  /**
   * Runs inside the core transaction that also stores the receipt and
   * returns the tool result. Throwing rolls back both.
   */
  apply(turn: ToolTurn, name: string, args: Record<string, unknown>): unknown;
  /** The message to return for an expected rejection, or undefined to rethrow. */
  rejection(error: unknown): string | undefined;
}

/** Runs whose output the core must not project or control directly. */
export interface RunOwner {
  owns(taskId: string | null | undefined): boolean;
}

/** Read-only execution records. Orchestration does not query tasks, runs, or cards. */
export interface RunReadModel {
  task(taskId: string): TaskRecord | null;
  run(runId: string): RunRecord | null;
  runsForTask(taskId: string): RunRecord[];
  /** True while a question card on this run is still open. */
  waiting(runId: string): boolean;
}
