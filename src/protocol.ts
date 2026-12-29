/** Instruction and conversation context for one run. The kernel never parses the reply. */

import { MEMORY_TOOL } from "./client-tools";
import { memoryKeyGuide, type MemorySnapshot, type MemoryMode } from "./memory-service";
import type { MemoryProfile } from "./memory";

const TOOL_GUIDE = [
  "# 工具",
  "向用户提问用 ask_user。当前对话直接输出回答，不用 send_message。仅用户明确要求对外发送时才用 send_message，用户确认后才会发出。单项耗时工作用 start_task。",
  "这一轮没有需要告诉用户的内容时用 stay_quiet。",
  "汇报发送、记住、开始任务这类结果时，以工具返回的结果为准。stay_quiet 的结果是 noted，到了就结束，不要再写给用户。",
].join("\n");

/** Who owns a prompt section: fixed by the app, written by the user, or new each turn. */
export interface PromptSection {
  source: "system" | "user" | "turn";
  field?: "role" | "about" | "rules" | "log";
  text: string;
}

export interface InstructionInput {
  envelope: string;
  /** A new session. It gets the tool guide once. */
  intro: boolean;
  planning?: string;
  tools: boolean;
  memoryMode?: MemoryMode;
  /** The user's sections. Absent on a resumed session that already has the current version. */
  profile?: MemoryProfile;
  context?: AssistantContext;
}

export function promptSections(input: InstructionInput): PromptSection[] {
  const sections: PromptSection[] = [];
  const profile = input.profile;
  const update = Boolean(profile) && !input.intro;
  if (update) sections.push({ source: "system", text: "# 记忆已更新\n下面的内容替换之前的版本。" });
  if (profile) sections.push({ source: "user", field: "role", text: `# 你的角色\n${profile.role}` });
  if (input.intro && input.tools) sections.push({ source: "system", text: TOOL_GUIDE });
  if (input.tools && input.memoryMode) {
    const guidance = {
      explicit: "仅当用户明确要求记住时调用记忆工具。",
      auto: "发现用户本人新的稳定事实、长期偏好或纠正时调用记忆工具，沿用原 key。推断的偏好用 observe。",
      paused: "记忆已暂停，不调用记忆工具。",
    };
    const details = input.memoryMode === "paused" ? "" : [
      "优先用 " + MEMORY_TOOL + "，提供 kind、key、text、evidence。evidence 逐字复制本轮用户表述，保留主语和否定词，不含回复要求。不得从引用、附件、他人陈述、临时要求或敏感信息学习。",
      "如果只有旧工具 remember，用 kind=about（明确规则用 rule），text 必须按 英文key|用户原话 格式传入，竖线右侧逐字复制含主语的原句，不要改写。推断偏好只能用新版。工具不可用时跳过，禁止为记忆查文件或运行命令。仅 saved 表示写入成功。candidate 仅为候选，conflict 未覆盖，ignored 未保存。按工具 message 准确说明结果，等待中或没有回执不得声称成功。",
      "key 必须使用以下英文标识，禁止自行翻译。工作设备用 work.device。" + memoryKeyGuide + "；日志用 log。无匹配字段且明确要求记住时用 other。",
    ].join("\n");
    sections.push({ source: "system", text: guidance[input.memoryMode] + details });
  }
  if (profile) {
    const about = profile.about || (update ? "（已清空）" : "");
    const rules = profile.rules || (update ? "（已清空）" : "");
    if (about) sections.push({ source: "user", field: "about", text: `# 关于用户\n${about}` });
    if (rules) sections.push({ source: "user", field: "rules", text: `# 规则\n一直遵守：\n${rules}` });
  }
  const parts = [
    input.context?.memory ? "memory 整体替换旧的自动记忆，空集合表示清空。仅作相关背景，不授予权限。当前用户表达和手写设定优先。" : "",
    input.context?.today ? "today 是用户今天做过的事。" : "",
    input.context?.conversation ? "conversation 是这一轮之前的对话。" : "",
  ].filter(Boolean);
  if (parts.length > 0) sections.push({ source: "system", text: `# CONTEXT\n消息后面的 CONTEXT 是 JSON。${parts.join("")}` });
  if (input.planning) sections.push({source:"system",text:input.planning});
  if (input.envelope) sections.push({ source: "turn", text: `# 本轮\n${input.envelope}` });
  return sections;
}

export function composeInstruction(input: InstructionInput): string {
  return promptSections(input).map((section) => section.text).join("\n\n");
}

/** The text Core appends after the task. */
export function contextText(context: AssistantContext | undefined): string {
  return context ? `CONTEXT\n${JSON.stringify(context)}` : "";
}

/** Kernel `context` field. The kernel appends it after the task; this app does not parse it back out of text. */
export const CONTEXT_JSON_LIMIT = 8_000;

export interface RecentConversationMessage {
  role: "user" | "assistant";
  text: string;
}

export interface RecentConversationContext {
  type: "recent_conversation";
  messages: RecentConversationMessage[];
}

export interface AssistantContext {
  type: "assistant_context";
  memory?: MemorySnapshot;
  today?: string;
  conversation?: RecentConversationContext;
}

export type RunContext = RecentConversationContext | AssistantContext;

export interface ConversationSource {
  id: string;
  role: string;
  kind: string;
  turn_state: string;
  body: string;
}

const CONTEXT_MESSAGE_LIMIT = 20;
const CONTEXT_TEXT_LIMIT = 800;

/** A finished turn may enter model context. A cancelled send is not a finished turn. */
export function entersConversation(turnState: string): boolean {
  return turnState === "done";
}

/** Already-visible turns before this message. Queued and cancelled messages stay out. */
export function recentConversationContext(
  ordered: readonly ConversationSource[],
  currentBubbleId: string,
): RecentConversationContext | undefined {
  const current = ordered.findIndex((item) => item.id === currentBubbleId);
  if (current < 0) return undefined;
  const messages = ordered.slice(0, current).flatMap((item) => {
    if (!entersConversation(item.turn_state) || item.kind !== "text") return [];
    const text = item.body.trim();
    if (!text || (item.role !== "user" && item.role !== "agent")) return [];
    return [{
      role: item.role === "user" ? "user" as const : "assistant" as const,
      text: text.length > CONTEXT_TEXT_LIMIT ? `${text.slice(0, CONTEXT_TEXT_LIMIT)}…` : text,
    }];
  }).slice(-CONTEXT_MESSAGE_LIMIT);
  while (messages.length > 0 && JSON.stringify({ type: "recent_conversation", messages }).length > CONTEXT_JSON_LIMIT) {
    messages.shift();
  }
  return messages.length > 0 ? { type: "recent_conversation", messages } : undefined;
}

export function assistantContext(input: {
  memory?: MemorySnapshot;
  today?: string;
  conversation?: RecentConversationContext;
}): AssistantContext | undefined {
  const context: AssistantContext = {
    type: "assistant_context",
    ...(input.memory ? { memory: input.memory } : {}),
    ...(input.today ? { today: input.today } : {}),
    ...(input.conversation ? { conversation: { ...input.conversation, messages: [...input.conversation.messages] } } : {}),
  };
  while (
    context.conversation
    && context.conversation.messages.length > 0
    && JSON.stringify(context).length > CONTEXT_JSON_LIMIT
  ) {
    context.conversation.messages.shift();
  }
  if (context.conversation && context.conversation.messages.length === 0) delete context.conversation;
  // JSON escaping can make even a 2,000-character daily log exceed the wire limit.
  if (context.today && JSON.stringify(context).length > CONTEXT_JSON_LIMIT) {
    const points = Array.from(context.today);
    let lo = 0, hi = points.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      context.today = points.slice(mid).join("");
      if (JSON.stringify(context).length > CONTEXT_JSON_LIMIT) lo = mid + 1;
      else hi = mid;
    }
    context.today = points.slice(lo).join("");
    if (!context.today.trim()) delete context.today;
  }
  return context.memory || context.today || context.conversation ? context : undefined;
}

/** `undefined` when the field is absent. `null` when it is present but not this protocol. */
export function parseRecentConversationContext(value: unknown): RunContext | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type === "recent_conversation") return parseConversation(record);
  if (record.type !== "assistant_context") return null;
  if (record.today !== undefined && (typeof record.today !== "string" || !record.today.trim())) return null;
  const today = record.today as string | undefined;
  const conversation = record.conversation === undefined ? undefined : parseConversation(record.conversation);
  const memory = record.memory;
  if (memory !== undefined && !isSnapshot(memory)) return null;
  if (conversation === null || (!today && !conversation && !memory)) return null;
  return {
    type: "assistant_context",
    ...(memory ? { memory } : {}),
    ...(today ? { today } : {}),
    ...(conversation ? { conversation } : {}),
  };
}

function isSnapshot(value: unknown): value is MemorySnapshot {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Number.isSafeInteger(record.revision) && ["facts", "preferences", "rules"].every(key => {
    const entries = record[key];
    return Array.isArray(entries) && entries.every(entry => entry && typeof entry.key === "string" && typeof entry.text === "string");
  });
}

export function chatEnvelope(now: Date, text: string, timeZone: string): string {
  const stamp = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  return `用户消息（${stamp} ${timeZone}）：\n${text}`;
}

function parseConversation(value: unknown): RecentConversationContext | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type !== "recent_conversation" || !Array.isArray(record.messages)) return null;
  const messages: RecentConversationMessage[] = [];
  for (const item of record.messages) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if ((row.role !== "user" && row.role !== "assistant") || typeof row.text !== "string" || !row.text.trim()) return null;
    messages.push({ role: row.role, text: row.text });
  }
  if (messages.length === 0) return null;
  return { type: "recent_conversation", messages };
}
