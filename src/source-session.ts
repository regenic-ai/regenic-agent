/**
 * Browser-side view of one source session that holds unbound entries.
 * Keep this function self-contained so the page can inline it.
 */
export function renderSourceSession(
  bubbles: Array<{
    id: string;
    kind: string;
    body: string;
    note?: string | null;
    created_at?: string;
    projection?: {
      speaker?: string;
      occurred_at?: string;
      reply?: string;
      reply_record?: boolean;
      fold_note?: boolean;
      scheduled?: { at?: string | null; title?: string; count?: number };
    } | null;
  }>,
  threadId: string,
  escapeText: (value: unknown) => string,
  escapeAttr: (value: unknown) => string,
): string {
  const LONG_CHARS = 480;
  const LONG_LINES = 8;
  const protocol = /(^|\n)(?:SAY|NOTE|QUIET|ASK|SEND|TASK|REMEMBER)(?:\n| )/;
  const when = (bubble: (typeof bubbles)[number]) => {
    const at = bubble.projection && bubble.projection.occurred_at;
    const time = Date.parse(String(at || ""));
    return Number.isFinite(time) ? time : null;
  };
  const stamp = (value: string | number | null | undefined) => {
    const time = typeof value === "number" ? value : Date.parse(String(value || ""));
    if (!Number.isFinite(time)) return "";
    const date = new Date(time);
    const pad = (n: number) => (n < 10 ? "0" : "") + n;
    return (date.getMonth() + 1) + "月" + date.getDate() + "日 " + pad(date.getHours()) + ":" + pad(date.getMinutes());
  };
  const rich = (value: string) => {
    const link = (url: string, label: string) =>
      '<a href="' + escapeAttr(url) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
    return value.split("\n").map((line) => {
      const pieces: string[] = [];
      const pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'）)\]，。；]+)/g;
      let last = 0;
      for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
        pieces.push(escapeText(line.slice(last, match.index)));
        pieces.push(match[2] ? link(match[2], escapeText(match[1])) : link(match[3]!, escapeText(match[3])));
        last = match.index + match[0].length;
      }
      pieces.push(escapeText(line.slice(last)));
      const html = pieces.join("").replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      return /^【[^】]+】\s*$/.test(line.trim()) ? '<strong class="source-title">' + html + "</strong>" : html;
    }).join("\n");
  };
  const long = (text: string) => text.length > LONG_CHARS || text.split("\n").length > LONG_LINES;
  const clamped = (id: string, html: string, open: boolean) => open
    ? '<div class="source-text">' + html + "</div>"
    : '<div class="source-text is-clamped">' + html + "</div>"
      + '<details class="source-more" data-progress="' + escapeAttr("more:" + id) + '"><summary><span class="when-closed">展开全文</span><span class="when-open">收起</span></summary></details>';
  const rawRecord = (id: string, raw: string, label: string) =>
    '<details class="raw-record" data-progress="' + escapeAttr(id) + '"><summary>' + label + "</summary><pre>"
    + escapeText(raw) + "</pre></details>";

  const ordered = bubbles
    .map((bubble, index) => ({ bubble, index, at: when(bubble) }))
    .sort((a, b) => (a.at !== null && b.at !== null && a.at !== b.at ? a.at - b.at : a.index - b.index))
    .map((item) => item.bubble);
  const replies = ordered.filter((bubble) => bubble.kind !== "activity" && bubble.projection && bubble.projection.speaker === "assistant");
  const latestReply = replies.length ? replies[replies.length - 1]!.id : "";

  const entries: string[] = [];
  let steps: typeof ordered = [];
  const flushSteps = () => {
    if (!steps.length) return;
    const tools = steps.filter((item) => /tool\/call/.test(item.body)).length;
    const summary = "过程 · " + (tools ? tools + " 次工具调用" : steps.length + " 条记录");
    const key = steps.map((item) => item.id).join(" ");
    const facts = steps.map((item) => {
      const text = item.body.indexOf("来源会话 · ") === 0 ? item.body.slice("来源会话 · ".length) : item.body;
      return item.note
        ? '<div class="activity-fact"><details data-progress="' + escapeAttr(item.id) + '"><summary>' + escapeText(text) + "</summary><pre>" + escapeText(item.note) + "</pre></details></div>"
        : '<div class="activity-fact">' + escapeText(text) + "</div>";
    }).join("");
    entries.push('<details class="activity-progress source-steps" data-progress="' + escapeAttr(key) + '"><summary>' + escapeText(summary) + "</summary>" + facts + "</details>");
    steps = [];
  };

  for (const bubble of ordered) {
    if (bubble.kind === "activity") {
      steps.push(bubble);
      continue;
    }
    if (!bubble.body) continue;
    flushSteps();
    const projection = bubble.projection || {};
    const time = stamp(when(bubble));
    const timeTag = time ? '<time class="source-time">' + escapeText(time) + "</time>" : "";
    const scheduled = projection.scheduled;
    if (scheduled) {
      const title = String(scheduled.title || "定时任务");
      const extra = scheduled.count && scheduled.count > 1 ? " 等 " + scheduled.count + " 项" : "";
      const fired = stamp(scheduled.at) || time;
      entries.push('<details class="source-entry is-trigger" data-progress="' + escapeAttr(bubble.id) + '">'
        + '<summary class="trigger-line" title="查看提示词"><span class="trigger-icon" aria-hidden="true"></span>'
        + '<span class="trigger-text">定时任务触发 · ' + escapeText(title + extra) + "</span>"
        + (fired ? '<time class="source-time">' + escapeText(fired) + "</time>" : "")
        + "</summary><pre>" + escapeText(bubble.body) + "</pre></details>");
      continue;
    }
    if (projection.speaker === "assistant") {
      const text = projection.reply || bubble.body;
      const raw = projection.reply && projection.reply_record ? bubble.body : "";
      const open = bubble.id === latestReply || !long(text);
      entries.push('<article class="source-entry is-reply">' + timeTag + clamped(bubble.id, rich(text), open)
        + (raw ? rawRecord(bubble.id, raw, "原始记录") : "") + "</article>");
      continue;
    }
    const raw = projection.fold_note || protocol.test(String(bubble.note || "")) ? String(bubble.note || "") : "";
    entries.push('<div class="source-entry is-other">' + timeTag + clamped(bubble.id, rich(bubble.body), !long(bubble.body))
      + (raw ? rawRecord(bubble.id, raw, "原始记录") : "") + "</div>");
  }
  flushSteps();

  const count = ordered.filter((bubble) => bubble.kind !== "activity" && bubble.body).length;
  const open = threadId
    ? '<button class="quiet source-open" data-act="thread" data-thread="' + escapeAttr(threadId) + '" type="button">打开原会话</button>'
    : "";
  return '<section class="source-trail source-section" data-association="unbound">'
    + '<div class="source-head"><div><div class="source-label">来源会话 · 未归属到某一轮</div>'
    + '<div class="source-hint">' + (count ? count + " 条消息，" : "") + "由执行器在自己的会话里产生，不会在这里执行。</div></div>"
    + open + "</div>"
    + '<div class="source-timeline">' + entries.join("") + "</div></section>";
}
