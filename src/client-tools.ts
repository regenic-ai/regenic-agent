/** Tools the assistant declares on a run. Core forwards them and does not interpret them. */

export interface ClientToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export const CLIENT_TOOLS: ClientToolDefinition[] = [
  {
    name: "ask_user",
    description: "Ask the user one or more questions. The result arrives after the user answers.",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        questions: {
          type: "array",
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
    description: "Draft a message for the user to confirm before it is sent. The result says whether it was sent.",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { thread_id: { type: "string" }, text: { type: "string" } },
      required: ["thread_id", "text"],
    },
  },
  {
    name: "start_task",
    description: "Start a background task. The result is the task id. The task reports back to this conversation.",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { title: { type: "string" }, instruction: { type: "string" } },
      required: ["title", "instruction"],
    },
  },
  {
    name: "remember",
    description: "Save one line to the user's memory page. kind: about for facts about the user, rule for how to work, log for what was done today.",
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
    description: "End this turn with no message to the user.",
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
}
