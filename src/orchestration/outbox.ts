import { addressKind } from "./flow";
import type { MessageLog } from "./message-log";
import type { AnswerPort } from "./ports";

/**
 * Conversation outbound messages. The answer port delivers them; this
 * recorder writes the log only after that delivery succeeds. External
 * addresses are refused here and wait for the core outbox port.
 */
export class ConversationOutbox {
  constructor(
    private readonly log: MessageLog,
    private readonly answers: AnswerPort,
    private readonly flow: (groupId: string) => boolean,
    private readonly delivered: (id: string) => boolean,
  ) {}

  publish(flowId: string, id: string, conversationId: string, body: string): void {
    this.answers.publish(id, conversationId, body);
    this.record(flowId, id, conversationId, body);
  }

  revise(flowId: string, id: string, body: string): void {
    this.answers.revise(id, body);
    if (this.delivered(id)) this.record(flowId, id, "", body);
  }

  /** Records a conversation answer that is already visible. Replay is a no-op. */
  record(flowId: string, id: string, conversationId: string, body: string): void {
    if (!this.flow(flowId)) return;
    const existing = this.log.get(id);
    const conversation = conversationId || existing?.recipient.slice("conversation:".length) || "";
    const address = "conversation:" + conversation;
    if (addressKind(address) !== "conversation") return;
    if (!existing) {
      this.log.accept({
        id,
        flowId,
        from: "coordinator",
        to: address,
        kind: "outbound",
        body,
        state: "sent",
        dedupe: "outbound:" + id,
      });
      return;
    }
    if (existing.body !== body) this.log.revise(id, { body, state: "sent" });
  }
}
