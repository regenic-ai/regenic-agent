/** Addresses name who receives a message. They do not name a platform. */
export type Address = "user" | "coordinator" | `conversation:${string}` | `step:${string}` | `thread:${string}`;

export type Actor = "user" | "coordinator" | `step:${string}` | `inbound:${string}`;

export type FlowKind =
  | "request"
  | "result"
  | "failure"
  | "question"
  | "answer"
  | "progress"
  | "proposal"
  | "decision"
  | "outbound";

export type OutboundState = "draft" | "awaiting" | "sending" | "checking" | "sent" | "failed" | "rejected";

const OUTBOUND: Record<OutboundState, readonly OutboundState[]> = {
  draft: ["awaiting", "sending"],
  awaiting: ["sending", "rejected", "draft"],
  sending: ["sent", "checking", "failed"],
  checking: ["sending", "sent"],
  failed: ["sending", "rejected"],
  sent: [],
  rejected: [],
};

export function addressKind(address: string): "conversation" | "user" | "step" | "coordinator" | "thread" | null {
  if (address === "user" || address === "coordinator") return address;
  if (address.startsWith("conversation:") && address.length > "conversation:".length) return "conversation";
  if (address.startsWith("step:") && address.length > "step:".length) return "step";
  if (address.startsWith("thread:") && address.length > "thread:".length) return "thread";
  return null;
}

/** Illegal outbound transitions throw. The same state is a no-op so a replay can finish. */
export function nextOutbound(from: string, to: OutboundState): OutboundState {
  if (from === to) return to;
  const allowed = OUTBOUND[from as OutboundState];
  if (!allowed?.includes(to)) throw new Error("出站消息不能从 " + from + " 变为 " + to);
  return to;
}

export function usesFlow(meta: (key: string) => string | null, groupId: string): boolean {
  return meta("flow_log:" + groupId) === "1";
}

/** Only the originating conversation skips confirmation. Everything else waits for the user. */
export function needsConfirm(address: string, originConversation: string): boolean {
  return address !== "conversation:" + originConversation;
}

export function addressLabel(address: string, originConversation: string): string {
  if (address === "conversation:" + originConversation) return "发起对话";
  if (addressKind(address) === "conversation") return "另一段对话";
  if (addressKind(address) === "thread") return "外部地址";
  return "未知地址";
}
