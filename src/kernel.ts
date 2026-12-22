import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { ExecutorChoice } from "./capabilities";
import { describeSchedule } from "./daily";

/**
 * The only module that knows the kernel's HTTP paths.
 * Everything else talks to KernelPort.
 */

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

function threadIdOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id || undefined;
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
  ): Promise<{ schedule: string } | void>;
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
  getRun(runId: string): Promise<RunSnapshot>;
  listItems(runId: string, after: number): Promise<{ items: RunItemView[]; cursor: number }>;
  /**
   * Sealed runs whose item log moved past the stored cursor.
   * Absent when this kernel cannot report that. The caller then reads each
   * open cursor. An empty list is not a message completion boundary.
   * This does not start a run and does not read run status.
   */
  itemMoves?(cursors: Array<{ runId: string; after: number }>): Promise<string[]>;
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

const APP_ID = "regenic.agent";

/**
 * Wake for sealed item cursors.
 * `GET /v1/me/events` emits `run.updated` when the core saves items.
 * A quiet stream is not a message completion boundary. The caller still
 * reconciles a bounded set of open cursors. A missing stream is not the
 * same as a temporary failure: only a non-event response stops reconnecting.
 * This does not send the cursor list and does not start a run.
 */
function openEventStream(
  origin: string,
  personalKey: string,
  onStop: (destroy: () => void) => void,
): Promise<{
  status: number;
  contentType: string;
  stream: AsyncIterable<Uint8Array>;
  destroy: () => void;
}> {
  const url = new URL("/v1/me/events", origin);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        "x-regenic-personal-key": personalKey,
      },
    }, (response) => {
      const destroy = () => {
        response.destroy();
        req.destroy();
      };
      onStop(destroy);
      resolve({
        status: response.statusCode ?? 0,
        contentType: String(response.headers["content-type"] ?? ""),
        stream: response,
        destroy,
      });
    });
    onStop(() => req.destroy());
    req.on("error", reject);
    req.end();
  });
}

function watchItemMoves(
  origin: string,
  personalKey: string,
): {
  itemMoves: (cursors: Array<{ runId: string; after: number }>) => Promise<string[]>;
  close: () => void;
} {
  const pending = new Set<string>();
  let mode: "unknown" | "events" | "absent" | "retry" = "unknown";
  let reading = false;
  let stopped = false;
  let destroyActive: (() => void) | null = null;
  let backoff = 0;
  let retryAt = 0;

  const scheduleRetry = (): void => {
    mode = "retry";
    const wait = backoff;
    backoff = Math.min(backoff === 0 ? 250 : backoff * 2, 30_000);
    retryAt = Date.now() + wait;
  };

  const connect = (): Promise<void> => {
    if (stopped || reading) return Promise.resolve();
    reading = true;
    let finishHeaders = (): void => {};
    const headers = new Promise<void>((resolve) => {
      finishHeaders = () => resolve();
    });
    const settled = headers.then(() => undefined, () => undefined);
    void (async () => {
      try {
        const opened = await openEventStream(origin, personalKey, (destroy) => {
          destroyActive = destroy;
        });
        const stream = opened.status >= 200 && opened.status < 300 && opened.contentType.includes("text/event-stream");
        const unsupported = opened.status === 404 || opened.status === 405 || opened.status === 501
          || (opened.status >= 200 && opened.status < 300 && !opened.contentType.includes("text/event-stream"));
        if (stopped || !stream) {
          opened.destroy();
          if (!stopped && unsupported) {
            mode = "absent";
            backoff = 0;
          } else if (!stopped) scheduleRetry();
          return;
        }
        mode = "events";
        backoff = 0;
        finishHeaders();
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of opened.stream) {
          if (stopped) break;
          buffer += decoder.decode(chunk, { stream: true });
          const blocks = buffer.split(/\n\n/);
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            let event = "message";
            let data = "";
            for (const line of block.split(/\n/)) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (event !== "run.updated" || !data || data === "heartbeat") continue;
            try {
              const body = JSON.parse(data) as { run_id?: unknown };
              if (typeof body.run_id === "string" && body.run_id) pending.add(body.run_id);
            } catch {
              // Ignore a malformed event. The cursor reconcile still reads the run.
            }
          }
        }
        opened.destroy();
      } catch {
        if (!stopped && mode !== "absent") scheduleRetry();
      } finally {
        finishHeaders();
        destroyActive = null;
        const dropped = mode === "events";
        reading = false;
        if (!stopped && dropped) scheduleRetry();
      }
    })();
    return settled;
  };

  return {
    // Headers are awaited so a retry is visible to this poll. The open body
    // keeps its own connection and does not block later item reads.
    // An empty list is not a completion boundary. The caller reconciles cursors.
    itemMoves: async (cursors) => {
      if (!stopped && !reading && mode !== "absent" && Date.now() >= retryAt) await connect();
      return cursors.map((cursor) => cursor.runId).filter((id) => pending.delete(id));
    },
    close: () => {
      stopped = true;
      destroyActive?.();
      destroyActive = null;
    },
  };
}

export function readScheduleDeliveries(body: unknown, after: string | null): {
  status: "page" | "caught_up" | "invalid";
  deliveries: ScheduleDelivery[];
  cursor: string | null;
  error?: string;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: "invalid", deliveries: [], cursor: after, error: "schedule response is not an object" };
  }
  const record = body as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, "deliveries") || !Array.isArray(record.deliveries)) {
    return { status: "invalid", deliveries: [], cursor: after, error: "schedule response is missing deliveries" };
  }
  if (record.cursor != null && (typeof record.cursor !== "string" || record.cursor.trim() === "")) {
    return { status: "invalid", deliveries: [], cursor: after, error: "schedule cursor is invalid" };
  }
  const cursor = typeof record.cursor === "string" && record.cursor.trim() !== "" ? record.cursor : null;
  if (record.deliveries.length === 0) {
    return { status: "caught_up", deliveries: [], cursor: cursor ?? after };
  }
  if (!cursor || cursor === after) {
    return { status: "invalid", deliveries: [], cursor: after, error: "schedule cursor did not advance" };
  }
  const deliveries: ScheduleDelivery[] = [];
  for (const row of record.deliveries) {
    const parsed = readOneScheduleDelivery(row);
    if (!parsed) {
      return { status: "invalid", deliveries: [], cursor: after, error: "schedule record is incomplete" };
    }
    deliveries.push(parsed);
  }
  return { status: "page", deliveries, cursor };
}

function readOneScheduleDelivery(row: unknown): ScheduleDelivery | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const item = row as Record<string, unknown>;
  const key = stringField(item.key);
  const scheduleId = stringField(item.schedule_id);
  const runId = stringField(item.run_id);
  const destinationId = stringField(item.destination_id);
  const disposition = item.disposition;
  if (!key || !scheduleId || !runId || !destinationId) return null;
  if (disposition !== "notify" && disposition !== "quiet" && disposition !== "cancelled" && disposition !== "failed") return null;
  const text = item.body;
  if (text !== null && text !== undefined && typeof text !== "string") return null;
  const appId = optionalIdentity(item.app_id);
  const requestId = optionalIdentity(item.request_id);
  const messageId = optionalIdentity(item.message_id);
  const revision = optionalRevision(item.revision);
  const occurrenceId = optionalIdentity(item.occurrence_id);
  const scope = item.scope === "occurrence" || item.scope === "message" ? item.scope : null;
  return {
    key,
    schedule_id: scheduleId,
    run_id: runId,
    destination_id: destinationId,
    ...(appId ? { app_id: appId } : {}),
    ...(requestId ? { request_id: requestId } : {}),
    ...(messageId ? { message_id: messageId } : {}),
    ...(revision === null ? {} : { revision }),
    ...(occurrenceId ? { occurrence_id: occurrenceId } : {}),
    ...(scope ? { scope } : {}),
    body: typeof text === "string" ? text : null,
    disposition,
    ...(item.result_kind === "message" || item.result_kind === "quiet" || item.result_kind === "empty" || item.result_kind === "error" || item.result_kind === "truncated"
      ? { result_kind: item.result_kind }
      : {}),
    ...(typeof item.seq === "number" && Number.isInteger(item.seq) && item.seq > 0 ? { seq: item.seq } : {}),
  };
}

function optionalRevision(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function optionalIdentity(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export type DailyFlowResult =
  | { outcome: "confirmed"; id?: string; schedule?: string }
  | { outcome: "similar"; id: string; schedule?: string }
  | { outcome: "period"; id: string; schedule: string };

export interface DailyTryResult {
  run_id?: string;
  work_item_id?: string;
  report_to: { app_id: string; session_id: string; request_id?: string } | null;
}

export function createHttpKernel(options: {
  origin: string;
  personalKey: string;
  fetch?: typeof fetch;
}): KernelPort {
  const origin = options.origin.replace(/\/$/, "");
  const request = options.fetch ?? fetch;
  const moves = watchItemMoves(origin, options.personalKey);
  let schedules: "unknown" | "present" | "unsupported" = "unknown";
  return {
    ensureDailyFlow: async (flow, choice) => {
      const existing = await call(request, origin, options.personalKey, "GET", "/v1/me/flows");
      if (!Array.isArray(existing)) throw new Error("无法读取自动化列表");
      const exact = existing.find(row => sameDailyReceipt(row, flow));
      if (exact) return { outcome: "confirmed", id: flowRowId(exact), schedule: scheduleOf(exact) };
      if (existing.some(row => sameDailyAddress(row, flow))) {
        throw new Error("定时任务已变化，请检查自动化设置");
      }
      const similar = choice?.create ? undefined : existing.find(row => similarDailyTask(row, flow));
      if (similar) return { outcome: "similar", id: flowRowId(similar), schedule: scheduleOf(similar) };
      const period = choice?.create ? undefined : existing.find(row => differentDailyPeriod(row, flow));
      if (period) return { outcome: "period", id: flowRowId(period), schedule: scheduleOf(period) };
      const saved = await call(request, origin, options.personalKey, "POST", "/v1/me/flows", flow);
      if (!sameDailyReceipt(saved, flow)) throw new Error("核心未确认报告投递地址，请检查自动化设置");
      return { outcome: "confirmed", id: flowRowId(saved), schedule: scheduleOf(saved) };
    },
    retargetDailyFlow: async (id, flow) => {
      if (!id) throw new Error("原来的定时任务没有编号，没有改投");
      const existing = await call(request, origin, options.personalKey, "GET", "/v1/me/flows");
      if (!Array.isArray(existing)) throw new Error("无法读取自动化列表");
      const current = existing.find(row => flowRowId(row) === id);
      if (!current || !similarDailyTask(current, flow) || !sameDailyShape(current, flow, true)) {
        throw new Error("原来的定时任务已变化，没有改投");
      }
      const config = asRecord(asRecord(current).config);
      const saved = await call(request, origin, options.personalKey, "POST", `/v1/me/flows/${encodeURIComponent(id)}`, {
        name: stringField(asRecord(current).name) || flow.name,
        config: { ...config, report_to: flow.config.report_to },
      });
      if (!sameDailyAddress(saved, flow) || !sameDailyShape(saved, flow, true)) {
        throw new Error("核心未确认改投后的地址");
      }
      return { schedule: scheduleOf(saved) };
    },
    tryDailyFlow: async (id, input) => {
      if (!id) throw new Error("定时任务没有编号");
      const body = asRecord(await call(request, origin, options.personalKey, "POST", `/v1/me/flows/${encodeURIComponent(id)}/try`, {
        ...(input?.command_id ? { command_id: input.command_id } : {}),
      }));
      const report = asRecord(body.report_to);
      const appId = stringField(report.app_id);
      const sessionId = stringField(report.session_id);
      const requestId = stringField(report.request_id);
      return {
        ...(stringField(asRecord(body.run).id) ? { run_id: stringField(asRecord(body.run).id) } : {}),
        ...(stringField(asRecord(body.work_item).id) ? { work_item_id: stringField(asRecord(body.work_item).id) } : {}),
        report_to: appId && sessionId
          ? { app_id: appId, session_id: sessionId, ...(requestId ? { request_id: requestId } : {}) }
          : null,
      };
    },
    listExecutors: async () => {
      const body = await call(request, origin, options.personalKey, "GET", "/v1/me/executors");
      const rows = Array.isArray(body) ? body : [];
      return rows.flatMap((row) => {
        const choice = choiceFrom(row);
        return choice ? [choice] : [];
      });
    },
    listRecentThreads: async () => {
      try {
        const body = await call(
          request,
          origin,
          options.personalKey,
          "GET",
          "/v1/me/inbox/directory?list=shown&limit=8",
        );
        const rows = Array.isArray(body) ? body : [];
        return rows.flatMap((row) => {
          const record = asRecord(row);
          if (record.hidden === true) return [];
          const title = stringField(record.pref_title)
            || stringField(record.display_name)
            || stringField(record.catalog_label);
          return title ? [{ title }] : [];
        });
      } catch {
        return [];
      }
    },
    listThreadActivities: async (threadId, after) => {
      const params = new URLSearchParams({ thread_id: threadId });
      if (after?.at && after.id) {
        params.set("since", after.at);
        params.set("since_id", after.id);
      }
      const body = await call(
        request,
        origin,
        options.personalKey,
        "GET",
        `/v1/me/inbox?${params.toString()}`,
      );
      const page = readThreadActivityPage(body);
      await fillSourceFiles(page, (eventId, partIndex) => readEventFile(
        request,
        origin,
        options.personalKey,
        eventId,
        partIndex,
      ));
      return page;
    },
    startRun: async (input) => {
      const body = await call(request, origin, options.personalKey, "POST", "/v1/me/runs", {
        app_id: APP_ID,
        chain_id: input.chainId,
        executor_id: input.executorId,
        mode: "interactive",
        task: input.task,
        deliver: { kind: "none" },
        client_request_id: input.clientRequestId,
        ...(input.context ? { context: input.context } : {}),
        ...(input.continue ? { continue: true } : {}),
      });
      return snapshotFrom(body);
    },
    itemMoves: moves.itemMoves,
    close: moves.close,
    listScheduleDeliveries: async (after, probe) => {
      if (schedules === "unsupported") return { deliveries: [], cursor: after, status: "unsupported" };
      const query = after ? `?after=${encodeURIComponent(after)}` : "";
      try {
        const body = await call(request, origin, options.personalKey, "GET", `/v1/me/schedule-deliveries${query}`);
        const page = readScheduleDeliveries(body, after);
        if (page.status === "invalid") return page;
        schedules = "present";
        return page;
      } catch (error) {
        const missing = error instanceof KernelRequestError
          && (error.httpStatus === 404 || error.httpStatus === 405 || error.httpStatus === 501);
        const retain = Boolean(probe?.retain || after);
        if (missing && schedules === "unknown" && !retain) {
          schedules = "unsupported";
          return { deliveries: [], cursor: after, status: "unsupported" };
        }
        return { deliveries: [], cursor: after, status: "unavailable" };
      }
    },
    listItems: async (runId, after) => {
      const body = asRecord(await call(
        request,
        origin,
        options.personalKey,
        "GET",
        `/v1/me/runs/${encodeURIComponent(runId)}/items?after=${encodeURIComponent(String(after))}`,
      ));
      const items = Array.isArray(body.items) ? body.items.flatMap((item) => {
        const record = asRecord(item);
        const seq = typeof record.seq === "number" ? record.seq : Number(record.seq);
        if (!Number.isInteger(seq)) return [];
        const createdAt = typeof record.created_at === "string" && !Number.isNaN(Date.parse(record.created_at))
          ? record.created_at
          : undefined;
        return [{
          seq,
          kind: stringField(record.kind),
          body: asRecord(record.body),
          ...(createdAt ? { created_at: createdAt } : {}),
        }];
      }) : [];
      const cursor = typeof body.cursor === "number" ? body.cursor : after;
      return { items, cursor };
    },
    getRun: async (runId) => snapshotFrom(await call(
      request, origin, options.personalKey, "GET", `/v1/me/runs/${encodeURIComponent(runId)}`,
    )),
    stopRun: async (runId) => snapshotFrom(await call(
      request, origin, options.personalKey, "POST", `/v1/me/runs/${encodeURIComponent(runId)}/stop`,
    )),
    getAnswer: async (runId, clientRequestId) => {
      try {
        const body = await call(
          request,
          origin,
          options.personalKey,
          "GET",
          `/v1/me/runs/${encodeURIComponent(runId)}/answers/${encodeURIComponent(clientRequestId)}`,
        );
        return { status: receiptStatus(body) };
      } catch (error) {
        if (error instanceof KernelRequestError && error.httpStatus === 404) return null;
        throw error;
      }
    },
    getInput: async (runId, clientRequestId) => {
      try {
        const body = await call(
          request,
          origin,
          options.personalKey,
          "GET",
          `/v1/me/runs/${encodeURIComponent(runId)}/inputs/${encodeURIComponent(clientRequestId)}`,
        );
        return { status: inputReceiptStatus(body) };
      } catch (error) {
        if (error instanceof KernelRequestError && error.httpStatus === 404) return null;
        throw error;
      }
    },
    steerRun: async (runId, input) => {
      const body = await call(
        request,
        origin,
        options.personalKey,
        "POST",
        `/v1/me/runs/${encodeURIComponent(runId)}/input`,
        { text: input.text, client_request_id: input.clientRequestId },
      );
      return { status: inputReceiptStatus(body) };
    },
    answerRun: async (runId, input) => {
      const body = await call(
        request,
        origin,
        options.personalKey,
        "POST",
        `/v1/me/runs/${encodeURIComponent(runId)}/answer`,
        {
          question_id: input.questionId,
          client_request_id: input.clientRequestId,
          answers: input.answers,
        },
      );
      return { status: receiptStatus(body) };
    },
    sendReply: async (input) => {
      await call(request, origin, options.personalKey, "POST", "/v1/me/replies", {
        thread_id: input.threadId,
        text: input.text,
        client_request_id: input.clientRequestId,
      });
      return { accepted: true };
    },
  };
}

async function call(
  request: typeof fetch,
  origin: string,
  personalKey: string,
  method: "GET" | "POST",
  path: string,
  payload?: unknown,
): Promise<unknown> {
  const response = await request(`${origin}${path}`, {
    method,
    headers: {
      accept: "application/json",
      "x-regenic-personal-key": personalKey,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) as unknown : undefined;
  if (!response.ok) {
    const record = asRecord(body);
    const error = asRecord(record.error);
    throw new KernelRequestError(
      response.status,
      typeof error.code === "string" ? error.code : "kernel_error",
      typeof error.message === "string" ? error.message : response.statusText,
    );
  }
  return body;
}

function snapshotFrom(value: unknown): RunSnapshot {
  const record = asRecord(value);
  const result = asRecord(record.result);
  return {
    run_id: stringField(record.run_id),
    chain_id: stringField(record.chain_id),
    executor_id: stringField(record.executor_id),
    status: stringField(record.status),
    ...(typeof record.remote_stop === "string" ? { remote_stop: record.remote_stop } : {}),
    ...(typeof result.summary === "string" ? { summary: result.summary } : {}),
    ...(result.kind === "message" || result.kind === "quiet" || result.kind === "empty" || result.kind === "error" || result.kind === "truncated"
      ? { result_kind: result.kind }
      : {}),
    ...(typeof result.reason === "string" && result.reason.trim() ? { result_reason: result.reason.trim() } : {}),
    ...(threadIdOf(asRecord(record.source).thread_id)
      ? { source_thread_id: threadIdOf(asRecord(record.source).thread_id) }
      : {}),
    questions: Array.isArray(record.questions)
      ? record.questions.flatMap((item) => {
          const question = questionFrom(item);
          return question ? [question] : [];
        })
      : [],
  };
}

function questionFrom(value: unknown): RunQuestion | null {
  const record = asRecord(value);
  const questionId = stringField(record.question_id);
  const prompt = asRecord(record.prompt);
  const items = Array.isArray(prompt.questions) ? prompt.questions.flatMap((item) => {
    const question = asRecord(item);
    const id = stringField(question.id);
    const prompt = stringField(question.prompt);
    if (!id && !prompt) return [];
    const options = optionLabels(question.options);
    const readOnly = question.read_only === true || !id;
    return [{
      id,
      prompt,
      options,
      multi: question.multi_select === true,
      custom: question.allow_custom === true || options.length === 0,
      ...(readOnly ? { read_only: true } : {}),
    }];
  }) : [];
  if (!questionId || items.length === 0) return null;
  return {
    question_id: questionId,
    prompt: items.map((item) => item.prompt).filter((item) => item).join("\n"),
    options: items.flatMap((item) => item.options),
    items,
  };
}

function choiceFrom(value: unknown): ExecutorChoice | null {
  const record = asRecord(value);
  const id = stringField(record.executor_type) || stringField(record.id);
  if (!id) return null;
  const capabilities = asRecord(record.capabilities);
  return {
    id,
    label: labelOf(record.label) || id,
    interactive: capabilities.interactive === true,
    steer: capabilities.steer === true,
    continue: capabilities.continue === true,
    cancel: capabilities.cancel === true,
    prompts: capabilities.prompts === true,
  };
}

function labelOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const record = asRecord(value);
  return stringField(record.literal) || stringField(record.zh) || stringField(record.en);
}

function optionLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const label = stringField(asRecord(item).label);
    return label ? [label] : [];
  });
}

function receiptStatus(value: unknown): AnswerReceipt["status"] {
  const status = asRecord(value).status;
  return status === "accepted" || status === "rejected" ? status : "checking";
}

function inputReceiptStatus(value: unknown): InputReceipt["status"] {
  const status = asRecord(value).status;
  return status === "delivered" || status === "rejected" ? status : "checking";
}

const ACTIVITY_PAYLOAD_LIMIT = 400;

/** One line for an activity fact. The text is a label, not an answer. */
export function activityFactLabel(fact: { native_type?: string; text?: string }): string {
  const text = fact.text?.replace(/\s+/g, " ").trim() ?? "";
  const native = fact.native_type?.trim() ?? "";
  if (native && text && native !== text) return `${native} · ${text}`;
  if (text) return text;
  return native || "activity";
}

/**
 * Keep activity facts and user-visible messages from a saved inbox page.
 * A title, a status, or a question is not a message. Request identity is copied, not inferred.
 */
export function readThreadActivityPage(body: unknown): ThreadActivityPage {
  const rows = Array.isArray(body) ? body : [];
  const facts: ThreadActivityFact[] = [];
  const messages: ThreadSourceMessage[] = [];
  let cursor: { at: string; id: string } | undefined;
  for (const row of rows) {
    const record = asRecord(row);
    const event = asRecord(record.event);
    const id = stringField(event.id);
    const ingestedAt = stringField(event.ingested_at);
    if (id && ingestedAt && (!cursor || ingestedAt > cursor.at || (ingestedAt === cursor.at && id > cursor.id))) {
      cursor = { at: ingestedAt, id };
    }
    if (!id) continue;
    const requestId = requestIdOf(record);
    const occurredAt = stringField(event.occurred_at);
    const occurred = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : undefined;
    if (record.record_class === "activity") {
      const nativeType = stringField(record.native_type);
      const text = typeof record.body_text === "string" ? record.body_text : "";
      const fact = {
        ...(nativeType ? { native_type: nativeType } : {}),
        ...(text.trim() ? { text } : {}),
      };
      const rawPayload = asRecord(event.attrs).payload;
      const payload = limitedActivityPayload(rawPayload, activityFactLabel(fact));
      const sourcePart = sourceFilePart(record, rawPayload);
      facts.push({
        id,
        ...fact,
        ...(payload ? { payload } : {}),
        ...(sourcePart !== undefined ? { source_part: sourcePart } : {}),
        ...(requestId ? { request_id: requestId } : {}),
        ...(occurred ? { occurred_at: occurred } : {}),
      });
      continue;
    }
    const text = typeof record.body_text === "string" ? record.body_text.trim() : "";
    const speaker = messageSpeaker(record);
    if (visibleSourceMessage(record, text, speaker)) {
      messages.push({
        id,
        text,
        ...(requestId ? { request_id: requestId } : {}),
        ...(occurred ? { occurred_at: occurred } : {}),
        ...(speaker === "assistant" || speaker === "other" ? { speaker } : {}),
      });
    }
  }
  return { facts, messages, ...(cursor ? { cursor } : {}) };
}

function purposeOf(record: Record<string, unknown>): string {
  return stringField(record.purpose) || stringField(asRecord(record.surface).purpose);
}

/**
 * Who the saved event says sent this line.
 * A user or outbound line is the sender's own message, not an answer.
 */
function messageSpeaker(record: Record<string, unknown>): "user" | "assistant" | "other" | undefined {
  const surface = asRecord(record.surface);
  const kind = stringField(record.kind) || stringField(surface.kind);
  const direction = stringField(record.direction) || stringField(surface.direction);
  if (kind === "user" || direction === "outbound") return "user";
  if (kind === "assistant") return "assistant";
  if (kind === "system" || direction === "inbound") return "other";
  return undefined;
}

/**
 * A user-visible message. `purpose: "message"` is explicit.
 * Older kernels store the assistant line as an utterance with no purpose.
 * A user line, a title, or a question is not this.
 * The user's own outbound line is not projected again.
 */
function visibleSourceMessage(
  record: Record<string, unknown>,
  text: string,
  speaker: "user" | "assistant" | "other" | undefined,
): boolean {
  if (record.record_class !== "utterance" || !text || speaker === "user") return false;
  const purpose = purposeOf(record);
  if (purpose === "question" || purpose === "status" || purpose === "tool" || purpose === "unknown") return false;
  if (purpose === "message") return true;
  if (purpose !== "") return false;
  return speaker === "assistant";
}

function requestIdOf(record: Record<string, unknown>): string | undefined {
  const value = stringField(asRecord(record.surface).request_id) || stringField(record.request_id);
  return /^[\x21-\x7e]{1,128}$/.test(value) ? value : undefined;
}

const SOURCE_FILE = "source.json";
/** A complete source file larger than this stays a preview plus an explicit size. */
const SOURCE_NOTE_LIMIT = 256 * 1024;

/**
 * Part index of the attachment that holds the rest of a truncated source object.
 * A payload that already fits, or a file the event did not name, has none.
 */
function sourceFilePart(record: Record<string, unknown>, payload: unknown): number | undefined {
  const marker = asRecord(payload);
  if (marker.retained !== false || marker.reason !== "truncated" || marker.content_part !== SOURCE_FILE) {
    return undefined;
  }
  const attachments = Array.isArray(record.attachments) ? record.attachments : [];
  for (const item of attachments) {
    const file = asRecord(item);
    if (file.filename !== SOURCE_FILE) continue;
    const index = file.part_index;
    if (typeof index === "number" && Number.isInteger(index) && index >= 0) return index;
  }
  return undefined;
}

/**
 * Replace a truncated preview with the source file the inbox already stored.
 * A missing or unreadable file leaves the preview. A file that does not fit
 * in the row keeps the preview and records its size. This does not create a message.
 */
export async function fillSourceFiles(
  page: ThreadActivityPage,
  read: (eventId: string, partIndex: number) => Promise<string | undefined>,
): Promise<void> {
  for (const fact of page.facts) {
    if (fact.source_part === undefined) continue;
    let text: string | undefined;
    try {
      text = await read(fact.id, fact.source_part);
    } catch {
      text = undefined;
    }
    if (!text) continue;
    if (text.length > SOURCE_NOTE_LIMIT) {
      const note = `完整内容 ${text.length} 字节，没有放进这一行。`;
      fact.payload = fact.payload ? `${fact.payload}\n${note}` : note;
      continue;
    }
    fact.payload = text;
  }
}

async function readEventFile(
  request: typeof fetch,
  origin: string,
  personalKey: string,
  eventId: string,
  partIndex: number,
): Promise<string | undefined> {
  const response = await request(
    `${origin}/v1/me/events/${encodeURIComponent(eventId)}/files/${partIndex}`,
    {
      headers: {
        accept: "application/json, text/plain, */*",
        "x-regenic-personal-key": personalKey,
      },
    },
  );
  if (!response.ok) return undefined;
  return response.text();
}

function limitedActivityPayload(payload: unknown, label: string): string | undefined {
  if (payload === undefined || payload === null) return undefined;
  let encoded: string;
  try {
    encoded = typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    return undefined;
  }
  if (!encoded || encoded === "{}" || encoded === label) return undefined;
  return encoded.length > ACTIVITY_PAYLOAD_LIMIT ? `${encoded.slice(0, ACTIVITY_PAYLOAD_LIMIT)}…` : encoded;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function flowRowId(row: unknown): string {
  return stringField(asRecord(row).id);
}

function sameDailyAddress(row: unknown, flow: { config: { report_to: { app_id: string; session_id: string; request_id: string } } }): boolean {
  const target = asRecord(asRecord(asRecord(row).config).report_to);
  const address = flow.config.report_to;
  return target.app_id === address.app_id
    && target.session_id === address.session_id
    && target.request_id === address.request_id;
}

function integerList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is number => typeof item === "number" && Number.isInteger(item))
    .sort((left, right) => left - right);
}

function sameDailyShape(
  row: unknown,
  flow: ReturnType<typeof import("./daily").dailyFlow>,
  executor: boolean,
): boolean {
  const config = asRecord(asRecord(row).config);
  const trigger = asRecord(config.trigger);
  const handler = asRecord(config.handler);
  const wanted = flow.config.trigger as typeof flow.config.trigger & { weekdays?: unknown; monthdays?: unknown };
  return config.enabled === true
    && asRecord(config.report_to).app_id === flow.config.report_to.app_id
    && trigger.kind === wanted.kind
    && trigger.interval_ms === wanted.interval_ms
    && trigger.at_minute === wanted.at_minute
    && trigger.timezone === wanted.timezone
    && integerList(trigger.weekdays).join(",") === integerList(wanted.weekdays).join(",")
    && integerList(trigger.monthdays).join(",") === integerList(wanted.monthdays).join(",")
    && handler.task === flow.config.handler.task
    && (!executor || handler.executor_type === flow.config.handler.executor_type);
}

function sameClockTask(row: unknown, flow: ReturnType<typeof import("./daily").dailyFlow>): boolean {
  const config = asRecord(asRecord(row).config);
  const trigger = asRecord(config.trigger);
  const handler = asRecord(config.handler);
  return config.enabled === true
    && asRecord(config.report_to).app_id === flow.config.report_to.app_id
    && trigger.at_minute === flow.config.trigger.at_minute
    && trigger.timezone === flow.config.trigger.timezone
    && handler.task === flow.config.handler.task;
}

function differentDailyPeriod(row: unknown, flow: ReturnType<typeof import("./daily").dailyFlow>): boolean {
  return !sameDailyAddress(row, flow) && sameClockTask(row, flow) && !sameDailyShape(row, flow, false);
}

function scheduleOf(row: unknown): string {
  return describeSchedule(asRecord(asRecord(asRecord(row).config).trigger));
}

function sameDailyReceipt(row: unknown, flow: ReturnType<typeof import("./daily").dailyFlow>): boolean {
  return sameDailyAddress(row, flow) && sameDailyShape(row, flow, true);
}

/** Same clock, topic and app, addressed somewhere else. A paused or deleted row does not match. */
function similarDailyTask(row: unknown, flow: ReturnType<typeof import("./daily").dailyFlow>): boolean {
  return !sameDailyAddress(row, flow) && sameDailyShape(row, flow, false);
}
