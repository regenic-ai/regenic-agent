/** Tools the assistant declares on a run. Core forwards them and does not interpret them. */

import { memoryKeys } from "./memory-service";

export interface ClientToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

// Shared MCP catalogs omit names with conflicting declarations. A pre-upgrade
// run may still be awaiting a user answer with the old "remember" schema.
export const MEMORY_TOOL = "v1_remember";

export const CLIENT_TOOLS: ClientToolDefinition[] = [
  {
    name: "ask_user",
    description: "向用户提一个或多个问题。结果在用户回答后到达，包含每题的选择和补充。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              prompt: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              multi: { type: "boolean" },
              custom: { type: "boolean" },
            },
            required: ["prompt"],
          },
        },
      },
      required: ["questions"],
    },
  },
  {
    name: "send_message",
    description: "替用户把一段文字发到某个会话。用户确认后才发出，结果会告诉你是否已发送。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { thread_id: { type: "string" }, text: { type: "string" } },
      required: ["thread_id", "text"],
    },
  },
  {
    name: "start_task",
    description: "开始一件耗时的后台任务。结果是任务编号，完成后回到这个对话。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { title: { type: "string" }, instruction: { type: "string" } },
      required: ["title", "instruction"],
    },
  },
  // Keep this declaration byte-for-byte compatible with 0.2.13. Some MCP
  // clients dispatch the short name even when the model selects v1_remember.
  {
    name: "remember",
    description: "记下用户说出的一行长期内容。kind 为 about、rule 或 log。只有结果是 saved 才算记住。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["about", "rule", "log"] },
        text: { type: "string" },
      },
      required: ["kind", "text"],
    },
  },
  {
    name: MEMORY_TOOL,
    description: "仅从本人直接输入提取长期事实 about、偏好 preference 或明确规则 rule。log 仅用于明确要求的今日记录。提供匹配的 key、逐字 evidence 和原文中的简短 text。推断偏好用 observe。只有 saved 才算记住。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["about", "rule", "log", "preference"] },
        key: { type: "string", enum: [...memoryKeys, "log", "other"], description: "稳定字段，例如 work.device 表示常用设备。今日记录用 log，用户明确要求记录且没有合适字段才用 other。" },
        operation: { type: "string", enum: ["set", "observe"] },
        scope: { type: "string", enum: ["global", "conversation"] },
        evidence: { type: "string", maxLength: 240, description: "逐字复制本轮用户原话中的完整事实，保留主语和否定词，不含其他任务或回复要求。" },
        text: { type: "string" },
      },
      required: ["kind", "key", "text", "evidence"],
    },
  },
  {
    name: "stay_quiet",
    description: "标记这一轮不回复用户。结果为 noted 后就结束，不要再写给用户的话。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { reason: { type: "string" } },
    },
  },
];

export interface PendingCall {
  call_id: string;
  run_id: string;
  name: string;
  arguments: Record<string, unknown>;
  created_at: string;
  /** Bubble the scheduled run reports to, when Core recorded one. */
  destination_id?: string;
}
