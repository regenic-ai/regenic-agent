import { randomUUID } from "node:crypto";
import { addressLabel, needsConfirm, outboundRoute, payloadProblem, usesFlow } from "./flow";
import type { Inbox, MessageLog } from "./message-log";
import type { AnswerPort, OutboxPort, WritableAddress } from "./ports";
import { GroupError } from "./service";

export type Receipt = { status: "sent" } | { status: "failed"; reason: string } | { status: "checking" };

/** The only sender. Conversation delivery uses the answer port; other addresses wait for the core outbox. */
export interface Delivery {
  send(message: { id: string; address: string; body: string }): Receipt;
  receipt(id: string): Receipt | null;
}

export interface OutboundView {
  id: string;
  address: string;
  label: string;
  body: string;
  state: string;
  reason: string | null;
  payload_error: string | null;
  payload: unknown;
}

interface OutboundPayload {
  reason?: string;
  approved_by?: string;
  data?: unknown;
  external_id?: string;
  label?: string;
  accepts?: { text: boolean; attachments: boolean; structured: unknown };
}

/**
 * Propose writes a draft. Policy, user approval, delivery, and receipt checks
 * are the only steps that may move that draft. Workers and the coordinator
 * never call send.
 */
export class Publisher {
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly log: MessageLog,
    private readonly inbox: Inbox,
    private readonly answers: AnswerPort,
    private readonly delivery: Delivery,
    private readonly flow: (groupId: string) => boolean,
    private readonly origin: (groupId: string) => string | null,
    private readonly delivered: (id: string) => boolean,
    private readonly outbox: OutboxPort | null = null,
    private readonly directory: () => WritableAddress[] = () => [],
    private readonly confirm: (flowId: string, address: string, origin: string) => boolean = (_flowId, address, origin) =>
      needsConfirm(address, origin),
  ) {}

  propose(input: {
    flowId: string;
    from: string;
    address?: string;
    body: string;
    payload?: unknown;
    dedupe: string;
    taskId?: string | null;
    callId?: string | null;
    id?: string;
    listed?: boolean;
  }): { id: string; state: string } {
    if (!this.flow(input.flowId)) throw new GroupError("这组协作仍按旧方式运行");
    const origin = this.origin(input.flowId);
    if (!origin) throw new GroupError("找不到发起对话");
    const address = input.address?.trim() || "conversation:" + origin;
    const route = outboundRoute(address);
    if (!route) throw new GroupError("只能发到对话或外部地址");
    const known = route === "thread" ? this.knownAddress(address) : null;
    if (route === "thread" && input.listed !== false && !known) throw new GroupError("这个地址现在不能发送");
    const body = input.body.trim();
    if (!body || body.length > 20000) throw new GroupError("正文需要 1–20000 字");
    this.inbox.accept({
      id: input.id ?? randomUUID(),
      flowId: input.flowId,
      from: input.from,
      to: address,
      kind: "outbound",
      body,
      payload: {
        ...(input.payload === undefined ? {} : { data: input.payload }),
        ...(route === "thread"
          ? {
              ...(known ? { label: known.label } : {}),
              accepts: known?.accepts ?? { text: true, attachments: false, structured: null },
            }
          : {}),
      },
      state: "draft",
      dedupe: input.dedupe,
      taskId: input.taskId ?? null,
      callId: input.callId ?? null,
    });
    const row = this.log.byDedupe(input.flowId, input.dedupe);
    if (!row) throw new GroupError("出站消息没有记下");
    if (row.state === "draft") this.release(row.id, origin);
    const next = this.log.get(row.id)!;
    return { id: next.id, state: next.state };
  }

  /** Final answers use the same path. A later body replaces the sent text and keeps the receipt. */
  deliverFinal(flowId: string, id: string, conversationId: string, body: string, address?: string): void {
    if (!this.flow(flowId)) {
      this.answers.publish(id, conversationId, body);
      return;
    }
    const current = this.latestFinal(flowId, id);
    if (!current) {
      this.propose({
        flowId,
        id,
        from: "coordinator",
        address: address || "conversation:" + conversationId,
        body,
        dedupe: "outbound:" + id,
        listed: false,
      });
      return;
    }
    if (current.state === "sent") {
      if (current.body === body) return;
      if (outboundRoute(current.recipient) === "conversation") {
        this.answers.publish(current.id, conversationId, body);
        this.log.revise(current.id, { body, state: "sent" });
        return;
      }
      this.propose({
        flowId,
        from: "coordinator",
        address: current.recipient,
        body,
        dedupe: "outbound:" + id + ":r" + current.revision,
        listed: false,
      });
      return;
    }
    if (current.state === "rejected" || current.state === "failed") return;
    if ((current.state === "draft" || current.state === "awaiting") && current.body !== body) {
      if (current.state === "awaiting") this.log.revise(current.id, { state: "draft", body });
      else this.log.revise(current.id, { body });
      const origin = this.origin(flowId);
      if (origin) this.release(current.id, origin);
    }
  }

  reviseFinal(flowId: string, id: string, body: string): void {
    if (!this.flow(flowId)) {
      this.answers.revise(id, body);
      return;
    }
    const current = this.latestFinal(flowId, id) ?? this.log.get(id);
    if (!current) {
      this.answers.revise(id, body);
      return;
    }
    if (outboundRoute(current.recipient) === "conversation") {
      this.answers.revise(current.id, body);
      if (current.state === "sent" && current.body !== body) this.log.revise(current.id, { body, state: "sent" });
      return;
    }
    if (current.state === "sent" && current.body !== body) {
      this.propose({
        flowId,
        from: "coordinator",
        address: current.recipient,
        body,
        dedupe: "outbound:" + id + ":r" + current.revision,
        listed: false,
      });
      return;
    }
    if ((current.state === "draft" || current.state === "awaiting") && current.body !== body) {
      if (current.state === "awaiting") this.log.revise(current.id, { state: "draft", body });
      else this.log.revise(current.id, { body });
      const origin = this.origin(flowId);
      if (origin) this.release(current.id, origin);
    }
  }

  /** After a rejected or abandoned final delivery, send a new message to a newly chosen address. */
  redeliver(flowId: string, id: string, conversationId: string, body: string, address: string): void {
    const current = this.latestFinal(flowId, id);
    if (!current || current.state !== "rejected") throw new GroupError("当前交付还不能改投", 409);
    this.propose({
      flowId,
      from: "coordinator",
      address,
      body,
      dedupe: "outbound:" + id + ":r" + ((current?.revision ?? 0) + 1),
      listed: false,
    });
  }

  finalState(flowId: string, id: string): string | null {
    return this.latestFinal(flowId, id)?.state ?? null;
  }

  approve(flowId: string, ids: string[] | "all"): void {
    for (const row of this.targets(flowId, ids, "awaiting")) this.send(row.id, "user");
  }

  reject(flowId: string, ids: string[] | "all"): void {
    for (const row of this.targets(flowId, ids, "awaiting")) this.log.revise(row.id, { state: "rejected" });
  }

  edit(flowId: string, id: string, body: string): void {
    const row = this.require(flowId, id);
    if (row.state !== "awaiting") throw new GroupError("这条消息已经不能改", 409);
    const text = body.trim();
    if (!text || text.length > 20000) throw new GroupError("正文需要 1–20000 字");
    this.log.revise(id, { state: "draft", body: text });
    this.log.revise(id, { state: "awaiting" });
  }

  retry(flowId: string, id: string): void {
    const row = this.require(flowId, id);
    if (row.state !== "failed") throw new GroupError("只有发送失败的消息可以重试", 409);
    this.send(id, "user");
  }

  abandon(flowId: string, id: string): void {
    const row = this.require(flowId, id);
    if (row.state !== "failed") throw new GroupError("只有发送失败的消息可以放弃", 409);
    this.log.revise(id, { state: "rejected" });
  }

  /** Drafts left by a crash, and receipts that were still unknown, continue with the same id. */
  recover(): void {
    for (const row of this.log.outbound(["draft", "sending", "checking"])) {
      if (!this.flow(row.flow_id)) continue;
      const origin = this.origin(row.flow_id);
      if (!origin) continue;
      if (row.state === "draft") this.release(row.id, origin);
      else if (outboundRoute(row.recipient) !== "thread") this.reconcile(row.id);
    }
  }

  /** External sends run after the group transaction commits. */
  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.flushOnce().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  pending(flowId: string, originConversation: string): OutboundView[] {
    return this.log.list(flowId).flatMap((row) => {
      if (row.kind !== "outbound" || !["awaiting", "failed", "checking"].includes(row.state)) return [];
      const payload = this.payload(row.payload_json);
      return [{
        id: row.id,
        address: row.recipient,
        label: addressLabel(row.recipient, originConversation, this.directory(), payload.label),
        body: row.body,
        state: row.state,
        reason: payload.reason ?? null,
        payload_error: this.problem(row, payload.data),
        payload: payload.data ?? null,
      }];
    });
  }

  sent(id: string): boolean {
    return this.log.get(id)?.state === "sent";
  }

  blocked(flowId: string, id: string): boolean {
    return this.finalState(flowId, id) === "rejected";
  }

  finalBody(flowId: string, id: string): string | null {
    return this.latestFinal(flowId, id)?.body ?? null;
  }

  private async flushOnce(): Promise<void> {
    for (const row of this.log.outbound(["sending", "checking"])) {
      if (!this.flow(row.flow_id) || outboundRoute(row.recipient) !== "thread") continue;
      await this.deliverThread(row.id);
    }
  }

  private release(id: string, origin: string): void {
    const row = this.log.get(id);
    if (!row || row.state !== "draft") return;
    if (this.confirm(row.flow_id, row.recipient, origin)) this.log.revise(id, { state: "awaiting" });
    else this.send(id);
  }

  private send(id: string, approvedBy?: string): void {
    const row = this.log.get(id);
    if (!row || row.kind !== "outbound") return;
    if (row.state === "sent" || row.state === "rejected") return;
    if (row.state === "awaiting" && approvedBy !== "user") throw new GroupError("需要你确认后才能发送", 403);
    const payload = this.payload(row.payload_json);
    const problem = this.problem(row, payload.data);
    if (problem) throw new GroupError(problem);
    if (row.state !== "sending") {
      this.log.revise(id, {
        state: "sending",
        payload: approvedBy ? { ...payload, approved_by: approvedBy } : payload,
      });
    }
    if (outboundRoute(row.recipient) === "thread") return;
    const receipt = this.delivery.send({ id: row.id, address: row.recipient, body: this.log.get(id)!.body });
    this.apply(id, receipt);
  }

  private reconcile(id: string): void {
    const row = this.log.get(id);
    if (!row) return;
    const receipt = this.delivery.receipt(id);
    if (!receipt || receipt.status === "checking") {
      if (row.state === "sending") this.log.revise(id, { state: "checking" });
      if (!receipt) this.send(id);
      return;
    }
    if (row.state === "sending" && receipt.status === "sent") this.log.revise(id, { state: "checking" });
    this.apply(id, receipt);
  }

  private async deliverThread(id: string): Promise<void> {
    const row = this.log.get(id);
    if (!row) return;
    if (!this.outbox) {
      this.apply(id, { status: "failed", reason: "外部地址还不能发送" });
      return;
    }
    const addressId = row.recipient.slice("thread:".length);
    const payload = this.payload(row.payload_json);
    try {
      if (row.state === "checking") {
        const known = await this.outbox.receipt(id);
        if (!this.stillOpen(id)) return;
        if (known.status === "accepted") {
          this.apply(id, { status: "sent" }, known.external_id);
          return;
        }
        if (known.status === "rejected") {
          this.apply(id, { status: "failed", reason: known.code || "发送被拒绝" });
          return;
        }
        if (known.status === "checking") return;
      }
      const receipt = await this.outbox.send({
        addressId,
        clientRequestId: id,
        body: row.body,
        ...(payload.data === undefined ? {} : { payload: payload.data }),
      });
      if (!this.stillOpen(id)) return;
      if (receipt.status === "accepted") this.apply(id, { status: "sent" }, receipt.external_id);
      else if (receipt.status === "rejected") this.apply(id, { status: "failed", reason: receipt.code || "发送被拒绝" });
      else this.apply(id, { status: "checking" });
    } catch {
      if (this.stillOpen(id)) this.apply(id, { status: "checking" });
    }
  }

  private stillOpen(id: string): boolean {
    const state = this.log.get(id)?.state;
    return state === "sending" || state === "checking";
  }

  private apply(id: string, receipt: Receipt, externalId?: string): void {
    const row = this.log.get(id);
    if (!row) return;
    const payload = this.payload(row.payload_json);
    if (receipt.status === "sent") {
      if (row.state === "sending") this.log.revise(id, { state: "sent", payload: externalId ? { ...payload, external_id: externalId } : payload });
      else if (row.state === "checking") this.log.revise(id, { state: "sent", payload: externalId ? { ...payload, external_id: externalId } : payload });
      return;
    }
    if (receipt.status === "checking") {
      if (row.state === "sending") this.log.revise(id, { state: "checking" });
      return;
    }
    if (row.state === "checking") this.log.revise(id, { state: "sending" });
    if (this.log.get(id)?.state === "sending") this.log.revise(id, { state: "failed", payload: { ...payload, reason: receipt.reason } });
  }

  private problem(row: { recipient: string; payload_json: string | null }, payload: unknown): string | null {
    if (outboundRoute(row.recipient) !== "thread") return payload == null ? null : "对话消息不接收结构化内容";
    const stored = this.payload(row.payload_json).accepts;
    const found = this.knownAddress(row.recipient);
    return payloadProblem(payload, stored?.structured ?? found?.accepts.structured ?? null);
  }

  private knownAddress(address: string): WritableAddress | null {
    const id = address.slice("thread:".length);
    return this.directory().find((row) => row.id === id) ?? null;
  }

  private latestFinal(flowId: string, id: string) {
    const rows = this.log.list(flowId).filter((row) =>
      row.kind === "outbound" && (row.id === id || row.dedupe_key === "outbound:" + id || row.dedupe_key.startsWith("outbound:" + id + ":r")),
    );
    return rows.at(-1);
  }

  private payload(raw: string | null): OutboundPayload {
    if (!raw) return {};
    try {
      return JSON.parse(raw) as OutboundPayload;
    } catch {
      return {};
    }
  }

  private targets(flowId: string, ids: string[] | "all", state: string) {
    const rows = this.log.list(flowId).filter((row) => row.kind === "outbound" && row.state === state);
    if (ids === "all") return rows;
    return ids.map((id) => {
      const row = rows.find((item) => item.id === id);
      if (!row) throw new GroupError("这条消息已经不能这样处理", 409);
      return row;
    });
  }

  private require(flowId: string, id: string) {
    const row = this.log.get(id);
    if (!row || row.flow_id !== flowId || row.kind !== "outbound") throw new GroupError("找不到这条消息", 404);
    return row;
  }
}

export function conversationDelivery(
  answers: AnswerPort,
  conversation: (id: string) => boolean,
  bubble: (id: string) => { body: string } | null,
): Delivery {
  return {
    send(message) {
      const route = outboundRoute(message.address);
      if (route === "thread") return { status: "failed", reason: "外部地址还不能发送" };
      if (route !== "conversation") return { status: "failed", reason: "地址无效" };
      const conversationId = message.address.slice("conversation:".length);
      if (!conversation(conversationId)) return { status: "failed", reason: "会话不存在" };
      answers.publish(message.id, conversationId, message.body);
      return { status: "sent" };
    },
    receipt(id) {
      const found = bubble(id);
      return found ? { status: "sent" } : null;
    },
  };
}

export function flowEnabled(meta: (key: string) => string | null, groupId: string): boolean {
  return usesFlow(meta, groupId);
}
