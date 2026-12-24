/** Browser-side schedule card. Keep this function self-contained so the page can inline it. */
export function renderScheduleCard(
  card: { payload?: Record<string, unknown> | null },
  escapeText: (value: unknown) => string,
  escapeAttr: (value: unknown) => string,
): string {
  const payload = card.payload || {};
  const title = String(payload.title || "定时任务");
  const destination = String(payload.destination_label || "")
    || (payload.destination === "current_conversation" ? "当前对话"
      : payload.destination === "original_conversation" ? "原对话"
        : payload.destination === "other_conversation" ? "其他对话"
          : payload.destination === "unbound" ? "尚未绑定" : "");
  const lines = [
    payload.recurrence_label || (payload.timezone ? String(payload.timezone) : ""),
    payload.next_run_label || payload.next_run_at ? "下次执行：" + String(payload.next_run_label || payload.next_run_at) : "",
    destination ? "报告发送至：" + destination : "",
    payload.enabled === false ? "状态：已暂停" : payload.enabled === true ? "状态：已启用" : "",
  ].filter(Boolean);
  const ref = payload.schedule_id ? "（" + String(payload.schedule_id) + "）" : "";
  const refAttr = payload.schedule_id
    ? ' data-schedule-ref="' + escapeAttr(String(payload.schedule_id)) + '"'
    : "";
  const named = "「" + title + "」" + ref;
  const pauseLabel = payload.enabled === false ? "恢复" : "暂停";
  const pauseText = payload.enabled === false
    ? "恢复定时任务" + named
    : "暂停定时任务" + named;
  const actions = payload.schedule_id
    ? '<div class="card-actions">'
      + '<button class="quiet" data-act="schedule-compose"' + refAttr + ' data-schedule-title="' + escapeAttr(title) + '" type="button">继续追问</button>'
      + '<button data-act="schedule-act"' + refAttr + ' data-text="' + escapeAttr("立即试跑定时任务" + named) + '" type="button">立即试跑</button>'
      + '<button class="quiet" data-act="schedule-act"' + refAttr + ' data-text="' + escapeAttr("修改定时任务" + named) + '" type="button">修改</button>'
      + '<button class="quiet" data-act="schedule-act"' + refAttr + ' data-text="' + escapeAttr(pauseText) + '" type="button">' + pauseLabel + "</button>"
      + '<button class="quiet" data-act="schedule-act"' + refAttr + ' data-text="' + escapeAttr("查看定时任务" + named + "的执行历史") + '" type="button">执行历史</button>'
      + "</div>"
    : payload.unconfirmed
      ? '<div class="card-actions"><button data-act="schedule-act" data-text="' + escapeAttr("查询现有定时任务") + '" type="button">查询现有任务</button></div>'
      : "";
  return "<div><strong>" + escapeText(title) + "</strong></div>"
    + (lines.length ? "<div>" + escapeText(lines.join(" · ")) + "</div>" : "")
    + actions;
}
