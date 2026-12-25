/** Tools the assistant declares on a run. Core forwards them and does not interpret them. */

export interface ClientToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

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
