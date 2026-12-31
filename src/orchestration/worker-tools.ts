import type { ClientToolDefinition } from "../client-tools";
import { GroupError } from "./service";

// Declared identically on every worker run that supports client tools.
export const WORKER_TOOLS: ClientToolDefinition[] = [
  {
    name: "report_result",
    description:
      "完成本步后恰好调用一次。outcome 为 succeeded 表示已完成，即使结论是发现问题；只有确实无法完成时才用 failed 并说明原因。summary 是本步完整结论和来源。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        outcome: { type: "string", enum: ["succeeded", "failed"] },
        summary: { type: "string", minLength: 1, maxLength: 20000 },
        artifacts: {
          type: "object",
          additionalProperties: false,
          properties: {
            branch: { type: "string", minLength: 1, maxLength: 200 },
            files: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 400 } },
          },
        },
      },
      required: ["outcome", "summary"],
    },
  },
  {
    name: "ask_coordinator",
    description: "缺少继续本步所必需的信息时提问。调用后结束本轮，答案会作为后续输入送达。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        question: { type: "string", minLength: 1, maxLength: 1000 },
        options: { type: "array", maxItems: 6, items: { type: "string", minLength: 1, maxLength: 200 } },
      },
      required: ["question"],
    },
  },
  {
    name: "propose_message",
    description: "提出一条要发出的消息。只能提出，不能直接发送。发往发起对话以外的地址时，要等用户确认。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        body: { type: "string", minLength: 1, maxLength: 20000 },
        address: { type: "string", minLength: 1, maxLength: 200 },
        payload: { type: "object" },
      },
      required: ["body"],
    },
  },
  {
    name: "note_progress",
    description: "汇报一句进展，不代表完成。",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { text: { type: "string", minLength: 1, maxLength: 500 } },
      required: ["text"],
    },
  },
];

export const WORKER_TOOL_NAMES = new Set(WORKER_TOOLS.map((t) => t.name));

export const WORKER_GUIDE = [
  "# 协作步骤工具",
  "完成后调用 report_result 提交本步结论，只提交一次。若改动了文件，在 artifacts 里写上分支和路径。",
  "缺少必需信息时调用 ask_coordinator，然后结束本轮，不要猜测。",
  "阶段性进展可用 note_progress。",
  "需要把内容发到对话或外部地址时，调用 propose_message。你只能提出，发送由用户确认。",
].join("\n");

export interface Report {
  outcome: "succeeded" | "failed";
  summary: string;
  artifacts?: { branch?: string; files?: string[] };
}

function text(value: unknown, max: number, message: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw new GroupError(message);
  return value.trim();
}

export function parseReport(args: Record<string, unknown>): Report {
  if (Object.keys(args).some((k) => !["outcome", "summary", "artifacts"].includes(k))) throw new GroupError("report_result 参数无效");
  if (args.outcome !== "succeeded" && args.outcome !== "failed") throw new GroupError("outcome 只能是 succeeded 或 failed");
  const report: Report = { outcome: args.outcome, summary: text(args.summary, 20000, "summary 需要 1–20000 字") };
  if (args.artifacts === undefined) return report;
  if (!args.artifacts || typeof args.artifacts !== "object" || Array.isArray(args.artifacts)) throw new GroupError("artifacts 无效");
  const raw = args.artifacts as Record<string, unknown>;
  if (Object.keys(raw).some((k) => !["branch", "files"].includes(k))) throw new GroupError("artifacts 无效");
  const files = raw.files === undefined ? undefined : raw.files;
  if (files !== undefined && (!Array.isArray(files) || files.length > 50)) throw new GroupError("artifacts.files 最多 50 项");
  report.artifacts = {
    ...(raw.branch !== undefined ? { branch: text(raw.branch, 200, "branch 需要 1–200 字") } : {}),
    ...(files !== undefined ? { files: files.map((item) => text(item, 400, "文件路径需要 1–400 字")) } : {}),
  };
  return report;
}

export function parseQuestion(args: Record<string, unknown>): { question: string; options: string[] } {
  if (Object.keys(args).some((k) => !["question", "options"].includes(k))) throw new GroupError("ask_coordinator 参数无效");
  const options = args.options === undefined ? [] : args.options;
  if (!Array.isArray(options) || options.length > 6) throw new GroupError("options 最多 6 项");
  return {
    question: text(args.question, 1000, "question 需要 1–1000 字"),
    options: options.map((o) => text(o, 200, "选项需要 1–200 字")),
  };
}

export function parseProposal(args: Record<string, unknown>): { body: string; address?: string; payload?: unknown } {
  if (Object.keys(args).some((k) => !["body", "address", "payload"].includes(k))) throw new GroupError("propose_message 参数无效");
  return {
    body: text(args.body, 20000, "body 需要 1–20000 字"),
    ...(args.address !== undefined ? { address: text(args.address, 200, "address 无效") } : {}),
    ...(args.payload !== undefined ? { payload: args.payload } : {}),
  };
}

export function parseNote(args: Record<string, unknown>): string {
  if (Object.keys(args).some((k) => k !== "text")) throw new GroupError("note_progress 参数无效");
  return text(args.text, 500, "text 需要 1–500 字");
}
