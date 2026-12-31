import { GroupError } from "./orchestration";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AgentError, type PersonalAgent } from "./agent";
import { KernelRequestError } from "./kernel";
import { AgentLifecycle } from "./lifecycle";
import { agentPageHtml } from "./page";
import type { QuestionAnswer } from "./questions";

export function startAgentServer(options: {
  pageSecret: string;
  port?: number;
  pollMs?: number;
} & ({ agent: PersonalAgent } | { lifecycle: AgentLifecycle })): Promise<{ url: string; close: () => Promise<void> }> {
  const lifecycle = "lifecycle" in options
    ? options.lifecycle
    : AgentLifecycle.ready(options.agent, { pollMs: options.pollMs });
  const server = createServer((request, response) => {
    void handle(lifecycle, options.pageSecret, request, response);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done, fail) => {
          lifecycle.stopPolling();
          server.close((error) => error ? fail(error) : done());
        }),
      });
    });
  });
}

async function handle(
  lifecycle: AgentLifecycle,
  pageSecret: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.headers["x-regenic-page-secret"] !== pageSecret) {
    send(response, 401, { error: { code: "unauthorized", message: "Page secret is required" } });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      send(response, 200, { ok: true, phase: lifecycle.phase });
      return;
    }
    if (request.method === "GET" && url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(agentPageHtml());
      return;
    }
    const agent = lifecycle.agent;
    if (!agent) {
      response.setHeader("retry-after", "1");
      send(response, 503, {
        phase: lifecycle.phase,
        error: lifecycle.phase === "failed"
          ? { code: "start_failed", message: "助手启动失败，正在重试…" }
          : { code: "starting", message: "助手正在启动…" },
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/state") {
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/task-groups/diagnostics") {
      send(response, 200, agent.diagnostics());
      return;
    }
    const body = request.method === "POST" ? await readJson(request) : {};
    if (request.method === "POST" && url.pathname === "/api/task-groups") {
      const group_id=await agent.createGroup(body);
      send(response, 201, {group_id,...agent.groupDetail(group_id)});
      return;
    }
    const impact=url.pathname.match(/^\/api\/task-groups\/([a-f0-9-]+)\/impact(?:\/([a-f0-9-]+))?$/);
    if(impact && request.method==="POST" && !impact[2]){
      send(response,202,await agent.reviewImpact(impact[1],body));return;
    }
    if(impact && request.method==="GET" && impact[2]){
      send(response,200,agent.readImpact(impact[1],impact[2]));return;
    }
    const diff=url.pathname.match(/^\/api\/task-groups\/([a-f0-9-]+)\/steps\/(step[1-4]|__summary)\/diff$/);
    if(request.method==="GET" && diff){
      const cursor=Number(url.searchParams.get("cursor")||"0");
      send(response,200,await agent.groupDiff(diff[1],diff[2],Number.isSafeInteger(cursor)&&cursor>0?cursor:undefined));
      return;
    }
    const detail=url.pathname.match(/^\/api\/task-groups\/([a-f0-9-]+)$/);
    if(request.method==="GET" && detail){
      send(response,200,agent.groupDetail(detail[1]));
      return;
    }
    const group = url.pathname.match(/^\/api\/task-groups\/([a-f0-9-]+)(?:\/steps\/(step[1-4]|__summary))?\/actions$/);
    if (request.method === "POST" && group) {
      const step=group[2];
      if(step && (!["retry","reroute","steer","exclude","stop"].includes(String(body.action)) ||
        (body.step_key!==undefined && body.step_key!==step)))throw new GroupError("步骤与操作不匹配");
      const action=step && body.action==="stop"?"stop_step":body.action;
      try {
        await agent.submitGroupAction(group[1],step?{...body,step_key:step,action}:body);
        send(response,202,{accepted:true,...agent.groupDetail(group[1],body.client_request_id)});
      } catch(error) {
        if(!(error instanceof GroupError) || error.status!==409)throw error;
        send(response,409,{error:{code:"group_error",message:error.message},...agent.groupDetail(group[1])});
      }
      return;
    }
    const card = url.pathname.match(/^\/api\/cards\/([^/]+)\/(answer|confirm|cancel|dismiss|continue|release|leave)$/);
    if (request.method === "POST" && url.pathname === "/api/messages") {
      await agent.acceptMessages(messageList(body), stringField(body.conversation_id) || undefined, stringField(body.executor_id) || undefined);
      send(response, 201, agent.snapshot());
      return;
    }
    const conversation = url.pathname.match(/^\/api\/conversations\/([^/]+)\/(activate|rename|archive)$/);
    if (request.method === "POST" && conversation) {
      const id = decodeURIComponent(conversation[1] ?? "");
      if (conversation[2] === "activate") await agent.activateConversation(id);
      else if (conversation[2] === "rename") await agent.renameConversation(id, stringField(body.title));
      else await agent.archiveConversation(id);
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "answer") {
      await agent.answer(decodeURIComponent(card[1] ?? ""), answersOf(body.answers));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "confirm") {
      await agent.confirmSend(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "cancel") {
      await agent.cancelSend(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "dismiss") {
      await agent.dismissStarter(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "continue") {
      await agent.continueTruncated(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "release") {
      await agent.releaseUnresolved(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "leave") {
      await agent.leaveUnresolved(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/workspace") {
      await agent.saveWorkspace(stringField(body.root));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/executor") {
      await agent.switchExecutor(
        stringField(body.executor_id),
        stringField(body.conversation_id) || undefined,
      );
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/memory") {
      await agent.saveMemory(memoryDraft(body));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/memory/manage") {
      await agent.manageMemory(body);
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/memory/preview") {
      send(response, 200, { preview: agent.promptPreview(memoryDraft(body)) });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/memory/forget") {
      await agent.forgetMemory(stringField(body.id));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/schedules") {
      await agent.listSchedules();
      send(response, 200, agent.snapshot());
      return;
    }
    const schedule = url.pathname.match(/^\/api\/schedules\/([^/]+)\/(try|enabled|history)$/);
    if (request.method === "POST" && schedule?.[1] && schedule[2] === "try") {
      await agent.trySchedule(decodeURIComponent(schedule[1]));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && schedule?.[1] && schedule[2] === "enabled") {
      await agent.setScheduleEnabled(decodeURIComponent(schedule[1]), body.enabled === true);
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && schedule?.[1] && schedule[2] === "history") {
      await agent.showScheduleHistory(decodeURIComponent(schedule[1]));
      send(response, 200, agent.snapshot());
      return;
    }
    const queued = url.pathname.match(/^\/api\/messages\/([^/]+)\/(retarget|cancel|retry|check)$/);
    if (request.method === "POST" && queued?.[2] === "retarget") {
      await agent.retargetQueued(decodeURIComponent(queued[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && queued?.[2] === "cancel") {
      await agent.cancelQueued(decodeURIComponent(queued[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && queued?.[2] === "retry") {
      await agent.retryQueued(decodeURIComponent(queued[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && queued?.[2] === "check") {
      await agent.checkQueued(decodeURIComponent(queued[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    const turn = url.pathname.match(/^\/api\/turns\/([^/]+)\/stop$/);
    if (request.method === "POST" && turn?.[1]) {
      await agent.stopTurn(decodeURIComponent(turn[1]));
      send(response, 200, agent.snapshot());
      return;
    }
    const task = url.pathname.match(/^\/api\/tasks\/([^/]+)\/stop$/);
    if (request.method === "POST" && task?.[1]) {
      await agent.stopTask(decodeURIComponent(task[1]));
      send(response, 200, agent.snapshot());
      return;
    }
    send(response, 404, { error: { code: "not_found", message: "Not found" } });
  } catch (error) {
    if (error instanceof GroupError) {
      send(response, error.status, {error:{code:"group_error",message:error.message}});
      return;
    }
    if (error instanceof AgentError) {
      send(response, 400, { error: { code: "invalid", message: error.message } });
      return;
    }
    if (error instanceof KernelRequestError) {
      send(response, error.httpStatus >= 500 ? 502 : error.httpStatus, {
        error: { code: error.code, message: error.message },
      });
      return;
    }
    send(response, 500, { error: { code: "internal", message: "Agent request failed" } });
  }
}

function answersOf(value: unknown): QuestionAnswer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const id = stringField(record.id);
    if (!id) return [];
    const selected = Array.isArray(record.selected)
      ? record.selected.filter((label): label is string => typeof label === "string" && label.trim().length > 0)
      : [];
    const custom = stringField(record.custom);
    return [{ id, selected, ...(custom ? { custom } : {}) }];
  });
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function memoryDraft(body: Record<string, unknown>): Partial<Record<"role" | "about" | "rules" | "log", string>> {
  return Object.fromEntries(["role", "about", "rules", "log"]
    .filter((key) => typeof body[key] === "string")
    .map((key) => [key, body[key] as string]));
}

function messageList(body: Record<string, unknown>): Array<{ text: string; clientId: string; scheduleRef?: string }> {
  if (Array.isArray(body.messages)) {
    return body.messages.flatMap((item) => {
      const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
      const scheduleRef = stringField(record.schedule_ref);
      return [{
        text: stringField(record.text),
        clientId: stringField(record.client_id),
        ...(scheduleRef ? { scheduleRef } : {}),
      }];
    });
  }
  const scheduleRef = stringField(body.schedule_ref);
  return [{
    text: stringField(body.text),
    clientId: stringField(body.client_id),
    ...(scheduleRef ? { scheduleRef } : {}),
  }];
}

function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) {
        resolve({});
        return;
      }
      try {
        const body = JSON.parse(text) as unknown;
        resolve(body && typeof body === "object" && !Array.isArray(body)
          ? body as Record<string, unknown>
          : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
