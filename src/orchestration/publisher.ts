import { randomUUID } from "node:crypto";
import { addressKind, addressLabel, needsConfirm, usesFlow } from "./flow";
import type { Inbox, MessageLog } from "./message-log";
import type { AnswerPort } from "./ports";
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
}

interface OutboundPayload {
  reason?: string;
  approved_by?: string;
}

/**
 * Propose writes a draft. Policy, user approval, delivery, and receipt checks
 * are the only steps that may move that draft. Workers and the coordinator
 * never call send.
 */
export class Publisher {
  constructor(
    private readonly log: MessageLog,
    private readonly inbox: Inbox,
    private readonly answers: AnswerPort,
    private readonly delivery: Delivery,
    private readonly flow: (groupId: string) => boolean,
    private readonly origin: (groupId: string) => string | null,
    private readonly delivered: (id: string) => boolean,
  ) {}

  propose(input: {
    flowId: string;
    from: string;
    address?: string;
    body: string;
    dedupe: string;
    taskId?: string | null;
    callId?: string | null;
    id?: string;
  }): { id: string; state: string } {
    if (!this.flow(input.flowId)) throw new GroupError("这组协作仍按旧方式运行");
    const origin = this.origin(input.flowId);
    if (!origin) throw new GroupError("找不到发起对话");
    const address = input.address?.trim() || "conversation:" + origin;
    const kind = addressKind(address);
    if (kind !== "conversation" && kind !== "thread") throw new GroupError("只能发到对话或外部地址");
    const body = input.body.trim();
    if (!body || body.length > 20000) throw new GroupError("正文需要 1–20000 字");
    this.inbox.accept({
      id: input.id ?? randomUUID(),
      flowId: input.flowId,
      from: input.from,
      to: address,
      kind: "outbound",
      body,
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
  deliverFinal(flowId: string, id: string, conversationId: string, body: string): void {
    if (!this.flow(flowId)) {
      this.answers.publish(id, conversationId, body);
      return;
    }
    const existing = this.log.get(id);
    if (existing?.state === "sent") {
      if (existing.body !== body) {
        this.answers.publish(id, conversationId, body);
        this.log.revise(id, { body, state: "sent" });
      }
      return;
    }
    this.propose({
      flowId,
      id,
      from: "coordinator",
      address: "conversation:" + conversationId,
      body,
      dedupe: "outbound:" + id,
    });
  }

  reviseFinal(flowId: string, id: string, body: string): void {
    this.answers.revise(id, body);
    if (!this.flow(flowId) || !this.delivered(id)) return;
    const existing = this.log.get(id);
    if (existing?.state === "sent" && existing.body !== body) this.log.revise(id, { body, state: "sent" });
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
      else this.reconcile(row.id);
    }
  }

  pending(flowId: string, originConversation: string): OutboundView[] {
    return this.log.list(flowId).flatMap((row) => {
      if (row.kind !== "outbound" || !["awaiting", "failed", "checking"].includes(row.state)) return [];
      const payload = row.payload_json ? (JSON.parse(row.payload_json) as OutboundPayload) : {};
      return [{
        id: row.id,
        address: row.recipient,
        label: addressLabel(row.recipient, originConversation),
        body: row.body,
        state: row.state,
        reason: payload.reason ?? null,
      }];
    });
  }

  private release(id: string, origin: string): void {
    const row = this.log.get(id);
    if (!row || row.state !== "draft") return;
    if (needsConfirm(row.recipient, origin)) this.log.revise(id, { state: "awaiting" });
    else this.send(id);
  }

  private send(id: string, approvedBy?: string): void {
    const row = this.log.get(id);
    if (!row || row.kind !== "outbound") return;
    if (row.state === "sent" || row.state === "rejected") return;
    if (row.state === "awaiting" && approvedBy !== "user") throw new GroupError("需要你确认后才能发送", 403);
    if (row.state !== "sending") this.log.revise(id, { state: "sending", payload: approvedBy ? { approved_by: approvedBy } : undefined });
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

  private apply(id: string, receipt: Receipt): void {
    const row = this.log.get(id);
    if (!row) return;
    if (receipt.status === "sent") {
      if (row.state === "sending") this.log.revise(id, { state: "sent" });
      else if (row.state === "checking") this.log.revise(id, { state: "sent" });
      return;
    }
    if (receipt.status === "checking") {
      if (row.state === "sending") this.log.revise(id, { state: "checking" });
      return;
    }
    if (row.state === "checking") this.log.revise(id, { state: "sending" });
    if (this.log.get(id)?.state === "sending") this.log.revise(id, { state: "failed", payload: { reason: receipt.reason } });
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
      const kind = addressKind(message.address);
      if (kind === "thread") return { status: "failed", reason: "外部地址还不能发送" };
      if (kind !== "conversation") return { status: "failed", reason: "地址无效" };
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
