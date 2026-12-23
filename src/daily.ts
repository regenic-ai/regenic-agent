// Only explicit user commands can create a recurring flow. Never parse model output.
export function dailyIntentKey(input: { time: string; topic: string }) {
  return `${input.time}\u0000${input.topic}`;
}

export function dailyOperationKey(input: { time: string; topic: string; chainId?: string | null }) {
  return input.chainId
    ? `daily-op:${input.chainId}:${dailyIntentKey(input)}`
    : `daily-op:${dailyIntentKey(input)}`;
}

/** Display title for a saved flow. The delivery address stays a separate field. */
export function dailyTitleKey(flowId: string) {
  return `daily-title:${flowId}`;
}

export interface DailyOperation {
  id: string;
  time: string;
  topic: string;
  executorId: string;
  chainId?: string | null;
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

const WEEKDAY = ["", "一", "二", "三", "四", "五", "六", "日"];

function listedDays(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is number => typeof item === "number" && Number.isInteger(item))
    .sort((left, right) => left - right);
}

/** The sentence follows the saved trigger, never the words the user typed. */
export function describeSchedule(trigger: { at_minute?: unknown; weekdays?: unknown; monthdays?: unknown }): string {
  const minute = typeof trigger.at_minute === "number" && Number.isFinite(trigger.at_minute) ? trigger.at_minute : 0;
  const clock = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  const monthdays = listedDays(trigger.monthdays);
  if (monthdays.length) return `每月${monthdays.join("、")}日 ${clock}`;
  const weekdays = listedDays(trigger.weekdays);
  if (weekdays.join(",") === "1,2,3,4,5") return `每个工作日 ${clock}`;
  if (weekdays.length) return `每周${weekdays.map((day) => WEEKDAY[day] ?? String(day)).join("、")} ${clock}`;
  return `每天 ${clock}`;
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
