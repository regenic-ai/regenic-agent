/** Kernel contract and item facts. HTTP paths stay in kernel.ts. */

import type { ExecutorChoice } from "./capabilities";

export interface RunQuestion {
  question_id: string;
  prompt: string;
  options: string[];
  items: Array<{ id: string; prompt: string; options: string[]; multi: boolean; custom: boolean; read_only?: boolean }>;
}

export interface RunSnapshot {
  run_id: string;
  chain_id: string;
  executor_id: string;
  status: string;
  remote_stop?: string;
  summary?: string;
  /** Structured outcome. Absent on an older kernel. */
  result_kind?: "message" | "quiet" | "empty" | "error" | "truncated";
  /** Native end reason. Absent when the kernel did not report one. */
  result_reason?: string;
  /** Verified session the kernel attached to this run. Absent when it has none. */
  source_thread_id?: string;
  questions: RunQuestion[];
}

export interface StartRunInput {
  chainId: string;
  executorId: string;
  task: string;
  clientRequestId: string;
  /** Structured recent conversation. The kernel places it after the task as CONTEXT. */
  context?: { type: "recent_conversation"; messages: Array<{ role: "user" | "assistant"; text: string }> };
  /** Ask the kernel to reuse the previous agent session on this chain. */
  continue?: boolean;
  /** Trusted assistant origin for schedule receipts. */
  origin?: { session_id: string; request_id?: string; schedule_ref?: string };
}

export interface ScheduleToolReceipt {
  status: string;
  operation_id: string;
  tool?: string;
  schedule_id?: string;
  proposal_id?: string;
  version?: number;
  enabled?: boolean;
  timezone?: string;
  next_run_at?: string;
  dst?: "skipped" | "repeated";
  next_cursor?: string;
  expires_at?: string;
  destination?: string;
  title?: string;
  report_to?: { app_id: string; session_id: string; request_id?: string } | null;
  schedule?: {
    frequency: "daily" | "weekly";
    time: string;
    weekdays?: number[];
    timezone: string;
  };
  kept?: boolean;
  similar_id?: string;
  changes?: Record<string, unknown>;
  expected_destination?: { app_id: string; session_id: string; request_id?: string };
  question?: string;
  choices?: Array<{ id: string; label: string }>;
  message?: string;
}

export interface AnswerInput {
  questionId: string;
  clientRequestId: string;
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
}

export interface AnswerReceipt {
  status: "accepted" | "rejected" | "checking";
}

export interface SteerInput {
  text: string;
  clientRequestId: string;
}

export interface InputReceipt {
  status: "delivered" | "rejected" | "checking";
}

export interface RunItemView {
  seq: number;
  kind: string;
  body: Record<string, unknown>;
  /** When the kernel stored this item. Absent from older kernels. */
  created_at?: string;
}

/** Transcript activity or an open turn on this run. Transcript text is not a signal. */
export function transcriptShowsWork(item: RunItemView): boolean {
  return transcriptActivityState(item) === "working";
}

/**
 * Latest structured transcript face. An ended turn wins over a working bit
 * on the same item. Transcript text is not a state.
 */
export function transcriptActivityState(item: RunItemView): "working" | "awaiting_user" | "ended" | "failed" | undefined {
  if (item.kind !== "transcript") return undefined;
  const turn = item.body.turn;
  if (turn && typeof turn === "object" && !Array.isArray(turn)) {
    const record = turn as Record<string, unknown>;
    if (record.state === "ended") return record.ok === false ? "failed" : "ended";
    if (record.state === "open") return "working";
  }
  if (item.body.activity === "working") return "working";
  if (item.body.activity === "awaiting_user") return "awaiting_user";
  return undefined;
}

/**
 * Result item summary. An empty string is not a result.
 * `identity: "ambiguous"` is the kernel's own fact that this summary is not
 * attributed. Transcript text is never a result.
 */
export function resultItemSummary(item: RunItemView): string | undefined {
  if (item.kind !== "result") return undefined;
  if (item.body.identity === "ambiguous") return undefined;
  const summary = item.body.summary;
  return typeof summary === "string" && summary.trim() ? summary : undefined;
}

/**
 * Source events a verified result cites.
 * An ambiguous result has no link. Text is not a link.
 */
export function resultEvidenceIds(item: RunItemView): string[] {
  if (item.kind !== "result" || item.body.identity === "ambiguous") return [];
  if (!Array.isArray(item.body.evidence_event_ids)) return [];
  const ids: string[] = [];
  for (const value of item.body.evidence_event_ids) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * The kernel's own fact that this run's output is not proven yet.
 * Transcript text and a result summary are not this fact.
 */
export function sourceOutputUnresolved(item: RunItemView): boolean {
  return item.kind === "source" && item.body.output === "unresolved";
}

const REQUEST_ID = /^[\x21-\x7e]{1,128}$/;

/** Request id stored on a source fact. Absent when the source did not record one. */
export function sourceRequestId(item: RunItemView): string | undefined {
  if (item.kind !== "source" || typeof item.body.request_id !== "string") return undefined;
  return REQUEST_ID.test(item.body.request_id) ? item.body.request_id : undefined;
}

/**
 * Finish the executor claimed on a source fact.
 * Absent when that fact does not name one. Transcript text is not a claim.
 */
export function sourceClaim(item: RunItemView): "completed" | "failed" | "none" | undefined {
  if (!sourceOutputUnresolved(item)) return undefined;
  if (item.body.claimed_status === "completed" || item.body.claimed_status === "failed") {
    return item.body.claimed_status;
  }
  return "none";
}

/** Session id carried on a source fact or a result. Transcript text is not a source. */
export function sourceThreadId(item: RunItemView): string | undefined {
  if (item.kind === "source") return threadIdOf(item.body.thread_id);
  if (item.kind !== "result") return undefined;
  const source = item.body.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  return threadIdOf((source as Record<string, unknown>).thread_id);
}

export function threadIdOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id || undefined;
}

export type DailyReportAddress = { app_id: string; session_id: string; request_id: string };

export type DailyFlowResult =
  | { outcome: "confirmed"; id?: string; schedule?: string; enabled?: boolean }
  | { outcome: "paused"; id: string; schedule?: string; enabled: false }
  | { outcome: "similar"; id: string; schedule?: string; report_to?: DailyReportAddress | null; enabled?: boolean; executor?: string }
  | { outcome: "period"; id: string; schedule: string; report_to?: DailyReportAddress | null; enabled?: boolean; executor?: string };

export interface DailyTryResult {
  run_id?: string;
  work_item_id?: string;
  report_to: { app_id: string; session_id: string; request_id?: string } | null;
}

export interface ReplyRequest {
  threadId: string;
  text: string;
  clientRequestId: string;
}

/** A saved activity fact on a source session. Not a reply and not a title. */
export interface ThreadActivityFact {
  id: string;
  native_type?: string;
  text?: string;
  /**
   * Preview, or the complete source file when that file was read.
   * Absent when there is nothing further to open.
   */
  payload?: string;
  /**
   * Content-part index of the complete source file.
   * Set only when the saved payload says it was truncated into that file.
   */
  source_part?: number;
  /** Copied from the saved event. Absent when that event named none. */
  request_id?: string;
  occurred_at?: string;
}

/** A saved user-visible message. Not proof that it answers a run. */
export interface ThreadSourceMessage {
  id: string;
  text: string;
  /** Copied from the saved event. Absent when that event named none. */
  request_id?: string;
  occurred_at?: string;
  /**
   * Structured speaker copied from the event.
   * Absent when the event did not say who sent it.
   */
  speaker?: "assistant" | "other";
}

export interface ThreadActivityPage {
  facts: ThreadActivityFact[];
  messages: ThreadSourceMessage[];
  /** Last saved event on this page. The next read starts after it. */
  cursor?: { at: string; id: string };
}

/**
 * One trigger of a schedule, already persisted by the kernel.
 * The assistant saves this before choosing whether to show it.
 * A prose confirmation is not one of these facts.
 */
export interface ScheduleDelivery {
  /** Deduplication key for this trigger. A repeat does not show again. */
  key: string;
  schedule_id: string;
  /** This trigger's own run. Distinct from the turn that set the schedule up. */
  run_id: string;
  /**
   * Conversation this trigger belongs to: a local message id or a source thread id.
   * A message id is also the original request. A thread id is not.
   * An id this chat cannot resolve stays saved and unshown.
   */
  destination_id: string;
  /** Owning app. Absent on an older kernel. A different app is saved and not shown. */
  app_id?: string;
  /** Original request. Used only to cite a destination that was confirmed on its own. */
  request_id?: string;
  /** Source message. A second message of the same trigger has its own id. */
  message_id?: string;
  /** Revision of that message. An older revision does not replace a newer body. */
  revision?: number;
  /** Trigger instance. A retry reuses it. The next trigger has another one. */
  occurrence_id?: string;
  /** `occurrence` quiets every unshown message of that trigger. `message` is one message. */
  scope?: "occurrence" | "message";
  /** Visible text. Empty means this trigger has nothing new. */
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled" | "failed";
  result_kind?: "message" | "quiet" | "empty" | "error" | "truncated";
  /** Feed position when the kernel reports one. Absent pages stay in arrival order. */
  seq?: number;
}

export interface KernelPort {
  /**
   * Confirm this exact delivery address, or report a similar task without posting.
   * `create` posts even when a similar task already exists.
   */
  ensureDailyFlow?(
    flow: ReturnType<typeof import("./daily").dailyFlow>,
    options?: { create?: boolean },
  ): Promise<DailyFlowResult | void>;
  /** Point an existing task at this address after the user asks. The schedule is the saved trigger. */
  retargetDailyFlow?(
    id: string,
    flow: ReturnType<typeof import("./daily").dailyFlow>,
    original?: { app_id: string; session_id: string; request_id?: string } | null,
  ): Promise<{ schedule: string; enabled?: boolean } | void>;
  /** Current saved receipt address. Used to refresh a confirmation after a conflict. */
  readDailyFlow?(id: string): Promise<{
    id: string;
    schedule?: string;
    enabled?: boolean;
    executor?: string;
    report_to?: { app_id: string; session_id: string; request_id?: string } | null;
  } | null>;
  /** Run one new execution. The report target is the one this execution froze. */
  tryDailyFlow?(id: string, input?: { command_id?: string }): Promise<DailyTryResult | void>;
  listExecutors(): Promise<ExecutorChoice[]>;
  /** Recent conversation titles. Empty when the directory cannot be read. */
  listRecentThreads(): Promise<Array<{ title: string }>>;
  /**
   * Saved events on one source session.
   * Activity facts and user-visible messages are returned. This does not start a run.
   */
  listThreadActivities(threadId: string, after?: { at: string; id: string }): Promise<ThreadActivityPage>;
  startRun(input: StartRunInput): Promise<RunSnapshot>;
  /** True when Core advertises schedule_tools_v1. */
  scheduleTools?(): Promise<boolean>;
  listScheduleOperations?(runId: string): Promise<ScheduleToolReceipt[]>;
  getScheduleOperation?(operationId: string): Promise<ScheduleToolReceipt | null>;
  resolveScheduleProposal?(proposalId: string, input: { decision: string; version?: number }): Promise<ScheduleToolReceipt>;
  getRun(runId: string): Promise<RunSnapshot>;
  listItems(runId: string, after: number): Promise<{ items: RunItemView[]; cursor: number }>;
  /**
   * Sealed runs whose item log moved past the stored cursor.
   * Absent when this kernel cannot report that. The caller then reads each
   * open cursor. An empty list is not a message completion boundary.
   * This does not start a run and does not read run status.
   */
  itemMoves?(cursors: Array<{ runId: string; after: number }>): Promise<string[]>;
  /**
   * Open runs whose remote status moved.
   * Absent when this kernel cannot report that. The caller then refreshes a
   * bounded set of open snapshots. This does not start a run.
   */
  runMoves?(cursors: Array<{ runId: string; after: number }>): Promise<string[]>;
  /** Drop the item wake stream. Later item reads use the stored cursors. */
  close?(): void;
  /**
   * One page of schedule triggers. This does not start a run.
   * `caught_up` is a valid empty page. `invalid` is a 200 body that is not a page.
   * `unavailable` keeps the cursor. `unsupported` is only for a feed that has
   * never succeeded and has no saved progress. `retain` asks the client not to
   * retire the feed when this process already has a cursor or a pending report.
   */
  listScheduleDeliveries?(after: string | null, options?: { retain?: boolean }): Promise<{
    deliveries: ScheduleDelivery[];
    cursor: string | null;
    status?: "page" | "caught_up" | "unavailable" | "unsupported" | "invalid";
    error?: string;
  }>;
  stopRun(runId: string): Promise<RunSnapshot>;
  answerRun(runId: string, input: AnswerInput): Promise<AnswerReceipt>;
  getAnswer(runId: string, clientRequestId: string): Promise<AnswerReceipt | null>;
  steerRun(runId: string, input: SteerInput): Promise<InputReceipt>;
  getInput(runId: string, clientRequestId: string): Promise<InputReceipt | null>;
  sendReply(input: ReplyRequest): Promise<{ accepted: true }>;
}

export class KernelRequestError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KernelRequestError";
  }
}

export function isDailyAddressConflict(error: unknown): boolean {
  return error instanceof KernelRequestError && error.code === "daily_address_conflict";
}

export function isDailyRetargetUnsupported(error: unknown): boolean {
  return error instanceof KernelRequestError && error.code === "daily_retarget_unsupported";
}

/** Stored receipt identity. `request_id` is part of the address, not only a citation. */
export function sameReportTarget(
  left?: { app_id?: string; session_id?: string; request_id?: string } | null,
  right?: { app_id?: string; session_id?: string; request_id?: string } | null,
): boolean {
  if (!left || !right) return false;
  return left.app_id === right.app_id
    && left.session_id === right.session_id
    && reportRequestId(left.request_id) === reportRequestId(right.request_id);
}

export function isDefiniteDailyFailure(error: unknown): boolean {
  if (isDailyAddressConflict(error) || isDailyRetargetUnsupported(error)) return true;
  if (error instanceof KernelRequestError) {
    return error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 409;
  }
  const message = error instanceof Error ? error.message : "";
  return /没有改投|没有编号|已变化|未确认改投|不支持安全改投|不支持改投/.test(message);
}

function reportRequestId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
