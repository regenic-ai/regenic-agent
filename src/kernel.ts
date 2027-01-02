import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { ExecutorChoice } from "./capabilities";
import { currentKernelSignal } from "./kernel-signal";

/**
 * The only module that knows the kernel's HTTP paths.
 * Everything else talks to KernelPort.
 */

import type {
  AnswerInput,
  AnswerReceipt,
  InputReceipt,
  KernelPort,
  ReplyRequest,
  RunItemView,
  RunQuestion,
  RunSnapshot,
  ScheduleDelivery,
  ScheduleToolReceipt,
  StartRunInput,
  SteerInput,
  WorkspaceView,
  WorktreeDiff,
  ThreadActivityFact,
  ThreadActivityPage,
  ThreadSourceMessage,
  ThreadStatusFact,
} from "./kernel-port";
import { KernelRequestError, threadIdOf } from "./kernel-port";
export * from "./kernel-port";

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
    listFlows: async () => {
      const body = await call(request, origin, options.personalKey, "GET", "/v1/me/flows");
      if (!Array.isArray(body)) throw new Error("无法读取定时任务");
      return body.flatMap((row) => {
        const record = asRecord(row);
        const id = stringField(record.id);
        if (!id) return [];
        return [{
          id,
          name: stringField(record.name),
          config: asRecord(record.config),
          ...(stringField(record.next_run_at) ? { next_run_at: stringField(record.next_run_at) } : {}),
        }];
      });
    },
    updateFlow: async (id, config) => {
      const saved = asRecord(await call(request, origin, options.personalKey, "POST", `/v1/me/flows/${encodeURIComponent(id)}`, { config }));
      const next = stringField(saved.next_run_at);
      return { enabled: asRecord(saved.config).enabled === true, ...(next ? { next_run_at: next } : {}) };
    },
    tryFlow: async (id) => {
      const body = asRecord(await call(request, origin, options.personalKey, "POST", `/v1/me/flows/${encodeURIComponent(id)}/try`, {}));
      const runId = stringField(asRecord(body.run).id) || stringField(body.id);
      return runId ? { run_id: runId } : {};
    },
    flowActivity: async (id) => {
      const body = asRecord(await call(request, origin, options.personalKey, "GET", `/v1/me/flows/${encodeURIComponent(id)}/activity`));
      const rows = Array.isArray(body.recent_runs) ? body.recent_runs : [];
      return rows.flatMap((row) => {
        const record = asRecord(row);
        const started = stringField(record.started_at) || stringField(record.at);
        if (!started) return [];
        return [{
          status: stringField(record.status) || "unknown",
          started_at: started,
          ...(stringField(record.summary) ? { summary: stringField(record.summary) } : {}),
          ...(stringField(record.trigger_kind) ? { trigger_kind: stringField(record.trigger_kind) } : {}),
        }];
      });
    },
    listExecutors: async () => {
      const body = await call(request, origin, options.personalKey, "GET", "/v1/me/executors");
      const rows = Array.isArray(body) ? body : [];
      const choices = rows.flatMap((row) => {
        const choice = choiceFrom(row);
        return choice ? [choice] : [];
      });
      try {
        const directory = asRecord(await call(request, origin, options.personalKey, "GET", "/v1/me/agent-pools"));
        const pools = Array.isArray(directory.pools) ? directory.pools.map(asRecord) : [];
        const logical = pools.flatMap(pool => {
          const source = stringField(pool.source);
          const target = stringField(pool.source_target);
          if (!source || !target || pools.filter(item => stringField(item.source) === source).length !== 1) return [];
          const members = Array.isArray(pool.members) ? pool.members.map(asRecord) : [];
          const selected = members.map(member => choices.find(choice => choice.id === stringField(member.executor_id))).filter((choice): choice is ExecutorChoice => Boolean(choice));
          const all = (key: "continue" | "steer" | "cancel" | "prompts" | "client_tools" | "worktree") =>
            selected.length > 0 && selected.length === members.length && selected.every(choice => choice[key] === true);
          return [{ id: target, label: source, interactive: true, continue: all("continue"),
            steer: all("steer"), cancel: all("cancel"), prompts: all("prompts"),
            client_tools: all("client_tools"), worktree: all("worktree") }];
        });
        return [...logical, ...choices];
      } catch { return choices; }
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
    listThreadActivities: async (threadId, after, history) => {
      const params = new URLSearchParams({ thread_id: threadId });
      if (after?.at && after.id) {
        params.set("since", after.at);
        params.set("since_id", after.id);
      }
      if (history) params.set("history", "1");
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
        ...(input.executorId.startsWith("agent-source:")
          ? { agent_source: input.executorId.slice("agent-source:".length) }
          : { executor_id: input.executorId }),
        mode: "interactive",
        task: input.task,
        deliver: { kind: "none" },
        client_request_id: input.clientRequestId,
        ...(input.context ? { context: input.context } : {}),
        ...(input.clientTools ? { client_tools: input.clientTools } : {}),
        ...(input.continue ? { continue: true } : {}),
        ...(input.workspace ? { workspace: input.workspace } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
      });
      return snapshotFrom(body);
    },
    scheduleTools: async () => {
      try {
        const body = asRecord(await call(request, origin, options.personalKey, "GET", "/v1/me/schedule-tools"));
        return body.capability === "schedule_tools_v1";
      } catch {
        return false;
      }
    },
    inboxHistory: async () => {
      try {
        const body = asRecord(await call(request, origin, options.personalKey, "GET", "/v1/me/inbox-history"));
        return body.capability === "inbox_history_v1";
      } catch {
        return false;
      }
    },
    clientTools: async () => {
      try {
        const body = asRecord(await call(request, origin, options.personalKey, "GET", "/v1/me/client-tools"));
        return body.capability === "client_tools_v1";
      } catch {
        return false;
      }
    },
    listClientCalls: async () => {
      const body = asRecord(await call(request, origin, options.personalKey, "GET", "/v1/me/client-calls"));
      if (!Array.isArray(body.calls)) {
        throw new KernelRequestError(502, "invalid_response", "client calls are unreadable");
      }
      return body.calls.flatMap((item) => {
        const call = pendingCallFrom(item);
        return call ? [call] : [];
      });
    },
    listScheduleOperations: async (runId) => {
      const body = await call(
        request,
        origin,
        options.personalKey,
        "GET",
        `/v1/me/schedule-operations?run_id=${encodeURIComponent(runId)}`,
      );
      return Array.isArray(body) ? body as ScheduleToolReceipt[] : [];
    },
    getScheduleOperation: async (operationId) => {
      try {
        return asRecord(await call(
          request,
          origin,
          options.personalKey,
          "GET",
          `/v1/me/schedule-operations/${encodeURIComponent(operationId)}`,
        )) as unknown as ScheduleToolReceipt;
      } catch {
        return null;
      }
    },
    resolveScheduleProposal: async (proposalId, input) => {
      return asRecord(await call(
        request,
        origin,
        options.personalKey,
        "POST",
        `/v1/me/schedule-proposals/${encodeURIComponent(proposalId)}`,
        input,
      )) as unknown as ScheduleToolReceipt;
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
    getWorkspace: async () => workspaceRootFrom(await call(
      request, origin, options.personalKey, "GET", "/v1/me/workspace",
    )),
    putWorkspace: async (input) => workspaceRootFrom(await call(
      request, origin, options.personalKey, "PUT", "/v1/me/workspace", input,
    )),
    worktreeDiff: async (name, cursor) => {
      const query = cursor && cursor > 0 ? `?cursor=${cursor}` : "";
      return diffFrom(await call(
        request,
        origin,
        options.personalKey,
        "GET",
        `/v1/me/worktrees/${encodeURIComponent(name)}/diff${query}`,
      ));
    },
    mergeWorktree: async (name, input) => {
      const body = asRecord(await call(
        request,
        origin,
        options.personalKey,
        "POST",
        `/v1/me/worktrees/${encodeURIComponent(name)}/merge`,
        input,
      ));
      return { merged: true as const, head: stringField(body.head) };
    },
    abandonWorktree: async (name, input) => {
      await call(
        request,
        origin,
        options.personalKey,
        "POST",
        `/v1/me/worktrees/${encodeURIComponent(name)}/abandon`,
        input,
      );
      return { abandoned: true as const };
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
        input.callId
          ? {
            call_id: input.callId,
            client_request_id: input.clientRequestId,
            ...(input.error ? { error: input.error } : { result: input.result ?? null }),
            ...(input.quiet ? { quiet: true } : {}),
          }
          : {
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
    listAddresses: async () => {
      const body = asRecord(await call(request, origin, options.personalKey, "GET", "/v1/me/addresses"));
      const addresses = readDirectory(body.addresses);
      if (!addresses) throw new KernelRequestError(502, "invalid_directory", "可写地址目录无效");
      return addresses;
    },
    sendAddressMessage: async (input) => addressReceipt(await call(
      request,
      origin,
      options.personalKey,
      "POST",
      "/v1/me/addresses/messages",
      {
        address_id: input.addressId,
        client_request_id: input.clientRequestId,
        body: input.body,
        ...(input.payload === undefined ? {} : { payload: input.payload }),
      },
    )),
    getAddressReceipt: async (clientRequestId) => addressReceipt(await call(
      request,
      origin,
      options.personalKey,
      "GET",
      `/v1/me/addresses/messages/${encodeURIComponent(clientRequestId)}`,
    )),
  };
}

function readDirectory(value: unknown): Array<{
  id: string;
  label: string;
  accepts: { text: boolean; attachments: boolean; structured: unknown };
}> | null {
  if (!Array.isArray(value)) return null;
  const rows = [];
  for (const row of value) {
    const item = asRecord(row);
    if (typeof item.id !== "string" || !item.id.trim() || typeof item.label !== "string" || !item.label.trim()) return null;
    const accepts = asRecord(item.accepts);
    rows.push({
      id: item.id.trim(),
      label: item.label.trim(),
      accepts: {
        text: accepts.text !== false,
        attachments: accepts.attachments === true,
        structured: accepts.structured ?? null,
      },
    });
  }
  return rows;
}

function addressReceipt(value: unknown): {
  client_request_id: string;
  address_id: string;
  status: "accepted" | "rejected" | "checking" | "missing";
  code?: string;
  external_id?: string;
} {
  const record = asRecord(value);
  const status = record.status;
  if (status !== "accepted" && status !== "rejected" && status !== "checking" && status !== "missing") {
    throw new KernelRequestError(502, "invalid_receipt", "地址回执无效");
  }
  return {
    client_request_id: typeof record.client_request_id === "string" ? record.client_request_id : "",
    address_id: typeof record.address_id === "string" ? record.address_id : "",
    status,
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.external_id === "string" ? { external_id: record.external_id } : {}),
  };
}

async function call(
  request: typeof fetch,
  origin: string,
  personalKey: string,
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  payload?: unknown,
): Promise<unknown> {
  const signal = currentKernelSignal();
  const response = await request(`${origin}${path}`, {
    method,
    headers: {
      accept: "application/json",
      "x-regenic-personal-key": personalKey,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    ...(signal ? { signal } : {}),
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
      error.details && typeof error.details === "object" && !Array.isArray(error.details)
        ? error.details as Record<string, unknown>
        : undefined,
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
    ...(stringField(record.agent_source) ? { agent_source: stringField(record.agent_source) } : {}),
    ...(stringField(record.installation_id) ? { installation_id: stringField(record.installation_id) } : {}),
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
    pending_calls: Array.isArray(record.pending_calls)
      ? record.pending_calls.flatMap((item) => {
          const call = pendingCallFrom(item);
          return call ? [call] : [];
        })
      : [],
    ...(workspaceFrom(record.workspace) ? { workspace: workspaceFrom(record.workspace) } : {}),
  };
}

function workspaceFrom(value: unknown): RunSnapshot["workspace"] {
  const record = asRecord(value);
  const path = stringField(record.path);
  const branch = stringField(record.branch);
  const base = stringField(record.base);
  const head = stringField(record.head);
  if (!path || !branch || !base || !head) return undefined;
  const target = stringField(record.target);
  return { path, branch, base, head, ...(target ? { target } : {}) };
}

function workspaceRootFrom(value: unknown): WorkspaceView {
  const record = asRecord(value);
  const root = stringField(record.root);
  return { root: root || null, ready: record.ready === true };
}

function diffFrom(value: unknown): WorktreeDiff {
  const record = asRecord(value);
  return {
    name: stringField(record.name),
    base: stringField(record.base),
    head: stringField(record.head),
    files: Array.isArray(record.files)
      ? record.files.flatMap((item) => {
          const file = asRecord(item);
          const path = stringField(file.path);
          const status = stringField(file.status);
          return path ? [{ path, status: status || "M" }] : [];
        })
      : [],
    diff: typeof record.diff === "string" ? record.diff : "",
    cursor: typeof record.cursor === "number" ? record.cursor : 0,
    next_cursor: typeof record.next_cursor === "number" ? record.next_cursor : null,
  };
}

function pendingCallFrom(value: unknown): import("./client-tools").PendingCall | null {
  const record = asRecord(value);
  const callId = stringField(record.call_id);
  const name = stringField(record.name);
  if (!callId || !name) return null;
  const args = record.arguments && typeof record.arguments === "object" && !Array.isArray(record.arguments)
    ? record.arguments as Record<string, unknown>
    : {};
  const destination = stringField(record.destination_id);
  return {
    call_id: callId,
    run_id: stringField(record.run_id),
    name,
    arguments: args,
    created_at: stringField(record.created_at),
    ...(destination ? { destination_id: destination } : {}),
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
    const notes = optionNotes(question.options);
    const emphasized = emphasizedOption(question.options);
    const detail = stringField(question.detail);
    return [{
      id,
      prompt,
      options,
      multi: question.multi_select === true,
      custom: question.allow_custom === true || options.length === 0,
      ...(readOnly ? { read_only: true } : {}),
      ...(detail ? { detail } : {}),
      ...(notes ? { option_notes: notes } : {}),
      ...(emphasized ? { emphasized } : {}),
      ...(question.allow_skip === true ? { skip: true } : {}),
    }];
  }) : [];
  if (!questionId || items.length === 0) return null;
  const title = stringField(prompt.title);
  const detail = stringField(prompt.detail);
  const presentation = prompt.presentation;
  return {
    question_id: questionId,
    prompt: items.map((item) => item.prompt).filter((item) => item).join("\n"),
    options: items.flatMap((item) => item.options),
    items,
    ...(title ? { title } : {}),
    ...(detail ? { detail } : {}),
    ...(presentation === "choice" || presentation === "approval" || presentation === "plan_review" ? { presentation } : {}),
  };
}

function optionNotes(value: unknown): Record<string, string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const notes: Record<string, string> = {};
  for (const item of value) {
    const label = stringField(asRecord(item).label);
    const description = stringField(asRecord(item).description);
    if (label && description) notes[label] = description;
  }
  return Object.keys(notes).length > 0 ? notes : undefined;
}

function emphasizedOption(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const item of value) {
    if (asRecord(item).emphasized === true) return stringField(asRecord(item).label) || undefined;
  }
  return undefined;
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
    client_tools: capabilities.client_tools === true,
    worktree: capabilities.worktree === true,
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
  const statuses: ThreadStatusFact[] = [];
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
    if (record.record_class === "status") {
      const turn = asRecord(record.turn).state ? asRecord(record.turn) : asRecord(asRecord(record.surface).turn);
      const state = turn.state === "open" || turn.state === "ended" ? turn.state : undefined;
      const nativeType = stringField(record.native_type) || stringField(asRecord(record.surface).native_type);
      const activity = stringField(record.activity) || stringField(asRecord(record.surface).activity);
      statuses.push({
        id,
        ...(occurred ? { occurred_at: occurred } : {}),
        ...(requestId ? { request_id: requestId } : {}),
        ...(nativeType ? { native_type: nativeType } : {}),
        ...(activity ? { activity } : {}),
        ...(state
          ? { turn_state: state }
          : nativeType === "turn/end"
            ? { turn_state: "ended" as const }
            : activity === "working" || nativeType === "turn/start"
              ? { turn_state: "open" as const }
              : {}),
        ...(typeof turn.ok === "boolean" ? { turn_ok: turn.ok } : {}),
      });
      continue;
    }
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
      const sourceId = stringField(event.external_id);
      facts.push({
        id,
        ...fact,
        ...(payload ? { payload } : {}),
        ...(sourcePart !== undefined ? { source_part: sourcePart } : {}),
        ...(requestId ? { request_id: requestId } : {}),
        ...(occurred ? { occurred_at: occurred } : {}),
        ...(sourceId ? { source_id: sourceId } : {}),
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
  return { facts, messages, statuses, ...(cursor ? { cursor } : {}) };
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

