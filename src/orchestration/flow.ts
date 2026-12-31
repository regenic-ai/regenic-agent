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

export function outboundRoute(address: string): "conversation" | "thread" | null {
  const kind = addressKind(address);
  return kind === "conversation" || kind === "thread" ? kind : null;
}

export function addressLabel(
  address: string,
  originConversation: string,
  directory: Array<{ id: string; label: string }> = [],
  stored?: string | null,
): string {
  if (address === "conversation:" + originConversation) return "发起对话";
  if (addressKind(address) === "conversation") return "另一段对话";
  if (addressKind(address) === "thread") {
    if (stored?.trim()) return stored.trim();
    const id = address.slice("thread:".length);
    return directory.find((row) => row.id === id)?.label || "外部地址";
  }
  return "未知地址";
}

/** A directory row is an address only when it names who and how to show them. */
export function readWritableAddresses(value: unknown): Array<{
  id: string;
  label: string;
  accepts: { text: boolean; attachments: boolean; structured: unknown };
}> | null {
  if (!Array.isArray(value)) return null;
  const rows = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    const item = row as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id.trim() || typeof item.label !== "string" || !item.label.trim()) return null;
    const accepts = item.accepts && typeof item.accepts === "object" && !Array.isArray(item.accepts)
      ? item.accepts as Record<string, unknown>
      : {};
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

/** Addresses a worker or coordinator may name when proposing a message. */
export function addressGuide(
  originConversation: string,
  directory: Array<{ id: string; label: string }> = [],
): string {
  const lines = ["propose_message 的 address 只能用下面这些值。不填则发往发起对话。", "发起对话：" + "conversation:" + originConversation];
  for (const row of directory) lines.push(row.label + "：thread:" + row.id);
  if (!directory.length) lines.push("目前没有可发送的外部地址。");
  return lines.join("\n");
}

/** Returns a user-facing problem when a structured payload does not match the address. */
export function payloadProblem(payload: unknown, structured: unknown): string | null {
  if (payload === undefined || payload === null) return null;
  if (structured == null) return "这个地址不接收结构化内容";
  // The kernel has not declared a machine-readable format yet. Do not invent one.
  return "这个地址的格式说明无效";
}
