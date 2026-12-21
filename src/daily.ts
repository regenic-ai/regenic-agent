// Only explicit user commands can create a recurring flow. Never parse model output.
export function dailyIntentKey(input: { time: string; topic: string }) {
  return `${input.time}\u0000${input.topic}`;
}

export function dailyOperationKey(input: { time: string; topic: string }) {
  return `daily-op:${dailyIntentKey(input)}`;
}

export interface DailyOperation {
  id: string;
  time: string;
  topic: string;
  executorId: string;
  flowId?: string;
  flow: ReturnType<typeof dailyFlow>;
  status: "pending" | "confirmed";
}

export function dailyRequest(body: string) {
  const match = /^每天\s*([01]?\d|2[0-3])[:：]([0-5]\d)\s*调研\s*(.+)$/u.exec(body.trim());
  if (!match || /[?？]$/u.test(body.trim()) || !match[3]?.trim()) return null;
  const time = String(match[1]).padStart(2, "0") + ":" + match[2];
  return { time, minute: Number(match[1]) * 60 + Number(match[2]), topic: match[3].trim() };
}

export function dailyFlow(input: NonNullable<ReturnType<typeof dailyRequest>>, id: string, executor: string,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return {
    name: "每日调研 · " + input.topic.slice(0, 48),
    config: {
      source: { installations: "all" },
      scope: { kind: "new_messages", match: { thread_id: "regenic.agent:" + id } },
      handler: { kind: "agent", executor_type: executor,
        task: "执行本次只读调研，直接返回中文报告。不要创建定时任务、修改文件或向外发送消息。调研主题：" + input.topic },
      trigger: { kind: "pull", interval_ms: 86400000, at_minute: input.minute, timezone },
      hide_on_success: false, include_context: false, unattended: true, enabled: true,
      report_to: { app_id: "regenic.agent", session_id: id, request_id: id },
    },
  };
}
