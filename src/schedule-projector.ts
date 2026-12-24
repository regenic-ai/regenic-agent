import type { ScheduleToolReceipt } from "./kernel-port";

const WEEKDAYS = ["", "一", "二", "三", "四", "五", "六", "日"];

export function scheduleDestinationLabel(destination?: string | null): string {
  if (destination === "current_conversation") return "当前对话";
  if (destination === "original_conversation") return "原对话";
  if (destination === "other_conversation") return "其他对话";
  if (destination === "unbound") return "尚未绑定";
  return "";
}

export function scheduleZoneLabel(timezone?: string | null): string {
  if (!timezone) return "";
  if (timezone === "Asia/Shanghai") return "北京时间";
  return timezone;
}

export function scheduleRecurrenceLabel(receipt: Pick<ScheduleToolReceipt, "schedule" | "timezone">): string {
  const schedule = receipt.schedule;
  const zone = scheduleZoneLabel(schedule?.timezone || receipt.timezone);
  if (!schedule?.time) return zone;
  if (schedule.frequency === "weekly") {
    const days = (schedule.weekdays ?? []).map((day) => WEEKDAYS[day] || String(day)).filter(Boolean).join("、");
    return days ? `每周${days} ${schedule.time}${zone ? ` · ${zone}` : ""}` : `每周 ${schedule.time}${zone ? ` · ${zone}` : ""}`;
  }
  return `每天 ${schedule.time}${zone ? ` · ${zone}` : ""}`;
}

export function scheduleNextRunLabel(nextRunAt?: string | null, timezone?: string | null): string {
  if (!nextRunAt) return "";
  const time = Date.parse(nextRunAt);
  if (!Number.isFinite(time)) return nextRunAt;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone || "UTC",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(time));
  } catch {
    return nextRunAt;
  }
}

export function scheduleReceiptBody(receipt: ScheduleToolReceipt): string {
  if (receipt.tool === "run_schedule") return "已单独试跑，不影响下次定时。";
  const title = receipt.title ? `「${receipt.title}」` : "";
  const recurrence = scheduleRecurrenceLabel(receipt);
  const destination = scheduleDestinationLabel(receipt.destination);
  const when = receipt.next_run_at ? `，下次 ${scheduleNextRunLabel(receipt.next_run_at, receipt.timezone)}` : "";
  const status = receipt.enabled === false ? "已暂停" : "已保存";
  const dest = destination ? `。报告发送至${destination}` : "";
  return `${status}定时任务${title}${recurrence ? `，${recurrence}` : ""}${when}${dest}。`;
}

export function scheduleCardPayload(receipt: ScheduleToolReceipt): Record<string, unknown> {
  return {
    source: "schedule",
    operation_id: receipt.operation_id,
    schedule_id: receipt.schedule_id ?? null,
    title: receipt.title ?? null,
    timezone: receipt.timezone ?? receipt.schedule?.timezone ?? null,
    next_run_at: receipt.next_run_at ?? null,
    enabled: receipt.enabled ?? null,
    destination: receipt.destination ?? null,
    destination_label: scheduleDestinationLabel(receipt.destination) || null,
    recurrence_label: scheduleRecurrenceLabel(receipt) || null,
    next_run_label: scheduleNextRunLabel(receipt.next_run_at, receipt.timezone) || null,
    schedule: receipt.schedule ?? null,
    report_to: receipt.report_to ?? null,
    tool: receipt.tool ?? null,
  };
}
